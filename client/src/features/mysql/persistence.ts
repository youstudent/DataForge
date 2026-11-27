/**
 * 本地持久化：连接静态配置、执行历史、查询标签与表视图状态。
 * 只负责读写 localStorage 与数据清洗，不持有响应式状态；
 * 桌面端连接配置仍由 db.ts 写入用户数据目录，localStorage 仅作迁移与降级。
 */
import { reportStorageFailure } from '../../lib/storage.ts'
import { starterSql } from './sql.ts'
import type {
  ConnectionProfile,
  ConnectionStatus,
  RunRecord,
  TableFilter,
  TableOrder,
  TableTab,
} from './workspace'

const CONNECTIONS_KEY = 'dataforge.connections'
const HISTORY_KEY = 'dataforge.queryHistory'
const TABS_KEY = 'dataforge.queryTabs'
/** 视图状态按 连接+库+表 维度持久化，切标签与重启后恢复 */
const VIEW_PREFIX = 'dataforge.view.'

export const MAX_HISTORY = 60
const MAX_STORED_TABS = 20
const MAX_STORED_SQL = 200000

export interface StoredQueryTab {
  id: string
  title: string
  sql: string
  connectionId?: string
  database?: string
  filePath?: string
  fileName?: string
}

/** 旧版 localStorage 连接配置迁移读取，运行时状态一律重置 */
export function readLegacyConnections(): ConnectionProfile[] {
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
export function sanitizeConnections(list: ConnectionProfile[]) {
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

/** 迁移完成后清掉旧的 localStorage 连接配置 */
export function clearLegacyConnections() {
  try {
    localStorage.removeItem(CONNECTIONS_KEY)
  } catch {
    /* 忽略存储失败 */
  }
}

/** 浏览器降级路径：桌面配置不可用时把连接配置写 localStorage */
export function writeConnectionsFallback(list: ConnectionProfile[]) {
  try {
    localStorage.setItem(CONNECTIONS_KEY, JSON.stringify(list))
  } catch {
    reportStorageFailure()
  }
}

/** 执行历史持久化：只在本地保存 SQL 与结果摘要，不保存结果行 */
export function readStoredHistory(): RunRecord[] {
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

export function writeStoredHistory(list: RunRecord[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)))
  } catch {
    reportStorageFailure()
  }
}

/** 查询标签持久化：只恢复 SQL 文本与绑定目标，不恢复结果与草稿 */
export function readStoredQueryTabs(): StoredQueryTab[] {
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

let persistTimer: ReturnType<typeof setTimeout> | null = null

/** 标签与 SQL 文本落本地：输入时防抖，避免每个字符都写一次 */
export function scheduleStoredQueryTabs(list: StoredQueryTab[]) {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      const payload = list.slice(0, MAX_STORED_TABS).map(tab => ({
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
      reportStorageFailure()
    }
  }, 400)
}

function tableViewKey(tab: TableTab) {
  return `${VIEW_PREFIX}${tab.connectionId || 'none'}::${tab.database || ''}::${tab.table}`
}

export function persistTableViewState(tab: TableTab) {
  try {
    localStorage.setItem(tableViewKey(tab), JSON.stringify({
      filters: tab.filters,
      orderBy: tab.orderBy,
      hiddenColumns: tab.hiddenColumns,
      columnWidths: tab.columnWidths,
    }))
  } catch {
    reportStorageFailure()
  }
}

export function restoreTableViewState(tab: TableTab) {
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
