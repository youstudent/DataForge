import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { settingsState } from '@/features/settings/useSettings'
import { clearCredential, getCredential, getSshCredential, saveCredential } from './credentials'
import {
  dbCancelQuery, dbListDatabases, dbListObjects, dbConnect, dbDisconnect, dbRedisSelect, dbStartQuery, dbTableCommit, dbTableMeta, dbTablePage, dbTableStructure, dbTransaction,
  hasDesktopConfig, hasDesktopDb, loadStoredConnections, saveStoredConnections,
  type DbCell, type DbColumn, type DbObjects, type DbStreamEvent,
  type DbTableCommitConflict, type DbTableFilter, type DbTableMeta, type DbTableOrder, type DbTableStructure, type TransactionAction,
} from './db'
import { openSqlFile, saveSqlFile } from './files'
import { redisStarter } from './redis'
import { sourceMeta, supportedSources, type DataSourceId } from './sources'
import { formatSql, sqliteStarter, starterSql, splitSqlStatements, type SqlStatement } from './sql'

export type ResultTab = 'result' | 'messages'
export type ConnectionStatus = 'connected' | 'idle'

/** 三个数据源的初始 SQL 模板；切库时只在未改动模板的情况下替换 */
const STARTERS = [starterSql, redisStarter, sqliteStarter]

function starterFor(source?: DataSourceId) {
  if (source === 'redis') return redisStarter
  if (source === 'sqlite') return sqliteStarter
  return starterSql
}

export interface TableNode { name: string; rows?: string }

export type DatabaseObjects = DbObjects

/** Redis 键列表的 SCAN 分页状态（不持久化） */
export interface RedisKeyState {
  cursor: string
  done: boolean
  total: number
  match: string
  /** 按键类型过滤（SCAN ... TYPE），空表示全部类型 */
  type?: string
  /** 是否同时读取 MEMORY USAGE 用于大键标记 */
  withMemory?: boolean
  loading: boolean
}
export type TableMeta = DbTableMeta
export type TableFilter = DbTableFilter
export type TableOrder = DbTableOrder

export interface ConnectionProfile {
  id: string
  name: string
  host: string
  port: number
  username: string
  database: string
  /** 文件型数据源（SQLite）的本地库文件路径 */
  file?: string
  source: DataSourceId
  ssl: boolean
  /** 是否校验证书链与主机名，默认 true */
  sslVerify?: boolean
  ssh: boolean
  sshHost?: string
  sshPort?: number
  sshUser?: string
  sshAuth?: 'password' | 'key'
  sshKeyPath?: string
  sshVerifyHost?: boolean
  databases?: string[]
  /** 默认库的对象分组 */
  objects?: DatabaseObjects
  /** 未指定默认库时，按库缓存的对象分组 */
  objectsByDatabase?: Record<string, DatabaseObjects>
  /** 仅用于写入凭据存储，不进入持久化配置 */
  sshPassword?: string
  password?: string
  status?: ConnectionStatus
  latency?: string
  version?: string
  /** 会话字符集与排序规则，连接成功后由服务端返回 */
  charset?: string
  collation?: string
  tables?: TableNode[]
  lastConnectedAt?: string
  transaction?: boolean
}

/** 每个标签自己的结果、消息与执行状态 */
export interface TabResultState {
  rawSets: RawResult[]
  activeSetIndex: number
  selectedIndex: number
  elapsed: string
  target: string
  messages: RunMessage[]
  running: boolean
  streaming: boolean
  truncated: boolean
  requestId: string
  resultTab: ResultTab
}

export interface QueryTab {
  id: string
  kind: 'query'
  title: string
  sql: string
  dirty: boolean
  connectionId?: string
  database?: string
  /** 关联的本地 SQL 文件（由文件对话框授权） */
  filePath?: string
  fileName?: string
  result: TabResultState
}

export type CellValueKind = 'value' | 'null' | 'default'

/** 草稿单元格：NULL、空字符串和数据库默认值分开表示 */
export interface CellValue {
  kind: CellValueKind
  value?: string | number
}

export interface DraftRowState {
  rowKey: string
  original: Record<string, DbCell>
  changes: Record<string, CellValue>
  deleted: boolean
}

export interface DraftInsert {
  id: string
  values: Record<string, CellValue>
}

export interface TableDraft {
  rows: Record<string, DraftRowState>
  inserts: DraftInsert[]
}

export interface TableTab {
  id: string
  kind: 'table'
  title: string
  table: string
  database?: string
  connectionId?: string
  page: number
  pageSize: number
  total: number
  orderBy: TableOrder[]
  filters: TableFilter[]
  /** 用户手动拖动后的列宽（px），未设置的列使用自适应默认值 */
  columnWidths: Record<string, number>
  /** 当前标签隐藏的列名，仅影响展示和复制粘贴，不影响查询 */
  hiddenColumns: string[]
  /** 提交冲突的行标识，用于在网格中标红 */
  conflictRows: string[]
  /** 正在提交批次，期间锁定草稿编辑 */
  committing: boolean
  /** 上次提交结果未知，需刷新核对后才能再次提交 */
  commitUnknown: boolean
  /** 数据 / 结构 视图 */
  view: 'data' | 'structure'
  structure?: DbTableStructure
  structureLoading: boolean
  structureError: string
  meta?: TableMeta
  loading: boolean
  error: string
  draft: TableDraft
  result: TabResultState
}

export type WorkspaceTab = QueryTab | TableTab

export interface RunRecord {
  id: string
  at: string
  /** ISO 时间戳，用于按天分组/排序 */
  timestamp: number
  elapsed: string
  rows: number
  sql: string
  ok: boolean
  connection?: string
  database?: string
}
export interface RunMessage { time: string; level: 'info' | 'warn'; text: string }
export interface RawResult {
  columns: DbColumn[]
  rows: DbCell[][]
  elapsed: string
  statement: string
  /** 该结果集对应的命令执行失败（Redis） */
  error?: boolean
}
interface StatementRunResult {
  ok: boolean
  error?: string
  detail?: string
  cancelled?: boolean
  query?: boolean
  affectedRows?: number
  rows: number
  elapsed: string
  truncated: boolean
}
export interface ConnectResult { ok: boolean; reason: string; code?: string; detail?: string }
export interface RunOutcome {
  ok: boolean
  reason: string
  detail?: string
  code?: string
  conflicts?: DbTableCommitConflict[]
}

const CONNECTIONS_KEY = 'dataforge.connections'
const HISTORY_KEY = 'dataforge.queryHistory'
const TABS_KEY = 'dataforge.queryTabs'
const MAX_HISTORY = 60
const MAX_STORED_TABS = 20
const MAX_STORED_SQL = 200000
const ROW_LIMIT = 100000

function createResult(target = '—'): TabResultState {
  return {
    rawSets: [],
    activeSetIndex: 0,
    selectedIndex: 0,
    elapsed: '—',
    target,
    messages: [],
    running: false,
    streaming: false,
    truncated: false,
    requestId: '',
    resultTab: 'result',
  }
}

function createTableTab(id: string, name: string, database: string | undefined, connectionId: string): TableTab {
  const target = database ? `${database}.${name}` : name
  return {
    id,
    kind: 'table',
    title: name,
    table: name,
    database,
    connectionId,
    page: 1,
    pageSize: settingsState.pageSize,
    total: 0,
    orderBy: [],
    filters: [],
    columnWidths: {},
    hiddenColumns: [],
    conflictRows: [],
    committing: false,
    commitUnknown: false,
    view: 'data',
    structure: undefined,
    structureLoading: false,
    structureError: '',
    meta: undefined,
    loading: false,
    error: '',
    draft: { rows: {}, inserts: [] },
    result: createResult(target),
  }
}

function readLegacy(): ConnectionProfile[] {
  try {
    const raw = localStorage.getItem(CONNECTIONS_KEY)
    if (!raw) return []
    const list = JSON.parse(raw) as ConnectionProfile[]
    return list.map(item => ({
      ...item,
      password: undefined,
      sshPassword: undefined,
      status: 'idle' as ConnectionStatus,
      objects: undefined,
      tables: [],
      databases: [],
      objectsByDatabase: {},
      latency: undefined,
      version: undefined,
      lastConnectedAt: undefined,
      transaction: false,
    }))
  } catch {
    return []
  }
}

/** 只持久化静态配置，运行时状态（表结构、连接状态）不入库 */
function sanitize(list: ConnectionProfile[]) {
  return list.map(item => {
    const copy: ConnectionProfile = { ...item }
    delete copy.password
    delete copy.sshPassword
    delete copy.status
    delete copy.tables
    delete copy.databases
    delete copy.objects
    delete copy.objectsByDatabase
    delete copy.latency
    delete copy.version
    delete copy.lastConnectedAt
    delete copy.transaction
    return copy
  })
}

function now() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

/** 执行历史持久化：只在本地保存 SQL 与结果摘要，不保存结果行 */
function readStoredHistory(): RunRecord[] {
  try {
    const data = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')
    if (!Array.isArray(data)) return []
    return data
      .filter((item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .filter(item => typeof item.sql === 'string' && String(item.sql).trim())
      .slice(0, MAX_HISTORY)
      .map((item, index) => ({
        id: typeof item.id === 'string' ? item.id : `run-${index}`,
        at: typeof item.at === 'string' ? item.at : '',
        timestamp: Number(item.timestamp) || 0,
        elapsed: typeof item.elapsed === 'string' ? item.elapsed : '—',
        rows: Number(item.rows) || 0,
        sql: String(item.sql).slice(0, MAX_STORED_SQL),
        ok: item.ok !== false,
        connection: typeof item.connection === 'string' ? item.connection : '',
        database: typeof item.database === 'string' ? item.database : '',
      }))
  } catch {
    return []
  }
}

interface StoredQueryTab {
  id: string
  title: string
  sql: string
  connectionId?: string
  database?: string
  filePath?: string
  fileName?: string
}

/** 查询标签持久化：只恢复 SQL 文本与绑定目标，不恢复结果与草稿 */
function readStoredQueryTabs(): StoredQueryTab[] {
  try {
    const data = JSON.parse(localStorage.getItem(TABS_KEY) || '[]')
    if (!Array.isArray(data)) return []
    return data
      .filter((item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .filter(item => typeof item.id === 'string' && typeof item.sql === 'string')
      .slice(0, MAX_STORED_TABS)
      // 旧版本启动时自动创建的空白「查询 1」不再恢复；用户有实际改动/绑定连接的标签照常保留
      .filter(item => !(
        item.id === 'query-1'
        && item.title === '查询 1'
        && item.sql === starterSql
        && !item.connectionId
        && !item.database
        && !item.filePath
      ))
      .map(item => ({
        id: String(item.id),
        title: typeof item.title === 'string' && item.title.trim() ? item.title : '查询',
        sql: String(item.sql).slice(0, MAX_STORED_SQL),
        connectionId: typeof item.connectionId === 'string' && item.connectionId ? item.connectionId : undefined,
        database: typeof item.database === 'string' && item.database ? item.database : undefined,
        filePath: typeof item.filePath === 'string' && item.filePath ? item.filePath : undefined,
        fileName: typeof item.fileName === 'string' && item.fileName ? item.fileName : undefined,
      }))
  } catch {
    return []
  }
}

export const useWorkspace = defineStore('dataforge-workspace', () => {
  const storedTabs = readStoredQueryTabs()
  const initialTabs: WorkspaceTab[] = storedTabs.length
    ? storedTabs.map(item => ({
      id: item.id,
      kind: 'query' as const,
      title: item.title,
      sql: item.sql,
      dirty: false,
      connectionId: item.connectionId,
      database: item.database,
      filePath: item.filePath,
      fileName: item.fileName,
      result: createResult(),
    }))
    // 启动时不自动造「查询 1」：没有标签时主区域显示引导，用户点 + 或 Ctrl/⌘+T 再新建
    : []

  const tabs = ref<WorkspaceTab[]>(initialTabs)
  const activeId = ref(initialTabs[0]?.id ?? '')
  const connections = ref<ConnectionProfile[]>([])
  const redisKeyStates = ref<Record<string, RedisKeyState>>({})
  const activeConnectionId = ref(initialTabs[0]?.connectionId ?? '')
  const aiOpen = ref(false)
  const history = ref<RunRecord[]>(readStoredHistory())
  let queryNumber = initialTabs.reduce((max, tab) => {
    const match = /^query-(\d+)$/.exec(tab.id)
    return match ? Math.max(max, Number(match[1])) : max
  }, initialTabs.length)
  let runSeq = history.value.reduce((max, item) => {
    const match = /^run-(\d+)$/.exec(item.id)
    return match ? Math.max(max, Number(match[1])) : max
  }, history.value.length)
  let requestSeq = 0
  let draftSeq = 0

  /** 标签 id -> 流式取消订阅函数（不放进响应式状态） */
  const unsubscribers = new Map<string, () => void>()

  const activeTab = computed(() => tabs.value.find(tab => tab.id === activeId.value))
  const activeQuery = computed(() => {
    const tab = activeTab.value
    return tab?.kind === 'query' ? tab : undefined
  })
  const activeTable = computed(() => {
    const tab = activeTab.value
    return tab?.kind === 'table' ? tab.table : undefined
  })
  const activeTableTab = computed(() => {
    const tab = activeTab.value
    return tab?.kind === 'table' ? tab : undefined
  })
  const activeSession = computed(() => activeTab.value?.result)

  /** 当前执行目标：优先标签绑定的连接，其次最近聚焦的连接 */
  const activeConnection = computed(() => {
    const tab = activeTab.value
    if (tab?.connectionId) {
      const bound = connections.value.find(item => item.id === tab.connectionId)
      if (bound) return bound
    }
    return connections.value.find(item => item.id === activeConnectionId.value)
  })

  const activeDatabase = computed(() => {
    const tab = activeTab.value
    if (tab?.database) return tab.database
    return activeConnection.value?.database || ''
  })

  const connectedName = computed(() => {
    if (activeConnection.value) return activeConnection.value.name
    return connections.value.length ? '未选择连接' : '未配置连接'
  })
  const connectedVersion = computed(() => {
    const active = activeConnection.value
    if (active) return active.version ?? sourceMeta[active.source].short
    return connections.value.length ? '—' : ''
  })
  const transactionActive = computed(() => Boolean(activeConnection.value?.transaction))

  const rawSets = computed(() => activeSession.value?.rawSets ?? [])
  const activeSetIndex = computed(() => activeSession.value?.activeSetIndex ?? 0)
  const rawResult = computed<RawResult | null>(() => {
    const session = activeSession.value
    if (!session) return null
    return session.rawSets[session.activeSetIndex] ?? null
  })
  const rawSelectedIndex = computed(() => activeSession.value?.selectedIndex ?? 0)
  const messages = computed(() => activeSession.value?.messages ?? [])
  const elapsed = computed(() => activeSession.value?.elapsed ?? '—')
  const target = computed(() => activeSession.value?.target ?? '—')
  const running = computed(() => activeSession.value?.running ?? false)
  const streaming = computed(() => activeSession.value?.streaming ?? false)
  const truncated = computed(() => activeSession.value?.truncated ?? false)
  const resultTab = computed(() => activeSession.value?.resultTab ?? 'result')

  const totalRows = computed(() => rawResult.value?.rows.length ?? 0)
  const columnCount = computed(() => rawResult.value?.columns.length ?? 0)
  const pageSize = computed(() => settingsState.pageSize)

  watch(connections, async list => {
    const plain = sanitize(list)
    if (hasDesktopConfig) {
      await saveStoredConnections(plain)
      return
    }
    try {
      localStorage.setItem(CONNECTIONS_KEY, JSON.stringify(plain))
    } catch {
      /* 忽略存储失败 */
    }
  }, { deep: true })

  /** 标签与 SQL 文本落本地：输入时防抖，避免每个字符都写一次 */
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  function schedulePersistTabs() {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      try {
        const payload = tabs.value
          .filter((tab): tab is QueryTab => tab.kind === 'query')
          .slice(0, MAX_STORED_TABS)
          .map(tab => ({
            id: tab.id,
            title: tab.title,
            sql: tab.sql.slice(0, MAX_STORED_SQL),
            connectionId: tab.connectionId,
            database: tab.database,
            filePath: tab.filePath,
            fileName: tab.fileName,
          }))
        localStorage.setItem(TABS_KEY, JSON.stringify(payload))
      } catch {
        /* 忽略存储失败 */
      }
    }, 400)
  }

  function recordHistory(sql: string, detail: { ok: boolean; rows: number; elapsed: string }) {
    const connection = activeConnection.value
    history.value.unshift({
      id: 'run-' + (++runSeq),
      at: now(),
      timestamp: Date.now(),
      elapsed: detail.elapsed,
      rows: detail.rows,
      sql,
      ok: detail.ok,
      connection: connection?.name ?? '',
      database: activeDatabase.value || connection?.database || '',
    })
    history.value = history.value.slice(0, MAX_HISTORY)
  }

  function clearHistory() {
    history.value = []
  }

  watch(history, list => {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)))
    } catch {
      /* 忽略存储失败 */
    }
  }, { deep: true })

  /**
   * 只跟踪查询标签的文本字段：表标签的结果行会持续追加，
   * 直接对 tabs 做 deep watch 会在流式返回时反复遍历大数组。
   */
  const persistableTabs = computed(() => tabs.value
    .filter((tab): tab is QueryTab => tab.kind === 'query')
    .map(tab => ({
      id: tab.id,
      title: tab.title,
      sql: tab.sql,
      connectionId: tab.connectionId,
      database: tab.database,
      filePath: tab.filePath,
      fileName: tab.fileName,
    })))

  watch(persistableTabs, () => schedulePersistTabs(), { deep: true })

  /** 启动时读取连接配置：优先用户数据目录 JSON，其次迁移旧 localStorage 数据 */
  async function hydrateConnections() {
    const stored = await loadStoredConnections()
    const list = Array.isArray(stored) ? (stored as ConnectionProfile[]) : []
    if (list.length) {
      connections.value = list.map(item => ({
        ...item,
        password: undefined,
        sshPassword: undefined,
        status: 'idle' as ConnectionStatus,
        objects: undefined,
        tables: [],
        databases: [],
        objectsByDatabase: {},
        latency: undefined,
        version: undefined,
        lastConnectedAt: undefined,
        transaction: false,
      }))
      return
    }
    const legacy = readLegacy()
    if (!legacy.length) return
    connections.value = legacy
    if (hasDesktopConfig) {
      await saveStoredConnections(sanitize(legacy))
      try { localStorage.removeItem(CONNECTIONS_KEY) } catch { /* ignore */ }
    }
  }

  function bindTab(tab: WorkspaceTab, connection: ConnectionProfile, database?: string) {
    tab.connectionId = connection.id
    const next = database ?? tab.database ?? connection.database ?? undefined
    tab.database = next || undefined
    tab.result.target = tab.database || connection.database || connection.name
    // 未改动过的初始模板跟随数据源切换，避免把 SQL 当作 Redis 命令执行
    if (tab.kind === 'query' && STARTERS.includes(tab.sql)) {
      tab.sql = starterFor(connection.source)
    }
  }

  /** 标签未绑定连接时，回落到最近聚焦的连接；表标签不回落，避免查错库 */
  function ensureTabConnection(tab: WorkspaceTab) {
    if (tab.connectionId) {
      const bound = connections.value.find(item => item.id === tab.connectionId)
      if (bound) return bound
      if (tab.kind === 'table') return undefined
    }
    const fallback = connections.value.find(item => item.id === activeConnectionId.value)
      ?? activeConnection.value
    if (!fallback) return undefined
    bindTab(tab, fallback, tab.kind === 'table' ? tab.database : fallback.database || undefined)
    activeConnectionId.value = fallback.id
    return fallback
  }

  function resetTabResult(tab: WorkspaceTab) {
    tab.result.rawSets = []
    tab.result.activeSetIndex = 0
    tab.result.selectedIndex = 0
    tab.result.elapsed = '—'
    tab.result.truncated = false
  }

  function disposeTab(tab: WorkspaceTab) {
    const unsubscribe = unsubscribers.get(tab.id)
    unsubscribe?.()
    unsubscribers.delete(tab.id)
    if (tab.result.running && tab.result.requestId) void dbCancelQuery(tab.result.requestId)
    tab.result.running = false
    tab.result.streaming = false
  }

  function selectTab(id: string) {
    activeId.value = id
    const tab = tabs.value.find(item => item.id === id)
    if (tab?.connectionId) activeConnectionId.value = tab.connectionId
  }

  function addQuery(connectionId?: string, database?: string) {
    queryNumber += 1
    const id = 'query-' + queryNumber
    const connection = connections.value.find(item => item.id === (connectionId ?? activeConnectionId.value))
      ?? activeConnection.value
    if (connection) activeConnectionId.value = connection.id
    const dbName = database ?? connection?.database ?? undefined
    const tab: QueryTab = {
      id,
      kind: 'query',
      title: '查询 ' + queryNumber,
      sql: '',
      dirty: false,
      connectionId: connection?.id,
      database: dbName,
      result: createResult(dbName || connection?.name || '—'),
    }
    tabs.value.push(tab)
    selectTab(id)
    return id
  }

  async function openTable(name: string, database?: string, connectionId?: string) {
    const connection = connectionId
      ? connections.value.find(item => item.id === connectionId)
      : (connections.value.find(item => item.id === activeConnectionId.value) ?? activeConnection.value)
    if (!connection) return { ok: false, reason: connectionId ? '连接不存在' : '请先连接数据库' }

    const dbName = database || connection.database || undefined
    const id = 'table-' + connection.id + '::' + (dbName ? dbName + '.' : '') + name
    let tab = tabs.value.find(item => item.id === id) as TableTab | undefined
    if (tab?.committing) return { ok: false, reason: '正在提交，请稍候' }
    if (!tab) {
      tab = createTableTab(id, name, dbName, connection.id)
      restoreTableView(tab)
      tabs.value.push(tab)
    } else {
      tab.database = dbName
      tab.connectionId = connection.id
      tab.page = 1
      tab.meta = undefined
      tab.error = ''
      tab.filters = []
      tab.orderBy = []
      tab.columnWidths = {}
      tab.hiddenColumns = []
      tab.draft = { rows: {}, inserts: [] }
      tab.conflictRows = []
      tab.commitUnknown = false
      tab.view = 'data'
      tab.structure = undefined
      tab.structureLoading = false
      tab.structureError = ''
      restoreTableView(tab)
    }

    activeId.value = id
    activeConnectionId.value = connection.id
    if (!dbName) return { ok: false, reason: '请先选择数据库' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接' }
    return loadTablePage(tab.id)
  }

  /** 读取表结构（字段、索引、外键） */
  async function loadTableStructure(tabId?: string): Promise<RunOutcome> {
    const tab = findTableTab(tabId)
    if (!tab) return { ok: false, reason: '当前不是表标签' }
    if (!tab.connectionId) return { ok: false, reason: '连接已断开，请重新连接' }
    if (!tab.database) return { ok: false, reason: '请先选择数据库' }
    tab.structureLoading = true
    tab.structureError = ''
    const response = await dbTableStructure(tab.connectionId, tab.database, tab.table)
    tab.structureLoading = false
    if (!response.ok || !response.structure) {
      tab.structureError = response.error ?? '读取表结构失败'
      return { ok: false, reason: tab.structureError, detail: response.detail }
    }
    tab.structure = response.structure
    return { ok: true, reason: '表结构已加载' }
  }

  async function refreshTableStructure(tabId?: string): Promise<RunOutcome> {
    const tab = findTableTab(tabId)
    if (!tab) return { ok: false, reason: '当前不是表标签' }
    tab.structure = undefined
    return loadTableStructure(tab.id)
  }

  function setTableView(tabId: string, view: 'data' | 'structure') {
    const tab = findTableTab(tabId)
    if (!tab) return
    tab.view = view
    if (view === 'structure' && !tab.structure && !tab.structureLoading) {
      void loadTableStructure(tab.id)
    }
    if (view === 'data' && !tab.meta && !tab.loading) {
      void loadTablePage(tab.id)
    }
  }

  /** 读取当前页表数据：元数据 + 服务端分页/排序/筛选 */
  async function loadTablePage(tabId?: string): Promise<RunOutcome> {
    const tab = (tabId ? tabs.value.find(item => item.id === tabId) : activeTableTab.value) as TableTab | undefined
    if (!tab || tab.kind !== 'table') return { ok: false, reason: '当前不是表标签' }

    const connection = tab.connectionId
      ? connections.value.find(item => item.id === tab.connectionId)
      : activeConnection.value
    if (!connection) return { ok: false, reason: '连接不存在' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接' }
    if (!tab.database) return { ok: false, reason: '请先选择数据库' }
    if (tab.loading) return { ok: false, reason: '正在加载数据' }

    tab.loading = true
    tab.error = ''
    try {
      if (!tab.meta) {
        const metaResponse = await dbTableMeta(connection.id, tab.database, tab.table)
        if (!metaResponse.ok || !metaResponse.meta) {
          tab.error = metaResponse.error ?? '读取表结构失败'
          return { ok: false, reason: tab.error }
        }
        tab.meta = metaResponse.meta
      }

      const response = await dbTablePage({
        connectionId: connection.id,
        database: tab.database,
        table: tab.table,
        page: tab.page,
        pageSize: tab.pageSize,
        orderBy: tab.orderBy,
        filters: tab.filters,
      })
      if (!response.ok) {
        tab.error = response.error ?? '读取表数据失败'
        tab.result.messages.unshift({
          time: now(),
          level: 'warn',
          text: response.detail ? `${tab.error}：${response.detail}` : tab.error,
        })
        return { ok: false, reason: tab.error }
      }

      tab.total = response.total ?? 0
      tab.pageSize = response.pageSize ?? tab.pageSize
      tab.page = response.page ?? tab.page
      if (response.orderBy !== undefined) tab.orderBy = response.orderBy ?? []
      if (response.filters) tab.filters = response.filters
      persistTableView(tab)

      const resultColumns = response.columns ?? []
      const resultNames = new Set(resultColumns.map(column => column.name))
      const nextHidden = (tab.hiddenColumns ?? []).filter(name => resultNames.has(name))
      tab.hiddenColumns = nextHidden.length < resultColumns.length ? nextHidden : []
      tab.result.rawSets = [{
        columns: resultColumns,
        rows: response.rows ?? [],
        elapsed: response.elapsed ?? '—',
        statement: `SELECT * FROM \`${tab.database}\`.\`${tab.table}\``,
      }]
      tab.result.activeSetIndex = 0
      tab.result.selectedIndex = 0
      tab.result.elapsed = response.elapsed ?? '—'
      tab.result.truncated = false
      tab.result.target = `${tab.database}.${tab.table}`
      tab.result.resultTab = 'result'
      return { ok: true, reason: `${tab.total} 行 · ${tab.result.elapsed}` }
    } finally {
      tab.loading = false
    }
  }

  interface RefreshTableOptions {
    /** 冲突后刷新：读取最新数据，并把它作为草稿的新基线 */
    rebaseConflict?: boolean
  }

  async function refreshTable(tabId?: string, options: RefreshTableOptions = {}) {
    const tab = (tabId ? tabs.value.find(item => item.id === tabId) : activeTableTab.value) as TableTab | undefined
    if (!tab || tab.kind !== 'table') return { ok: false, reason: '当前不是表标签' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    const rebase = Boolean(options.rebaseConflict && tab.conflictRows.length && !tab.commitUnknown)
    tab.meta = undefined
    tab.structure = undefined
    // 冲突刷新保留当前页，尽量让草稿行仍能在新结果中匹配到
    if (!rebase) tab.page = 1
    const result = await loadTablePage(tab.id)
    if (!result.ok || !rebase) return result

    const stats = rebaseConflictDraft(tab)
    tab.conflictRows = []
    tab.error = ''
    const parts = [`已按最新数据刷新基线：保留 ${stats.kept} 行 / ${stats.changes} 处修改`]
    if (stats.dropped) parts.push(`${stats.dropped} 行已不存在，草稿已移除`)
    if (stats.cleared) parts.push(`${stats.cleared} 处修改已失效（字段不存在或与最新值一致），已清除`)
    if (tab.draft.inserts.length) parts.push(`保留 ${tab.draft.inserts.length} 行新增`)
    const message = parts.join(' · ')
    tab.result.messages.unshift({
      time: now(),
      level: stats.dropped ? 'warn' : 'info',
      text: message,
    })
    return { ok: true, reason: message }
  }

  async function changeTablePage(page: number) {
    const tab = activeTableTab.value
    if (!tab) return { ok: false, reason: '当前不是表标签' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    const totalPages = Math.max(1, Math.ceil(tab.total / tab.pageSize))
    const next = Math.min(Math.max(Math.trunc(page) || 1, 1), totalPages)
    if (next === tab.page) return { ok: true, reason: '' }
    tab.page = next
    return loadTablePage(tab.id)
  }

  async function setTablePageSize(size: number) {
    const tab = activeTableTab.value
    if (!tab) return { ok: false, reason: '当前不是表标签' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    const next = [50, 100, 200].includes(size) ? size : 100
    settingsState.pageSize = next
    if (next === tab.pageSize) return { ok: true, reason: '' }
    tab.pageSize = next
    tab.page = 1
    return loadTablePage(tab.id)
  }

  /** 视图状态按 连接+库+表 维度持久化，切标签与重启后恢复 */
  const VIEW_PREFIX = 'dataforge.view.'

  function tableViewKey(tab: TableTab) {
    return `${VIEW_PREFIX}${tab.connectionId || 'none'}::${tab.database || ''}::${tab.table}`
  }

  function persistTableView(tab: TableTab) {
    try {
      localStorage.setItem(tableViewKey(tab), JSON.stringify({
        filters: tab.filters,
        orderBy: tab.orderBy,
        hiddenColumns: tab.hiddenColumns,
        columnWidths: tab.columnWidths,
      }))
    } catch {
      /* 存储失败（隐私模式/写满）不影响功能 */
    }
  }

  function restoreTableView(tab: TableTab) {
    try {
      const raw = localStorage.getItem(tableViewKey(tab))
      if (!raw) return
      const data = JSON.parse(raw) as {
        filters?: TableFilter[]
        orderBy?: TableOrder[] | TableOrder
        hiddenColumns?: string[]
        columnWidths?: Record<string, number>
      }
      if (Array.isArray(data.filters)) {
        tab.filters = data.filters.slice(0, 10).map(filter => ({
          column: String(filter?.column ?? ''),
          operator: filter?.operator ?? 'equals',
          value: String(filter?.value ?? ''),
        })).filter(filter => filter.column)
      }
      // 兼容旧版单列排序对象
      if (Array.isArray(data.orderBy)) {
        tab.orderBy = data.orderBy.slice(0, 8).map((order): TableOrder => ({
          column: String(order?.column ?? ''),
          direction: order?.direction === 'desc' ? 'desc' : 'asc',
        })).filter(order => order.column)
      } else if (data.orderBy && typeof data.orderBy === 'object') {
        tab.orderBy = [{ column: String(data.orderBy.column), direction: data.orderBy.direction === 'desc' ? 'desc' as const : 'asc' as const }]
      }
      if (Array.isArray(data.hiddenColumns)) {
        tab.hiddenColumns = data.hiddenColumns.map(String).slice(0, 200)
      }
      if (data.columnWidths && typeof data.columnWidths === 'object' && !Array.isArray(data.columnWidths)) {
        const widths: Record<string, number> = {}
        for (const [column, width] of Object.entries(data.columnWidths)) {
          const value = Number(width)
          if (column && Number.isFinite(value)) widths[column] = Math.max(80, Math.round(value))
        }
        tab.columnWidths = widths
      }
    } catch {
      /* 损坏的持久化数据直接忽略 */
    }
  }

  async function setTableFilters(filters: TableFilter[]) {
    const tab = activeTableTab.value
    if (!tab) return { ok: false, reason: '当前不是表标签' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    const allowed = new Set(tab.meta?.columns.map(column => column.name) ?? [])
    tab.filters = filters
      .filter(filter => filter && filter.column && (allowed.size === 0 || allowed.has(filter.column)))
      .slice(0, 10)
      .map(filter => ({
        column: filter.column,
        operator: filter.operator,
        value: filter.value ?? '',
      }))
    tab.page = 1
    return loadTablePage(tab.id)
  }

  /**
   * 点击表头排序。
   * 普通点击：该列已是唯一排序列时升/降切换，否则重置为该列升序。
   * Shift+点击（additive）：追加到多列排序，asc → desc → 移除 三态循环。
   */
  function sortTable(column: string, additive = false) {
    const tab = activeTableTab.value
    if (!tab || tab.committing) return
    if (!tab.meta?.columns.some(item => item.name === column)) return
    const list = tab.orderBy ?? []
    const existing = list.find(order => order.column === column)
    if (additive) {
      if (!existing) {
        if (list.length >= 8) return
        tab.orderBy = [...list, { column, direction: 'asc' }]
      } else if (existing.direction === 'asc') {
        tab.orderBy = list.map(order => (order.column === column ? { column, direction: 'desc' as const } : order))
      } else {
        tab.orderBy = list.filter(order => order.column !== column)
      }
    } else if (existing && list.length === 1) {
      tab.orderBy = [{ column, direction: existing.direction === 'asc' ? 'desc' : 'asc' }]
    } else {
      tab.orderBy = [{ column, direction: 'asc' }]
    }
    tab.page = 1
    void loadTablePage(tab.id)
  }

  function setTableSort(column: string, direction: 'asc' | 'desc') {
    const tab = activeTableTab.value
    if (!tab || tab.committing || !tab.meta?.columns.some(item => item.name === column)) return
    const existing = (tab.orderBy ?? []).find(order => order.column === column)
    if (existing && (tab.orderBy ?? []).length === 1 && existing.direction === direction) return
    tab.orderBy = [{ column, direction }]
    tab.page = 1
    void loadTablePage(tab.id)
  }

  function clearTableSort() {
    const tab = activeTableTab.value
    if (!tab || tab.committing) return
    if (!(tab.orderBy ?? []).length) return
    tab.orderBy = []
    tab.page = 1
    void loadTablePage(tab.id)
  }

  function setTableColumnWidth(tabId: string, column: string, width: number) {
    const tab = findTableTab(tabId)
    if (!tab) return
    tab.columnWidths = { ...tab.columnWidths, [column]: Math.max(80, Math.round(width)) }
    persistTableView(tab)
  }

  function resetTableColumnWidth(tabId: string, column: string) {
    const tab = findTableTab(tabId)
    if (!tab) return
    const widths = { ...tab.columnWidths }
    delete widths[column]
    tab.columnWidths = widths
    persistTableView(tab)
  }

  function setTableColumnHidden(tabId: string, column: string, hidden: boolean) {
    const tab = findTableTab(tabId)
    if (!tab) return
    const resultColumns = tab.result.rawSets[0]?.columns ?? []
    if (!resultColumns.some(item => item.name === column)) return
    const currentHidden = tab.hiddenColumns ?? []
    if (!hidden) {
      tab.hiddenColumns = currentHidden.filter(name => name !== column)
      persistTableView(tab)
      return
    }
    if (currentHidden.includes(column)) return
    const visible = resultColumns.filter(item => item.name !== column && !currentHidden.includes(item.name))
    if (!visible.length) return
    tab.hiddenColumns = [...currentHidden, column]
    persistTableView(tab)
  }

  function showAllTableColumns(tabId?: string) {
    const tab = findTableTab(tabId)
    if (!tab) return
    tab.hiddenColumns = []
    persistTableView(tab)
  }

  function findTableTab(tabId?: string) {
    const tab = tabId ? tabs.value.find(item => item.id === tabId) : activeTableTab.value
    return tab?.kind === 'table' ? tab : undefined
  }

  function tableDraftSummary(tabId?: string) {
    const tab = findTableTab(tabId)
    if (!tab) return { total: 0, changed: 0, deleted: 0, inserted: 0 }
    let changed = 0
    let deleted = 0
    for (const row of Object.values(tab.draft.rows)) {
      if (row.deleted) deleted += 1
      else if (Object.keys(row.changes).length) changed += 1
    }
    const inserted = tab.draft.inserts.length
    return { total: changed + deleted + inserted, changed, deleted, inserted }
  }

  function tableHasDraft(tabId?: string) {
    return tableDraftSummary(tabId).total > 0
  }

  function cellEqualsOriginal(original: DbCell, value: CellValue) {
    if (value.kind === 'null') return original === null
    if (value.kind === 'default') return false
    if (original === null) return false
    return String(original) === String(value.value ?? '')
  }

  function clearConflictRow(tab: TableTab, rowKey: string) {
    if (!tab.conflictRows.length) return
    if (!tab.conflictRows.includes(rowKey)) return
    tab.conflictRows = tab.conflictRows.filter(item => item !== rowKey)
    if (!tab.conflictRows.length) tab.error = ''
  }

  interface DraftRebaseStats {
    kept: number
    changes: number
    dropped: number
    cleared: number
  }

  /**
   * 提交冲突后把数据库最新行作为草稿的新 original。
   * 用户修改会被保留，但再次提交相当于显式覆盖刷新期间其他人的修改。
   */
  function rebaseConflictDraft(tab: TableTab): DraftRebaseStats {
    const stats: DraftRebaseStats = { kept: 0, changes: 0, dropped: 0, cleared: 0 }
    const set = tab.result.rawSets[0]
    const columns = set?.columns ?? []
    const identifier = tab.meta?.identifier?.columns ?? []
    const indexes = identifier.map(name => columns.findIndex(column => column.name === name))
    if (!set || !identifier.length || indexes.some(index => index < 0)) {
      stats.dropped = Object.keys(tab.draft.rows).length
      tab.draft.rows = {}
      return stats
    }

    const latest = new Map<string, DbCell[]>()
    for (const row of set.rows) {
      latest.set(JSON.stringify(indexes.map(index => row[index] ?? null)), row)
    }

    const nextRows: Record<string, DraftRowState> = {}
    for (const draft of Object.values(tab.draft.rows)) {
      const fresh = latest.get(draft.rowKey)
      if (!fresh) {
        stats.dropped += 1
        continue
      }
      const original: Record<string, DbCell> = {}
      columns.forEach((column, index) => { original[column.name] = fresh[index] ?? null })
      if (draft.deleted) {
        nextRows[draft.rowKey] = { ...draft, original, changes: {} }
        stats.kept += 1
        continue
      }

      const changes: Record<string, CellValue> = {}
      for (const [column, value] of Object.entries(draft.changes)) {
        const index = columns.findIndex(item => item.name === column)
        if (index < 0) {
          stats.cleared += 1
          continue
        }
        if (cellEqualsOriginal(fresh[index] ?? null, value)) {
          stats.cleared += 1
          continue
        }
        changes[column] = value
      }
      if (!Object.keys(changes).length) continue
      nextRows[draft.rowKey] = { ...draft, original, changes }
      stats.kept += 1
      stats.changes += Object.keys(changes).length
    }

    tab.draft.rows = nextRows
    return stats
  }

  function ensureDraftRow(tab: TableTab, rowKey: string, original: Record<string, DbCell>) {
    const existing = tab.draft.rows[rowKey]
    if (existing) return existing
    const row: DraftRowState = { rowKey, original: { ...original }, changes: {}, deleted: false }
    tab.draft.rows = { ...tab.draft.rows, [rowKey]: row }
    return tab.draft.rows[rowKey]
  }

  function setDraftCell(
    tabId: string,
    rowKey: string,
    column: string,
    value: CellValue,
    original: Record<string, DbCell>,
  ) {
    const tab = findTableTab(tabId)
    if (!tab || !tab.meta?.editable) return { ok: false, reason: '该表为只读，无法编辑' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    clearConflictRow(tab, rowKey)

    if (cellEqualsOriginal(original[column] ?? null, value)) {
      const existing = tab.draft.rows[rowKey]
      if (existing) {
        const changes = { ...existing.changes }
        delete changes[column]
        if (!Object.keys(changes).length && !existing.deleted) {
          const rows = { ...tab.draft.rows }
          delete rows[rowKey]
          tab.draft.rows = rows
        } else {
          existing.changes = changes
        }
      }
      return { ok: true, reason: '' }
    }

    const row = ensureDraftRow(tab, rowKey, original)
    row.changes = { ...row.changes, [column]: value }
    return { ok: true, reason: '' }
  }

  function toggleDraftDelete(tabId: string, rowKey: string, original: Record<string, DbCell>) {
    const tab = findTableTab(tabId)
    if (!tab || !tab.meta?.editable) return { ok: false, reason: '该表为只读，无法删除行' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    clearConflictRow(tab, rowKey)
    const row = ensureDraftRow(tab, rowKey, original)
    row.deleted = !row.deleted
    if (!row.deleted && !Object.keys(row.changes).length) {
      const rows = { ...tab.draft.rows }
      delete rows[rowKey]
      tab.draft.rows = rows
    }
    return { ok: true, reason: row.deleted ? '已标记删除' : '已恢复此行' }
  }

  function undoDraftRow(tabId: string, rowKey: string) {
    const tab = findTableTab(tabId)
    if (!tab || !tab.draft.rows[rowKey]) return
    if (tab.committing) return
    clearConflictRow(tab, rowKey)
    const rows = { ...tab.draft.rows }
    delete rows[rowKey]
    tab.draft.rows = rows
  }

  function addDraftInsert(tabId?: string): { ok: boolean; reason: string; insertId?: string } {
    const tab = findTableTab(tabId)
    if (!tab || !tab.meta?.editable) return { ok: false, reason: '该表为只读，无法新增行' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    draftSeq += 1
    const id = 'insert-' + draftSeq
    tab.draft.inserts = [...tab.draft.inserts, { id, values: {} }]
    return { ok: true, reason: '已添加一行', insertId: id }
  }

  function setDraftInsertCell(tabId: string, insertId: string, column: string, value: CellValue) {
    const tab = findTableTab(tabId)
    if (!tab || tab.committing) return
    const insert = tab.draft.inserts.find(item => item.id === insertId)
    if (!insert) return
    const values = { ...insert.values }
    if (value.kind === 'default') delete values[column]
    else values[column] = value
    insert.values = values
  }

  function removeDraftInsert(tabId: string, insertId: string) {
    const tab = findTableTab(tabId)
    if (!tab || tab.committing) return
    tab.draft.inserts = tab.draft.inserts.filter(item => item.id !== insertId)
  }

  function discardDraft(tabId?: string, force = false) {
    const tab = findTableTab(tabId)
    if (!tab) return
    if (tab.committing && !force) return
    tab.draft = { rows: {}, inserts: [] }
    tab.conflictRows = []
    tab.commitUnknown = false
    tab.error = ''
  }

  /** 生成提交预览 SQL：与后端写入顺序一致，实际执行时使用参数绑定 */
  function previewTableDraftSql(tabId?: string): string {
    const tab = findTableTab(tabId)
    if (!tab || !tab.meta) return ''
    const identifier = tab.meta.identifier?.columns ?? []
    if (!identifier.length) return '-- 当前表没有可靠行标识，无法生成提交 SQL'

    const quote = (value: string) => '`' + String(value).replace(/`/g, '``') + '`'
    let truncatedValue = false
    const literal = (value: DbCell | string | number | undefined): string => {
      if (value === null || value === undefined) return 'NULL'
      if (typeof value === 'number') return String(value)
      let text = String(value)
      if (text.length > 500) {
        text = text.slice(0, 500) + '…'
        truncatedValue = true
      }
      return "'" + text.replace(/'/g, "''") + "'"
    }
    const cellValue = (cell: CellValue): string => {
      if (cell.kind === 'null') return 'NULL'
      if (cell.kind === 'default') return 'DEFAULT'
      return literal(cell.value)
    }

    const deletes = []
    const updates = []
    for (const row of Object.values(tab.draft.rows)) {
      if (row.deleted) deletes.push(row)
      else if (Object.keys(row.changes).length) updates.push(row)
    }
    const inserts = tab.draft.inserts
    const total = deletes.length + updates.length + inserts.length
    if (!total) return ''

    const from = tab.database ? `${quote(tab.database)}.${quote(tab.table)}` : quote(tab.table)
    const whereOf = (original: Record<string, DbCell>) => identifier
      .map(column => `${quote(column)} <=> ${literal(original[column])}`)
      .join(' AND ')

    const lines: string[] = ['-- 预览 SQL（实际执行使用参数绑定与行锁校验）', 'START TRANSACTION;', '']

    if (deletes.length) {
      lines.push(`-- 删除 ${deletes.length} 行`)
      for (const row of deletes) {
        lines.push(`DELETE FROM ${from} WHERE ${whereOf(row.original)};`)
      }
      lines.push('')
    }

    if (updates.length) {
      lines.push(`-- 修改 ${updates.length} 行`)
      for (const row of updates) {
        const set = Object.entries(row.changes)
          .map(([column, cell]) => `${quote(column)} = ${cellValue(cell)}`)
          .join(', ')
        lines.push(`UPDATE ${from} SET ${set} WHERE ${whereOf(row.original)};`)
      }
      lines.push('')
    }

    if (inserts.length) {
      lines.push(`-- 新增 ${inserts.length} 行`)
      for (const insert of inserts) {
        const entries = Object.entries(insert.values).filter(([, cell]) => cell.kind !== 'default')
        if (!entries.length) {
          lines.push(`INSERT INTO ${from} () VALUES ();`)
          continue
        }
        const columns = entries.map(([column]) => quote(column)).join(', ')
        const values = entries.map(([, cell]) => cellValue(cell)).join(', ')
        lines.push(`INSERT INTO ${from} (${columns}) VALUES (${values});`)
      }
      lines.push('')
    }

    lines.push('COMMIT;', '')
    lines.push('-- 提交前会按主键/唯一键 SELECT ... FOR UPDATE 并核对原始值，任一失败将 ROLLBACK')
    if (truncatedValue) lines.push('-- 超长字段值已截断用于预览')

    let sql = lines.join('\n')
    if (sql.length > 8000) {
      sql = sql.slice(0, 8000) + `\n-- … 预览已截断，共 ${total} 行变更`
    }
    return sql
  }

  async function commitTableDraft(tabId?: string): Promise<RunOutcome> {
    const tab = findTableTab(tabId)
    if (!tab) return { ok: false, reason: '当前不是表标签' }
    if (tab.committing) return { ok: false, reason: '正在提交，请稍候' }
    if (tab.commitUnknown) return { ok: false, reason: '上次提交结果未知，请刷新核对数据后再提交' }
    if (!hasDesktopDb) return { ok: false, reason: '当前环境不支持数据库连接' }
    if (!tab.meta?.editable) return { ok: false, reason: tab.meta?.readOnlyReason || '该表为只读' }
    if (!tab.meta.identifier) return { ok: false, reason: '没有可靠的行标识，无法提交' }
    if (!tab.connectionId) return { ok: false, reason: '连接已断开，请重新连接' }
    const connection = connections.value.find(item => item.id === tab.connectionId)
    if (!connection || connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接' }
    if (!tab.database) return { ok: false, reason: '请先选择数据库' }
    if (tab.loading) return { ok: false, reason: '正在加载数据，请稍候' }

    const updates = []
    const deletes = []
    for (const row of Object.values(tab.draft.rows)) {
      if (row.deleted) deletes.push({ original: { ...row.original } })
      else if (Object.keys(row.changes).length) {
        updates.push({ original: { ...row.original }, changes: { ...row.changes } })
      }
    }
    const inserts = tab.draft.inserts.map(insert => ({ values: { ...insert.values } }))
    if (!updates.length && !deletes.length && !inserts.length) {
      return { ok: false, reason: '没有未提交的修改' }
    }

    tab.committing = true
    try {
      const response = await dbTableCommit({
        connectionId: tab.connectionId,
        database: tab.database,
        table: tab.table,
        updates,
        deletes,
        inserts,
      })

      if (!response.ok) {
        const reason = response.error ?? '提交失败'
        tab.error = reason
        if (response.code === 'COMMIT_UNKNOWN') tab.commitUnknown = true
        if (response.code === 'CONFLICT') {
          tab.conflictRows = (response.conflicts ?? []).map(item => item.rowKey)
          tab.result.messages.unshift({
            time: now(),
            level: 'warn',
            text: `${reason}；冲突行已在表格中标红`,
          })
          return { ok: false, reason, code: 'CONFLICT', conflicts: response.conflicts }
        }
        tab.result.messages.unshift({
          time: now(),
          level: 'warn',
          text: response.detail ? `${reason}：${response.detail}` : reason,
        })
        return { ok: false, reason, code: response.code, detail: response.detail }
      }

      const updated = response.updated ?? 0
      const deleted = response.deleted ?? 0
      const inserted = response.inserted ?? 0
      const elapsed = response.elapsed ?? '—'
      discardDraft(tab.id, true)
      tab.commitUnknown = false
      tab.error = ''
      tab.result.messages.unshift({
        time: now(),
        level: 'info',
        text: `已提交 · 修改 ${updated} 行 · 删除 ${deleted} 行 · 新增 ${inserted} 行 · ${elapsed}`,
      })
      await loadTablePage(tab.id)
      return { ok: true, reason: `已提交 · 修改 ${updated} · 删除 ${deleted} · 新增 ${inserted}` }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : '提交失败' }
    } finally {
      tab.committing = false
    }
  }

  /* --------------------------- Redis 键列表分页 --------------------------- */

  function redisKeyStateKey(connectionId: string, database: string) {
    return connectionId + '::' + database
  }

  function redisKeyState(connectionId: string, database: string) {
    return redisKeyStates.value[redisKeyStateKey(connectionId, database)]
  }

  function clearRedisKeyStates(connectionId?: string) {
    if (!connectionId) {
      redisKeyStates.value = {}
      return
    }
    const prefix = connectionId + '::'
    const next: Record<string, RedisKeyState> = {}
    for (const [key, value] of Object.entries(redisKeyStates.value)) {
      if (!key.startsWith(prefix)) next[key] = value
    }
    redisKeyStates.value = next
  }

  /**
   * 按 SCAN 游标读取 Redis 键：reset 从 0 开始并替换列表，否则接续上一页追加。
   * 返回里带 total（DBSIZE）与 done（游标归零）供对象树显示“加载更多”。
   */
  async function loadRedisKeys(
    connectionId: string,
    database: string,
    options: { match?: string; reset?: boolean; type?: string; withMemory?: boolean } = {},
  ) {
    const connection = connections.value.find(item => item.id === connectionId)
    if (!connection) return { ok: false, reason: '连接不存在' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接' }

    const stateKey = redisKeyStateKey(connectionId, database)
    const previous = redisKeyStates.value[stateKey]
    const match = options.match ?? previous?.match ?? ''
    // 类型过滤与大键标记会改变结果集，必须沿用上次扫描时的设置，否则翻页会串
    const type = options.type ?? previous?.type ?? ''
    const withMemory = options.withMemory ?? previous?.withMemory ?? false
    if (!options.reset && previous?.done) return { ok: true, reason: '已加载全部键' }
    if (previous?.loading) return { ok: false, reason: '正在扫描键，请稍候' }

    const cursor = options.reset ? '0' : previous?.cursor ?? '0'
    redisKeyStates.value = {
      ...redisKeyStates.value,
      [stateKey]: { cursor, done: false, total: previous?.total ?? 0, match, type, withMemory, loading: true },
    }

    const restore = (patch: Partial<RedisKeyState>) => {
      redisKeyStates.value = {
        ...redisKeyStates.value,
        [stateKey]: { cursor, done: false, total: previous?.total ?? 0, match, type, withMemory, loading: false, ...patch },
      }
    }

    try {
      const response = await dbListObjects(connection.id, database, { cursor, match, type, withMemory })
      if (!response.ok || !response.objects) {
        restore({})
        return { ok: false, reason: response.error ?? '读取键列表失败' }
      }

      const base: DatabaseObjects = connection.objectsByDatabase?.[database]
        ?? (database === connection.database ? connection.objects : undefined)
        ?? { tables: [], views: [], procedures: [], functions: [], triggers: [], events: [], keys: [] }
      const incoming = response.objects.keys ?? []
      let keys = incoming
      if (!options.reset) {
        const existing = base.keys ?? []
        const seen = new Set(existing.map(item => item.name))
        keys = [...existing, ...incoming.filter(item => !seen.has(item.name))]
      }
      const objects: DatabaseObjects = { ...base, keys }
      connection.objectsByDatabase = { ...(connection.objectsByDatabase ?? {}), [database]: objects }
      if (database === connection.database) {
        connection.objects = objects
        connection.tables = objects.tables
      }

      const total = Number(response.total) || keys.length
      const done = response.done ?? (response.cursor ?? '0') === '0'
      restore({ cursor: response.cursor ?? '0', done, total })
      const suffix = done ? '' : '（还有更多）'
      const scope = match
        ? `匹配 ${keys.length} 个键 · 库内共 ${total}`
        : type
          ? `${type} 类型 ${keys.length} 个 · 库内共 ${total}`
          : `${keys.length} / ${total} 个键`
      return { ok: true, reason: `${database} · ${scope}${suffix}`, total, done }
    } catch (error) {
      restore({})
      return { ok: false, reason: error instanceof Error ? error.message : '读取键列表失败' }
    }
  }

  /** Redis 切库后的统一收尾：清空键缓存与游标，并同步绑定该连接的查询标签 */
  function applyRedisDatabase(connection: ConnectionProfile, database: string) {
    if (!database || connection.database === database) return
    connection.database = database
    clearRedisKeyStates(connection.id)
    connection.objectsByDatabase = {}
    connection.objects = undefined
    connection.tables = []
    for (const tab of tabs.value) {
      if (tab.kind === 'query' && tab.connectionId === connection.id) {
        tab.database = database
        tab.result.target = database
      }
    }
  }

  /** 状态栏快速切库：SELECT 成功后同步当前库与对象树 */
  async function switchRedisDatabase(database: string) {
    const connection = activeConnection.value
    if (!connection) return { ok: false, reason: '请先连接数据库' }
    if (connection.source !== 'redis' || connection.status !== 'connected') {
      return { ok: false, reason: '仅已连接的 Redis 连接支持快速切库' }
    }
    const response = await dbRedisSelect(connection.id, database)
    if (!response.ok) return { ok: false, reason: response.error ?? '切换 DB 失败' }
    applyRedisDatabase(connection, response.database ?? database)
    return { ok: true, reason: `已切换到 ${connection.database}` }
  }

  /** 未指定默认库时，按需读取某个库的对象分组；force 为 true 时忽略缓存 */
  async function loadDatabaseObjects(connectionId: string, database: string, force = false) {
    const connection = connections.value.find(item => item.id === connectionId)
    if (!connection) return { ok: false, reason: '连接不存在' }
    // Redis 用 SCAN 游标分页，重新读取即从头扫描，避免旧游标失效
    if (connection.source === 'redis') return loadRedisKeys(connectionId, database, { reset: true })
    if (!force && database === connection.database && connection.objects) return { ok: true, reason: '已加载' }
    if (!force && connection.objectsByDatabase?.[database]) return { ok: true, reason: '已加载' }

    const response = await dbListObjects(connection.id, database)
    if (!response.ok || !response.objects) return { ok: false, reason: response.error ?? '读取对象结构失败' }

    const objects = response.objects
    connection.objectsByDatabase = {
      ...(connection.objectsByDatabase ?? {}),
      [database]: objects,
    }
    if (database === connection.database) {
      connection.objects = objects
      connection.tables = objects.tables
    }

    const count = objects.tables.length + objects.views.length + objects.procedures.length
      + objects.functions.length + objects.triggers.length + objects.events.length
    return { ok: true, reason: `${database} · ${count} 个对象` }
  }

  /** 读取连接可访问的数据库列表（AI 上下文选择器使用） */
  async function loadDatabases(connectionId: string, force = false) {
    const connection = connections.value.find(item => item.id === connectionId)
    if (!connection) return { ok: false, reason: '连接不存在' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接' }
    if (!force && connection.databases?.length) return { ok: true, reason: '已加载' }
    const response = await dbListDatabases(connectionId)
    if (!response.ok || !response.databases) return { ok: false, reason: response.error ?? '读取数据库列表失败' }
    connection.databases = response.databases
    return { ok: true, reason: `${response.databases.length} 个数据库` }
  }

  function closeTab(id: string) {
    const index = tabs.value.findIndex(tab => tab.id === id)
    if (index < 0) return false
    const target = tabs.value[index]
    if (target?.kind === 'table' && target.committing) return false
    const [removed] = tabs.value.splice(index, 1)
    disposeTab(removed)
    if (activeId.value === id) {
      const next = tabs.value[Math.min(index, tabs.value.length - 1)]
      activeId.value = next?.id ?? ''
      if (next?.connectionId) activeConnectionId.value = next.connectionId
    }
    return true
  }

  function closeOthers(id: string) {
    if (tabs.value.some(tab => tab.id !== id && tab.kind === 'table' && tab.committing)) return
    const keep = tabs.value.find(tab => tab.id === id)
    for (const tab of tabs.value) {
      if (tab.id !== id) disposeTab(tab)
    }
    tabs.value = keep ? [keep] : []
    if (!tabs.value.length) {
      activeId.value = ''
      return
    }
    selectTab(id)
  }

  function closeAll() {
    if (tabs.value.some(tab => tab.kind === 'table' && tab.committing)) return
    for (const tab of tabs.value) disposeTab(tab)
    tabs.value = []
    activeId.value = ''
  }

  function updateSql(value: string) {
    const tab = activeQuery.value
    if (!tab) return
    tab.sql = value
    tab.dirty = true
  }

  function formatActiveSql() {
    const tab = activeQuery.value
    if (!tab) return false
    if (activeConnection.value?.source === 'redis') return false
    const next = formatSql(tab.sql)
    if (next === tab.sql) return false
    tab.sql = next
    tab.dirty = true
    return true
  }

  function clearActiveSql() {
    const tab = activeQuery.value
    if (!tab) return false
    tab.sql = ''
    tab.dirty = false
    return true
  }

  function resetActiveSql() {
    const tab = activeQuery.value
    if (!tab) return false
    tab.sql = starterFor(activeConnection.value?.source)
    tab.dirty = false
    return true
  }

  /** 单条语句流式执行：列名先到，行分批追加，支持取消与截断 */
  function executeSingle(sql: string): Promise<RunOutcome> {
    const tab = activeTab.value
    if (!tab) return Promise.resolve({ ok: false, reason: '没有打开的标签，请先新建查询' })

    const session = tab.result
    const connection = ensureTabConnection(tab)
    if (!connection) {
      return Promise.resolve({
        ok: false,
        reason: tab.kind === 'table' ? '该表所属的连接不可用，请从对象树重新打开' : '请先连接数据库',
      })
    }
    if (!hasDesktopDb) {
      return Promise.resolve({ ok: false, reason: '当前环境不支持数据库连接，请使用桌面端（Electron）运行' })
    }
    if (connection.status !== 'connected') {
      return Promise.resolve({ ok: false, reason: '连接已断开，请重新连接后再执行' })
    }
    if (session.running) return Promise.resolve({ ok: false, reason: '当前标签正在执行，请稍候。' })

    const previous = unsubscribers.get(tab.id)
    previous?.()
    unsubscribers.delete(tab.id)

    const requestId = 'query-' + (++requestSeq)
    session.requestId = requestId
    session.running = true
    session.streaming = true
    session.truncated = false
    session.elapsed = '—'
    session.rawSets = [{ columns: [], rows: [], elapsed: '—', statement: sql }]
    session.activeSetIndex = 0
    session.selectedIndex = 0
    session.resultTab = 'result'
    const startedAt = Date.now()

    return new Promise<RunOutcome>(resolve => {
      const finish = (outcome: RunOutcome) => {
        session.running = false
        session.streaming = false
        session.requestId = ''
        const unsubscribe = unsubscribers.get(tab.id)
        unsubscribe?.()
        unsubscribers.delete(tab.id)
        resolve(outcome)
      }

      const handle = (event: DbStreamEvent) => {
        if (event.type === 'columns') {
          if (event.setIndex != null) {
            const existing = session.rawSets[event.setIndex]
            if (existing) existing.columns = event.columns ?? []
            else {
              session.rawSets[event.setIndex] = {
                columns: event.columns ?? [],
                rows: [],
                elapsed: '—',
                statement: sql,
              }
            }
            return
          }
          const current = session.rawSets[session.activeSetIndex] ?? session.rawSets[0]
          if (current) current.columns = event.columns ?? []
          return
        }

        if (event.type === 'rows') {
          const targetSet = session.rawSets[event.setIndex ?? 0]
          if (targetSet) targetSet.rows.push(...(event.rows ?? []))
          return
        }

        if (event.type === 'done') {
          const cost = `${event.elapsed ?? Date.now() - startedAt} ms`
          session.elapsed = cost
          for (const set of session.rawSets) set.elapsed = cost
          session.truncated = Boolean(event.truncated)
          session.target = tab.kind === 'table'
            ? `${tab.database ?? connection.database ?? connection.name}.${tab.table}`
            : (tab.database || connection.database || connection.name)
          const time = now()

          if (event.sets?.length) {
            session.rawSets = event.sets.map(set => ({
              columns: set.columns,
              rows: set.rows,
              elapsed: cost,
              statement: set.statement ?? sql,
              ...(set.error ? { error: true } : {}),
            }))
            session.activeSetIndex = 0
            session.selectedIndex = 0
          }

          const count = event.affectedRows
            ?? session.rawSets.reduce((sum, set) => sum + set.rows.length, 0)

          const hasData = session.rawSets.some(set => set.columns.length > 0 || set.rows.length > 0)
          if (!hasData) session.resultTab = 'messages'

          // Redis 执行过 SELECT 时，同步连接的当前库并后台重载键列表
          if (connection.source === 'redis' && event.database) {
            applyRedisDatabase(connection, event.database)
            void loadRedisKeys(connection.id, event.database, { reset: true })
          }

          if (event.failed) {
            const failed = event.failed
            const detail = failed.detail ? `（${failed.detail}）` : ''
            session.messages.unshift({
              time,
              level: 'warn',
              text: `命令失败：${failed.statement} · ${failed.error}${detail}`,
            })
            recordHistory(sql, { ok: false, rows: count, elapsed: cost })
            finish({ ok: false, reason: `执行失败：${failed.error}`, detail: failed.detail })
            return
          }

          if (event.cancelled) {
            session.messages.unshift({
              time,
              level: 'warn',
              text: `查询已取消 · 已接收 ${session.rawSets[session.activeSetIndex]?.rows.length ?? 0} 行`,
            })
            finish({ ok: false, reason: '查询已取消' })
            return
          }

          updateTransactionState(connection, sql)

          if (event.truncated) {
            session.messages.unshift({
              time,
              level: 'warn',
              text: `结果超过 ${ROW_LIMIT.toLocaleString('en-US')} 行，已截断（${cost}）`,
            })
          } else {
            session.messages.unshift({ time, level: 'info', text: `执行成功 · ${count} 行 · ${cost}` })
          }

          recordHistory(sql, { ok: true, rows: count, elapsed: cost })
          finish({ ok: true, reason: `已返回 ${count} 行 · ${cost}` })
          return
        }

        const reason = event.error ?? '执行失败'
        const detail = event.detail ?? ''
        const hasData = session.rawSets.some(set => set.columns.length > 0 || set.rows.length > 0)
        if (!hasData) session.resultTab = 'messages'
        session.messages.unshift({ time: now(), level: 'warn', text: detail ? `${reason}：${detail}` : reason })
        recordHistory(sql, { ok: false, rows: 0, elapsed: session.elapsed })
        finish({ ok: false, reason, detail })
      }

      const started = dbStartQuery({ connectionId: connection.id, requestId, sql }, handle)
      if (!started.ok) {
        finish({ ok: false, reason: started.error ?? '执行失败' })
        return
      }
      if (started.unsubscribe) unsubscribers.set(tab.id, started.unsubscribe)
    })
  }

  function strippedSql(sql: string) {
    return sql
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/--[^\n]*/g, ' ')
      .replace(/#[^\n]*/g, ' ')
      .trim()
  }

  function updateTransactionState(connection: ConnectionProfile, sql: string) {
    const text = strippedSql(sql)
    if (/^(start\s+transaction|begin)\b/i.test(text)) connection.transaction = true
    else if (/^rollback\s+to\b/i.test(text)) return
    else if (/^(commit|rollback)\b/i.test(text)) connection.transaction = false
    else if (/^(create|alter|drop|truncate|rename)\b/i.test(text)) connection.transaction = false
  }

  /** 多条语句顺序执行：逐条下发结果，遇到错误或取消立即停止 */
  async function executeScript(statements: SqlStatement[], source: string): Promise<RunOutcome> {
    const tab = activeTab.value
    if (!tab) return { ok: false, reason: '没有打开的标签，请先新建查询' }
    const session = tab.result
    const connection = ensureTabConnection(tab)
    if (!connection) {
      return {
        ok: false,
        reason: tab.kind === 'table' ? '该表所属的连接不可用，请从对象树重新打开' : '请先连接数据库',
      }
    }
    if (!hasDesktopDb) return { ok: false, reason: '当前环境不支持数据库连接，请使用桌面端（Electron）运行' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接后再执行' }
    if (session.running) return { ok: false, reason: '当前标签正在执行，请稍候。' }

    const previous = unsubscribers.get(tab.id)
    previous?.()
    unsubscribers.delete(tab.id)

    session.running = true
    session.streaming = true
    session.truncated = false
    session.elapsed = '—'
    session.rawSets = []
    session.activeSetIndex = 0
    session.selectedIndex = 0
    session.requestId = ''
    session.resultTab = 'result'
    session.target = tab.kind === 'table'
      ? `${tab.database ?? connection.database ?? connection.name}.${tab.table}`
      : (tab.database || connection.database || connection.name)
    const startedAt = Date.now()
    let failed: { index: number; reason: string; detail?: string } | null = null
    let cancelled = false

    const runStatement = (statement: SqlStatement) => new Promise<StatementRunResult>(resolve => {
      const requestId = 'query-' + (++requestSeq)
      session.requestId = requestId
      const baseSet = session.rawSets.length
      let settled = false
      let unsubscribed = false

      const cleanup = () => {
        if (unsubscribed) return
        unsubscribed = true
        const current = unsubscribers.get(tab.id)
        if (current) {
          current()
          unsubscribers.delete(tab.id)
        }
      }

      const finish = (result: StatementRunResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }

      const handle = (event: DbStreamEvent) => {
        if (event.type === 'columns') {
          const setIndex = baseSet + (event.setIndex ?? 0)
          let target = session.rawSets[setIndex]
          if (!target) {
            target = { columns: [], rows: [], elapsed: '—', statement: statement.sql }
            session.rawSets[setIndex] = target
          }
          target.columns = event.columns ?? []
          return
        }

        if (event.type === 'rows') {
          const setIndex = baseSet + (event.setIndex ?? 0)
          let target = session.rawSets[setIndex]
          if (!target) {
            target = { columns: [], rows: [], elapsed: '—', statement: statement.sql }
            session.rawSets[setIndex] = target
          }
          target.rows.push(...(event.rows ?? []))
          return
        }

        if (event.type === 'done') {
          const cost = `${event.elapsed ?? Date.now() - startedAt} ms`
          if (event.sets?.length) {
            event.sets.forEach((set, offset) => {
              session.rawSets[baseSet + offset] = {
                columns: set.columns,
                rows: set.rows,
                elapsed: cost,
                statement: statement.sql,
              }
            })
          }
          const newSets = session.rawSets.slice(baseSet).filter((set): set is RawResult => Boolean(set))
          for (const set of newSets) set.elapsed = cost
          if (event.truncated) session.truncated = true
          const rows = newSets.reduce((sum, set) => sum + set.rows.length, 0)
          finish({
            ok: true,
            cancelled: Boolean(event.cancelled),
            query: event.affectedRows === undefined,
            affectedRows: Number(event.affectedRows) || 0,
            rows,
            elapsed: cost,
            truncated: Boolean(event.truncated),
          })
          return
        }

        finish({
          ok: false,
          error: event.error ?? '执行失败',
          detail: event.detail,
          rows: 0,
          elapsed: '—',
          truncated: false,
        })
      }

      const started = dbStartQuery({ connectionId: connection.id, requestId, sql: statement.sql }, handle)
      if (!started.ok) {
        finish({
          ok: false,
          error: started.error ?? '执行失败',
          rows: 0,
          elapsed: '—',
          truncated: false,
        })
        return
      }
      if (started.unsubscribe) {
        if (settled) started.unsubscribe()
        else unsubscribers.set(tab.id, started.unsubscribe)
      }
    })

    for (let index = 0; index < statements.length; index += 1) {
      const statement = statements[index]
      const result = await runStatement(statement)
      const label = statements.length > 1 ? `第 ${index + 1} 条 · ` : ''
      if (!result.ok) {
        failed = {
          index,
          reason: result.error ?? '执行失败',
          detail: result.detail,
        }
        session.messages.unshift({
          time: now(),
          level: 'warn',
          text: `${label}失败 · ${failed.reason}${failed.detail ? '：' + failed.detail : ''} · ${statement.sql}`,
        })
        break
      }
      if (result.cancelled) {
        cancelled = true
        session.messages.unshift({
          time: now(),
          level: 'warn',
          text: `${label}已取消 · 已接收 ${result.rows} 行`,
        })
        break
      }

      updateTransactionState(connection, statement.sql)
      const normalized = strippedSql(statement.sql)
      const dml = /^(insert|update|delete|replace)\b/i.test(normalized)
      const parts: string[] = []
      if (result.query) parts.push(`返回 ${result.rows} 行`)
      else if (dml) parts.push(`影响 ${result.affectedRows ?? 0} 行`)
      else if (result.affectedRows) parts.push(`影响 ${result.affectedRows} 行`)
      else parts.push('完成')
      if (result.truncated) parts.push('结果已截断')
      session.messages.unshift({
        time: now(),
        level: result.truncated ? 'warn' : 'info',
        text: `${label}${parts.join(' · ')} · ${result.elapsed}`,
      })
    }

    const totalElapsed = `${Date.now() - startedAt} ms`
    const count = session.rawSets.reduce((sum, set) => sum + set.rows.length, 0)
    session.elapsed = totalElapsed
    session.running = false
    session.streaming = false
    session.requestId = ''
    session.activeSetIndex = 0
    session.selectedIndex = 0
    session.resultTab = session.rawSets.length ? 'result' : 'messages'
    recordHistory(source, { ok: !failed && !cancelled, rows: count, elapsed: totalElapsed })

    if (failed) {
      return {
        ok: false,
        reason: `第 ${failed.index + 1} 条执行失败：${failed.reason}`,
        detail: failed.detail,
      }
    }
    if (cancelled) return { ok: false, reason: 'SQL 执行已取消' }
    return {
      ok: true,
      reason: `脚本执行完成 · ${statements.length} 条语句 · ${count} 行 · ${totalElapsed}`,
    }
  }

  /** 执行 SQL：自动切分选中内容、光标语句或整段脚本 */
  function execute(sql: string): Promise<RunOutcome> {
    const tab = activeTab.value
    if (!tab) return Promise.resolve({ ok: false, reason: '没有打开的标签，请先新建查询' })

    // Redis 命令以行为单位，交给主进程解析，不参与 SQL 切分
    if (activeConnection.value?.source === 'redis') {
      const text = sql.trim()
      if (!text) {
        tab.result.messages.unshift({ time: now(), level: 'warn', text: '请输入 Redis 命令' })
        tab.result.resultTab = 'messages'
        return Promise.resolve({ ok: false, reason: '请输入 Redis 命令' })
      }
      return executeSingle(text)
    }

    const split = splitSqlStatements(sql)
    if (split.error) {
      const reason = `SQL 切分失败：${split.error}${split.errorLine ? `（第 ${split.errorLine} 行）` : ''}`
      tab.result.messages.unshift({ time: now(), level: 'warn', text: reason })
      tab.result.resultTab = 'messages'
      return Promise.resolve({ ok: false, reason })
    }
    if (!split.statements.length) {
      const reason = '没有可执行的 SQL'
      tab.result.messages.unshift({ time: now(), level: 'warn', text: reason })
      tab.result.resultTab = 'messages'
      return Promise.resolve({ ok: false, reason })
    }
    if (split.statements.length === 1) return executeSingle(split.statements[0].sql)
    return executeScript(split.statements, sql)
  }

  async function runQuery(selection: string): Promise<RunOutcome> {
    const tab = activeQuery.value
    if (!tab) return { ok: false, reason: '当前标签不可执行 SQL。' }
    const isRedis = activeConnection.value?.source === 'redis'
    if (!isRedis && settingsState.formatOnSave && tab.sql.trim()) tab.sql = formatSql(tab.sql)
    const source = selection.trim() || tab.sql.trim()
    if (!source) return { ok: false, reason: isRedis ? '请输入 Redis 命令后再运行。' : '请输入 SQL 后再运行。' }
    const result = await execute(source)
    if (result.ok) tab.dirty = false
    return result
  }

  /** 打开本地 SQL 文件到新标签；同一路径只保留一个标签 */
  async function openSqlFileToTab(): Promise<RunOutcome> {
    const picked = await openSqlFile()
    if (!picked.ok) {
      if (picked.canceled) return { ok: true, reason: '已取消打开文件' }
      return { ok: false, reason: picked.error ?? '打开 SQL 文件失败' }
    }
    return openSqlText({
      name: picked.name ?? '未命名.sql',
      content: picked.content ?? '',
      path: picked.path,
    })
  }

  /** 把一段 SQL 文本放进标签：路径相同的标签会重新载入而不是重复打开 */
  function openSqlText(file: { name: string; content: string; path?: string }): RunOutcome {
    const existing = file.path
      ? tabs.value.find((tab): tab is QueryTab => tab.kind === 'query' && tab.filePath === file.path)
      : undefined
    if (existing) {
      existing.sql = file.content
      existing.dirty = false
      selectTab(existing.id)
      return { ok: true, reason: `已重新载入 ${file.name}` }
    }
    const id = 'query-' + (++queryNumber)
    const tab: QueryTab = {
      id,
      kind: 'query',
      title: file.name,
      sql: file.content,
      dirty: false,
      connectionId: activeConnection.value?.id,
      database: activeDatabase.value || undefined,
      filePath: file.path,
      fileName: file.name,
      result: createResult(file.name),
    }
    tabs.value.push(tab)
    selectTab(id)
    return { ok: true, reason: `已打开 ${file.name}` }
  }

  /**
   * 选择 SQL 文件并直接执行（导入备份 / 批量初始化）：
   * 内容放进新的查询标签，不覆盖当前编辑器；逐条执行并按条记录结果，可随时取消。
   */
  async function runSqlFileScript(): Promise<RunOutcome> {
    const connection = activeConnection.value
    if (!connection) return { ok: false, reason: '请先连接数据库' }
    if (connection.source === 'redis') return { ok: false, reason: 'Redis 连接不支持导入 SQL 文件' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接后再导入' }
    if (!hasDesktopDb) return { ok: false, reason: '当前环境不支持数据库连接，请使用桌面端（Electron）运行' }
    if (activeSession.value?.running) return { ok: false, reason: '当前标签正在执行，请稍候' }

    const picked = await openSqlFile()
    if (!picked.ok) {
      if (picked.canceled) return { ok: true, reason: '已取消导入' }
      return { ok: false, reason: picked.error ?? '打开 SQL 文件失败' }
    }
    const content = picked.content ?? ''
    if (!content.trim()) return { ok: false, reason: 'SQL 文件没有内容' }
    const split = splitSqlStatements(content)
    if (split.error) {
      return {
        ok: false,
        reason: `SQL 切分失败：${split.error}${split.errorLine ? `（第 ${split.errorLine} 行）` : ''}`,
      }
    }
    if (!split.statements.length) return { ok: false, reason: 'SQL 文件没有可执行的语句' }

    const name = picked.name || '未命名.sql'
    if (settingsState.confirmWrites && split.statements.some(item => /(^|[\s;(])(update|delete|insert|replace|drop|truncate|alter|create|rename|grant|revoke|load)\s/i.test(item.sql))) {
      const ok = await confirmDialog({
        title: '确认导入 SQL 文件',
        description: `将执行「${name}」中的 ${split.statements.length} 条语句，其中包含写操作，可能修改数据或表结构。`,
        detail: `目标：${connection.name}${activeDatabase.value ? ' / ' + activeDatabase.value : ''}`,
        confirmLabel: '开始导入',
        tone: 'danger',
      })
      if (!ok) return { ok: true, reason: '已取消导入' }
    }

    const id = 'query-' + (++queryNumber)
    const importTab: QueryTab = {
      id,
      kind: 'query',
      title: `导入 · ${name}`,
      sql: content,
      dirty: false,
      connectionId: connection.id,
      database: activeDatabase.value || undefined,
      fileName: name,
      result: createResult(name),
    }
    tabs.value.push(importTab)
    selectTab(id)
    importTab.result.messages.unshift({
      time: now(),
      level: 'info',
      text: `开始导入 ${name} · ${split.statements.length} 条语句`,
    })
    return execute(content)
  }

  /** 保存当前查询；saveAs 为 true 或没有关联文件时弹出另存为对话框 */
  async function saveActiveSqlFile(saveAs = false): Promise<RunOutcome> {
    const tab = activeQuery.value
    if (!tab) return { ok: false, reason: '当前标签不是查询标签' }
    if (!tab.sql.trim()) return { ok: false, reason: '编辑器没有可保存的内容' }
    const result = await saveSqlFile({
      content: tab.sql,
      path: saveAs ? undefined : tab.filePath,
      fileName: tab.fileName || tab.title,
    })
    if (!result.ok) {
      if (result.canceled) return { ok: true, reason: '已取消保存' }
      return { ok: false, reason: result.error ?? '保存 SQL 文件失败' }
    }
    tab.filePath = result.path
    tab.fileName = result.name
    if (result.name) tab.title = result.name
    tab.dirty = false
    return { ok: true, reason: `已保存到 ${result.path}` }
  }

  /** 生成执行计划：EXPLAIN 当前语句，结果落在当前结果面板 */
  async function explainActive(selection: string): Promise<RunOutcome> {
    const tab = activeQuery.value
    if (!tab) return { ok: false, reason: '当前标签不可执行 SQL' }
    if (activeConnection.value?.source === 'redis') {
      return { ok: false, reason: 'Redis 连接不支持执行计划' }
    }
    const source = (selection.trim() || tab.sql).trim()
    if (!source) return { ok: false, reason: '请输入 SQL 后再查看执行计划' }
    const split = splitSqlStatements(source)
    if (split.error) return { ok: false, reason: `SQL 切分失败：${split.error}` }
    const statement = split.statements[0]
    if (!statement) return { ok: false, reason: '没有可解释的 SQL' }
    // 跳过语句开头的注释再判断类型
    const head = statement.sql.replace(/^(?:\s*(?:--[^\n]*\n|#[^\n]*\n|\/\*[\s\S]*?\*\/))/, '')
    if (!/^\s*(select|with|insert|update|delete|replace|table|values)\b/i.test(head)) {
      return { ok: false, reason: 'EXPLAIN 只支持 SELECT / INSERT / UPDATE / DELETE 等可计划语句' }
    }
    const outcome = await executeSingle('EXPLAIN ' + statement.sql)
    tab.result.messages.unshift({
      time: now(),
      level: 'info',
      text: '以上为 EXPLAIN 执行计划，未真正执行数据变更',
    })
    return outcome
  }

  async function cancelQuery() {
    const session = activeSession.value
    if (!session?.running || !session.requestId) return { ok: false, reason: '当前没有正在执行的查询' }
    const result = await dbCancelQuery(session.requestId)
    return result.ok ? { ok: true, reason: '已请求取消查询' } : { ok: false, reason: result.error ?? '取消失败' }
  }

  async function runTransaction(action: TransactionAction) {
    const connection = activeConnection.value
    if (!connection) return { ok: false, reason: '请先连接数据库' }
    if (connection.status !== 'connected') return { ok: false, reason: '连接已断开，请重新连接' }
    if (connection.source === 'redis') {
      return { ok: false, reason: 'Redis 不支持事务面板，请直接执行 MULTI / EXEC 命令' }
    }
    const response = await dbTransaction(connection.id, action)
    if (!response.ok) return { ok: false, reason: response.error ?? '事务操作失败', detail: response.detail }
    connection.transaction = Boolean(response.transaction)
    const label = action === 'begin' ? '事务已开启，后续语句需手动提交' : action === 'commit' ? '事务已提交' : '事务已回滚'
    activeSession.value?.messages.unshift({ time: now(), level: 'info', text: label })
    return { ok: true, reason: label }
  }

  function setPageSize(size: number) {
    settingsState.pageSize = size
  }

  function selectRawRow(index: number) {
    const session = activeSession.value
    if (!session) return
    session.selectedIndex = index
  }

  function setResultTab(tab: ResultTab) {
    const session = activeSession.value
    if (session) session.resultTab = tab
  }

  function setActiveSet(index: number) {
    const session = activeSession.value
    if (!session || index < 0 || index >= session.rawSets.length) return
    session.activeSetIndex = index
    session.selectedIndex = 0
  }

  async function connectConnection(id: string): Promise<ConnectResult> {
    const connection = connections.value.find(item => item.id === id)
    if (!connection) return { ok: false, reason: '连接不存在' }
    if (!supportedSources.includes(connection.source)) {
      return { ok: false, reason: `${sourceMeta[connection.source].label} 驱动暂未接入` }
    }
    if (!hasDesktopDb) {
      return { ok: false, reason: '当前环境不支持数据库连接，请使用桌面端（Electron）运行' }
    }

    const password = getCredential(connection.id) ?? ''
    const sshPassword = getSshCredential(connection.id) ?? ''
    const response = await dbConnect({
      id: connection.id,
      name: connection.name,
      host: connection.host,
      port: connection.port,
      username: connection.username,
      database: connection.database,
      file: connection.file,
      source: connection.source,
      ssl: connection.ssl,
      sslVerify: connection.sslVerify !== false,
      ssh: connection.ssh,
      sshHost: connection.sshHost,
      sshPort: connection.sshPort,
      sshUser: connection.sshUser,
      sshAuth: connection.sshAuth,
      sshKeyPath: connection.sshKeyPath,
      sshVerifyHost: connection.sshVerifyHost,
    }, password, sshPassword)

    if (!response || !response.ok) {
      connection.status = 'idle'
      connection.tables = []
      const reason = response?.error ?? '无法连接到数据库'
      const detail = response?.detail ?? ''
      activeSession.value?.messages.unshift({
        time: now(),
        level: 'warn',
        text: detail ? `${reason}：${detail}` : reason,
      })
      return { ok: false, reason, code: response?.code, detail }
    }

    connection.status = 'connected'
    connection.latency = `${response.latency ?? 0} ms`
    connection.version = response.version ?? sourceMeta[connection.source].short
    // Redis 会在连接后返回实际选中的 DB（如 db0），写回后对象树和状态栏才能显示正确目标
    connection.database = response.database || connection.database
    connection.charset = response.charset || undefined
    connection.collation = response.collation || undefined
    connection.objects = response.objects
    connection.tables = connection.objects?.tables ?? []
    connection.databases = response.databases ?? []
    connection.objectsByDatabase = {}
    connection.lastConnectedAt = now()
    connection.transaction = false
    // 重连后旧游标可能失效，键分页从起点重新开始
    clearRedisKeyStates(id)

    activeConnectionId.value = id
    const tab = activeTab.value
    if (tab?.kind === 'query' && !tab.connectionId) {
      bindTab(tab, connection, connection.database || undefined)
    }
    if (activeSession.value) activeSession.value.selectedIndex = 0

    const suffix = connection.database ? '' : ` · 未指定默认库（${connection.databases?.length ?? 0} 个库可浏览）`
    return { ok: true, reason: `已连接 ${connection.name} · ${connection.version} · ${connection.latency}${suffix}` }
  }

  /** 把当前查询标签切换到指定连接，并清空旧结果 */
  function focusConnection(id: string): ConnectResult {
    const connection = connections.value.find(item => item.id === id)
    if (!connection) return { ok: false, reason: '连接不存在' }

    const tab = activeTab.value
    if (tab?.result.running) return { ok: false, reason: '当前标签正在执行，请先取消或等待完成' }
    activeConnectionId.value = id

    if (!tab) return { ok: true, reason: `已选择 ${connection.name}` }

    if (tab.kind === 'table') {
      const bound = connections.value.find(item => item.id === tab.connectionId)
      return { ok: true, reason: `表标签固定属于 ${bound?.name ?? '原连接'}，新查询会使用 ${connection.name}` }
    }

    bindTab(tab, connection, connection.database || undefined)
    resetTabResult(tab)
    tab.result.messages.unshift({
      time: now(),
      level: 'info',
      text: `执行目标已切换为 ${connection.name}${connection.database ? ' · ' + connection.database : ''}`,
    })
    return { ok: true, reason: `执行目标已切换为 ${connection.name}` }
  }

  /** 已连接则直接切换目标，未连接则先建立连接 */
  async function activateConnection(id: string): Promise<ConnectResult> {
    const connection = connections.value.find(item => item.id === id)
    if (!connection) return { ok: false, reason: '连接不存在' }
    if (activeTab.value?.result.running) {
      return { ok: false, reason: '当前标签正在执行，请先取消或等待完成' }
    }
    if (connection.status !== 'connected') {
      const result = await connectConnection(id)
      if (!result.ok) return result
    }
    return focusConnection(id)
  }

  async function requestDisconnectConnection(id = activeConnection.value?.id ?? activeConnectionId.value) {
    const connection = connections.value.find(item => item.id === id)
    if (!connection || connection.status !== 'connected') return false
    if (tabs.value.some(tab => tab.connectionId === id && tab.kind === 'table' && tab.committing)) return false
    const drafts = tabs.value.filter(tab => tab.connectionId === id && tab.kind === 'table' && tableHasDraft(tab.id)) as TableTab[]
    if (drafts.length) {
      const ok = await confirmDialog({
        title: '断开连接前确认',
        description: `「${connection.name}」有 ${drafts.length} 个表标签存在未提交的修改。断开后修改会保留在标签中，重新连接后才能提交。`,
        detail: drafts
          .map(tab => `${tab.database ? tab.database + '.' : ''}${tab.table} · ${tableDraftSummary(tab.id).total} 处`)
          .join('\n'),
        confirmLabel: '断开连接',
      })
      if (!ok) return false
    }
    return disconnectConnection(id)
  }

  function disconnectConnection(id = activeConnection.value?.id ?? activeConnectionId.value) {
    const connection = connections.value.find(item => item.id === id)
    if (!connection || connection.status !== 'connected') return false
    if (tabs.value.some(tab => tab.connectionId === id && tab.kind === 'table' && tab.committing)) return false
    void dbDisconnect(connection.id)
    clearRedisKeyStates(connection.id)
    connection.status = 'idle'
    connection.objects = undefined
    connection.tables = []
    connection.databases = []
    connection.objectsByDatabase = {}
    connection.transaction = false
    for (const tab of tabs.value) {
      if (tab.connectionId !== id) continue
      tab.result.running = false
      tab.result.streaming = false
      tab.result.messages.unshift({
        time: now(),
        level: 'warn',
        text: '连接已断开，编辑内容已保留，重连后可继续执行',
      })
    }
    return true
  }

  async function saveConnection(profile: Omit<ConnectionProfile, 'id'> & { id?: string }) {
    const existing = profile.id
      ? connections.value.find(item => item.id === profile.id)
      : connections.value.find(item => item.name === profile.name)
    const id = existing?.id ?? 'conn-' + Date.now().toString(36)

    await saveCredential(
      id,
      profile.password ?? '',
      profile.ssh ? (profile.sshPassword ?? '') : '',
      settingsState.credentialStorage,
      {
        // 密码绑定到本次编辑后的目标：改了主机就必须重新输入密码
        db: profile.source === 'sqlite'
          ? undefined
          : { host: profile.host, port: Number(profile.port) || 0, user: profile.username ?? '' },
        ssh: profile.ssh && profile.sshHost
          ? { host: profile.sshHost, port: Number(profile.sshPort) || 22, user: profile.sshUser ?? '' }
          : undefined,
      },
    )

    if (existing) {
      Object.assign(existing, profile, {
        id: existing.id,
        password: undefined,
        sshPassword: undefined,
      })
      const result = await connectConnection(existing.id)
      return { connection: existing, result }
    }

    const connection: ConnectionProfile = {
      ...profile,
      id,
      password: undefined,
      sshPassword: undefined,
    }
    connections.value.push(connection)
    const result = await connectConnection(connection.id)
    return { connection, result }
  }

  /** 删除数据库后同步本地状态：数据库列表、对象缓存与绑定该库的标签 */
  function forgetDatabase(connectionId: string, database: string) {
    const connection = connections.value.find(item => item.id === connectionId)
    if (!connection) return
    connection.databases = (connection.databases ?? []).filter(name => name !== database)
    if (connection.objectsByDatabase) delete connection.objectsByDatabase[database]
    if (connection.database === database) {
      connection.database = ''
      connection.objects = undefined
      connection.tables = []
    }
    for (const tab of [...tabs.value]) {
      if (tab.kind === 'table' && tab.connectionId === connectionId && tab.database === database) {
        closeTab(tab.id)
      }
    }
  }

  function removeConnection(id: string) {
    const index = connections.value.findIndex(item => item.id === id)
    if (index < 0) return false
    if (tabs.value.some(tab => tab.connectionId === id && tab.kind === 'table' && tab.committing)) return false
    const [removed] = connections.value.splice(index, 1)
    void dbDisconnect(removed.id)
    void clearCredential(removed.id)
    for (const tab of tabs.value) {
      if (tab.connectionId !== id) continue
      tab.connectionId = undefined
      tab.result.target = '—'
      if (tab.kind === 'table') {
        tab.draft = { rows: {}, inserts: [] }
        tab.conflictRows = []
        tab.commitUnknown = false
      }
      tab.result.messages.unshift({ time: now(), level: 'warn', text: '连接已删除，请重新选择执行目标' })
    }
    if (activeConnectionId.value === id) activeConnectionId.value = ''
    return true
  }

  return {
    tabs, activeId, connections, activeConnectionId, activeConnection, activeDatabase, aiOpen,
    resultTab, messages, history, elapsed, target, running, streaming, truncated, rawSets, activeSetIndex,
    rawResult, rawSelectedIndex, pageSize, totalRows, columnCount, transactionActive,
    activeTab, activeQuery, activeTable, activeTableTab, connectedName, connectedVersion,
    selectTab, addQuery, openTable, loadTablePage, refreshTable, changeTablePage, setTablePageSize,
    setTableFilters, sortTable, setTableSort, clearTableSort, setTableColumnWidth, resetTableColumnWidth, setTableColumnHidden, showAllTableColumns, loadDatabaseObjects, loadDatabases, closeTab, closeOthers, closeAll,
    loadRedisKeys, redisKeyState, switchRedisDatabase,
    setTableView, loadTableStructure, refreshTableStructure,
    tableDraftSummary, tableHasDraft, setDraftCell, toggleDraftDelete, undoDraftRow,
    addDraftInsert, setDraftInsertCell, removeDraftInsert, discardDraft, previewTableDraftSql, commitTableDraft,
    updateSql, formatActiveSql, clearActiveSql, resetActiveSql, runQuery, execute,
    openSqlFileToTab, runSqlFileScript, openSqlText, saveActiveSqlFile, explainActive, clearHistory,
    cancelQuery, runTransaction, setPageSize, selectRawRow, setResultTab, setActiveSet,
    activateConnection, focusConnection,
    saveConnection, connectConnection, requestDisconnectConnection, disconnectConnection, removeConnection, forgetDatabase, hydrateConnections,
  }
})