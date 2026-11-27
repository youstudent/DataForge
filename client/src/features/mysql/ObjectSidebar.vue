<script setup lang="ts">
import {
  Braces, ChevronDown, ChevronRight, Clipboard, Clock, Copy, CopyPlus, Database, Ellipsis,
  Eraser, Eye, FileCode, FilePenLine, FilePlus2, FileSearch, FolderTree, KeyRound, Pencil, Plus,
  RadioTower, RefreshCw, Server, SlidersHorizontal, Table2, Trash2, TriangleAlert, Unplug, Zap,
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ContextMenu from '@/components/ContextMenu.vue'
import type { ContextItem } from '@/components/menu'
import { useToast } from '@/composables/useToast'
import { settingsState } from '@/features/settings/useSettings'
import ConnectionDetails from './ConnectionDetails.vue'
import CreateDatabase from './CreateDatabase.vue'
import DatabaseCharsetDialog from './DatabaseCharsetDialog.vue'
import NewObjectDialog from './NewObjectDialog.vue'
import NewViewDialog from './NewViewDialog.vue'
import ObjectDefinitionDialog from './ObjectDefinitionDialog.vue'
import ObjectNameDialog from './ObjectNameDialog.vue'
import RedisKeyDialog from './RedisKeyDialog.vue'
import RedisStreamDialog from './RedisStreamDialog.vue'
import SqliteTableDialog from './SqliteTableDialog.vue'
import TableDdlDialog from './TableDdlDialog.vue'
import TableDesignerDialog from './TableDesignerDialog.vue'
import { dbDropDatabase, dbObjectDefinition, dbObjectDrop, dbRedisKeyValue, dbTableAction, type DbObjectType } from './db'
import { buildRedisKeyRows, formatBytes, redisKeyCommand, REDIS_KEY_TYPES, type RedisTreeRow } from './redis'
import { buildCreateDatabaseSql } from './sql'
import { sourceMeta } from './sources'
import { useWorkspace, type ConnectionProfile, type DatabaseObjects, type TableTab } from './workspace'

const emit = defineEmits<{ create: []; edit: [id: string]; delete: [id: string] }>()

const workspace = useWorkspace()
const { push } = useToast()

const DEFAULT_WIDTH = 264
const MIN_WIDTH = 180
const MAX_WIDTH = 520
const WIDTH_KEY = 'dataforge.objectSidebarWidth'

function clampSidebarWidth(value: number) {
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(window.innerWidth * 0.45)))
  return Math.round(Math.min(Math.max(value, MIN_WIDTH), max))
}

function readSidebarWidth() {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY))
    return stored ? clampSidebarWidth(stored) : DEFAULT_WIDTH
  } catch {
    return DEFAULT_WIDTH
  }
}

const sidebarWidth = ref(readSidebarWidth())
const resizerEl = ref<HTMLElement>()
let dragStartX = 0
let dragStartWidth = 0

function onResizeStart(event: PointerEvent) {
  if (event.button !== 0) return
  dragStartX = event.clientX
  dragStartWidth = sidebarWidth.value
  resizerEl.value?.setPointerCapture(event.pointerId)
  document.body.classList.add('is-resizing-sidebar')
}

function onResizeMove(event: PointerEvent) {
  if (!resizerEl.value?.hasPointerCapture(event.pointerId)) return
  sidebarWidth.value = clampSidebarWidth(dragStartWidth + event.clientX - dragStartX)
}

function onResizeEnd(event: PointerEvent) {
  if (!resizerEl.value?.hasPointerCapture(event.pointerId)) return
  resizerEl.value.releasePointerCapture(event.pointerId)
  document.body.classList.remove('is-resizing-sidebar')
  persistSidebarWidth()
}

function persistSidebarWidth() {
  try {
    localStorage.setItem(WIDTH_KEY, String(sidebarWidth.value))
  } catch {
    /* 忽略存储失败 */
  }
}

function onWindowResize() {
  sidebarWidth.value = clampSidebarWidth(sidebarWidth.value)
}

onMounted(() => window.addEventListener('resize', onWindowResize))

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize)
  document.body.classList.remove('is-resizing-sidebar')
})

type GroupId = 'tables' | 'views' | 'procedures' | 'functions' | 'triggers' | 'events' | 'queries' | 'keys'

interface GroupDef { id: GroupId; label: string; icon: Component; tone: string }
interface TreeItem { name: string; rows?: string; ttl?: number; memory?: number }
interface GroupView extends GroupDef { key: string; items: TreeItem[]; total: number; open: boolean }
interface DatabaseView {
  name: string
  key: string
  connectionId: string
  objects: DatabaseObjects | null
  groups: GroupView[]
  total: number
  open: boolean
  loading: boolean
}
interface ConnectionView { connection: ConnectionProfile; selfMatch: boolean; databases: DatabaseView[] }

const MYSQL_GROUPS: GroupDef[] = [
  { id: 'tables', label: '表', icon: Table2, tone: 'table' },
  { id: 'views', label: '视图', icon: Eye, tone: 'view' },
  { id: 'procedures', label: '存储过程', icon: FileCode, tone: 'procedure' },
  { id: 'functions', label: '函数', icon: Braces, tone: 'function' },
  { id: 'triggers', label: '触发器', icon: Zap, tone: 'trigger' },
  { id: 'events', label: '事件', icon: Clock, tone: 'event' },
  { id: 'queries', label: '查询', icon: FileSearch, tone: 'query' },
]

/** Redis 没有表/视图概念，只展示键分组 */
const REDIS_GROUPS: GroupDef[] = [
  { id: 'keys', label: '键', icon: KeyRound, tone: 'key' },
]

/** SQLite 没有存储过程 / 自定义函数 / 事件调度器，只保留真实存在的对象类型 */
const SQLITE_GROUPS: GroupDef[] = [
  { id: 'tables', label: '表', icon: Table2, tone: 'table' },
  { id: 'views', label: '视图', icon: Eye, tone: 'view' },
  { id: 'triggers', label: '触发器', icon: Zap, tone: 'trigger' },
  { id: 'queries', label: '查询', icon: FileSearch, tone: 'query' },
]

function groupsOf(connection: ConnectionProfile) {
  if (connection.source === 'redis') return REDIS_GROUPS
  if (connection.source === 'sqlite') return SQLITE_GROUPS
  return MYSQL_GROUPS
}

const DEFINITION_SQL: Partial<Record<GroupId, string>> = {
  tables: 'SHOW CREATE TABLE',
  procedures: 'SHOW CREATE PROCEDURE',
  functions: 'SHOW CREATE FUNCTION',
  triggers: 'SHOW CREATE TRIGGER',
  events: 'SHOW CREATE EVENT',
}

function quoteIdentifier(value: string) {
  return '`' + value.replace(/`/g, '``') + '`'
}

function quoteLiteral(value: string) {
  return "'" + value.replace(/'/g, "''") + "'"
}

/** 视图定义从 information_schema 读取：即使视图依赖失效，也能拿到定义和定义者 */
function definitionSql(database: DatabaseView, group: GroupView, item: TreeItem) {
  if (group.id === 'views') {
    return [
      'SELECT TABLE_SCHEMA AS `数据库`, TABLE_NAME AS `视图`, DEFINER AS `定义者`,',
      '       SECURITY_TYPE AS `安全类型`, CHECK_OPTION AS `检查选项`, IS_UPDATABLE AS `可更新`,',
      '       VIEW_DEFINITION AS `定义`',
      'FROM information_schema.VIEWS',
      `WHERE TABLE_SCHEMA = ${quoteLiteral(database.name)} AND TABLE_NAME = ${quoteLiteral(item.name)};`,
    ].join('\n')
  }
  const command = DEFINITION_SQL[group.id]
  if (!command) return ''
  return `${command} ${quoteIdentifier(database.name)}.${quoteIdentifier(item.name)};`
}

const filter = ref('')
const refreshing = ref(false)
const filterInput = ref<HTMLInputElement>()
const expanded = ref<string[]>([])
const expandedDatabases = ref<string[]>([])
const expandedGroups = ref<string[]>([])
const preparedDatabases = ref<string[]>([])
const loadingDatabases = ref<string[]>([])

const ctxOpen = ref(false)
const ctxX = ref(0)
const ctxY = ref(0)
const contextTarget = ref<ConnectionProfile | null>(null)
const detailsOpen = ref(false)
const createDbOpen = ref(false)
const createDbConnectionId = ref('')
const newTableOpen = ref(false)
const newTableConnectionId = ref('')
const newTableDatabase = ref('')
const editTableOpen = ref(false)
const editTableConnectionId = ref('')
const editTableDatabase = ref('')
const editTableName = ref('')

/** 设计器按数据源切换：SQLite 用字段式设计器，其余用 MySQL 版 */
const newTableSource = computed(() => (
  workspace.connections.find(entry => entry.id === newTableConnectionId.value)?.source
))
const editTableSource = computed(() => (
  workspace.connections.find(entry => entry.id === editTableConnectionId.value)?.source
))

/** Redis 键详情与按库保存的 SCAN MATCH 输入 */
const keyDialog = ref<{
  open: boolean
  databaseKey: string
  connectionId: string
  database: string
  name: string
}>({ open: false, databaseKey: '', connectionId: '', database: '', name: '' })
const keyMatch = ref<Record<string, string>>({})
/** 按库保存的类型过滤与大键标记开关 */
const keyType = ref<Record<string, string>>({})
const bigKeyMode = ref<Record<string, boolean>>({})
/** 折叠的前缀目录（key 为 databaseKey::前缀路径） */
const collapsedFolders = ref<string[]>([])
const KEY_GROUP_KEY = 'dataforge.redisKeyGrouping'
function readKeyGrouping() {
  try {
    return localStorage.getItem(KEY_GROUP_KEY) !== 'flat'
  } catch {
    return true
  }
}
const keyGrouping = ref(readKeyGrouping())
/** Pub/Sub / MONITOR 只读流面板 */
const streamDialog = ref<{ open: boolean; connectionId: string; database: string }>({
  open: false,
  connectionId: '',
  database: '',
})

/** 重命名 / 复制表 */
const nameDialog = ref<{
  open: boolean
  mode: 'rename' | 'duplicate'
  connectionId: string
  database: string
  table: string
}>({ open: false, mode: 'rename', connectionId: '', database: '', table: '' })

/** 视图 / 例程 / 触发器 / 事件定义编辑 */
const definitionDialog = ref<{
  open: boolean
  connectionId: string
  database: string
  type: DbObjectType
  name: string
}>({ open: false, connectionId: '', database: '', type: 'view', name: '' })

const newViewDialog = ref<{ open: boolean; connectionId: string; database: string }>({
  open: false,
  connectionId: '',
  database: '',
})

/** 可在对象树里直接新建的对象：例程 / 触发器 / 事件（仅 MySQL） */
type CreatableType = 'procedure' | 'function' | 'trigger' | 'event'
const CREATABLE_GROUP: Record<CreatableType, GroupId> = {
  procedure: 'procedures',
  function: 'functions',
  trigger: 'triggers',
  event: 'events',
}
const newObjectDialog = ref<{
  open: boolean
  connectionId: string
  database: string
  type: CreatableType
}>({ open: false, connectionId: '', database: '', type: 'procedure' })

/** 查看建表语句：弹窗展示 DDL，可一键复制 */
const tableDdlDialog = ref<{ open: boolean; connectionId: string; database: string; table: string }>({
  open: false,
  connectionId: '',
  database: '',
  table: '',
})

function openTableDdl(database: DatabaseView, item: TreeItem) {
  tableDdlDialog.value = {
    open: true,
    connectionId: database.connectionId,
    database: database.name,
    table: item.name,
  }
}

function onDdlOpenQuery(payload: { sql: string }) {
  const dialog = tableDdlDialog.value
  if (!dialog.connectionId) return
  workspace.addQuery(dialog.connectionId, dialog.database)
  workspace.updateSql(payload.sql)
  tableDdlDialog.value.open = false
  push('已在新查询标签打开建表语句', 'success')
}

const dbCharsetDialog = ref<{ open: boolean; connectionId: string; database: string }>({
  open: false,
  connectionId: '',
  database: '',
})

const objectMenu = ref<{ open: boolean; x: number; y: number; items: ContextItem[] }>({
  open: false,
  x: 0,
  y: 0,
  items: [],
})

defineExpose({ focusFilter: () => filterInput.value?.focus() })

const keyword = computed(() => filter.value.trim().toLowerCase())

function keyOf(connectionId: string, database: string) {
  return connectionId + '::' + database
}

function groupKeyOf(databaseKey: string, group: GroupId) {
  return databaseKey + '::' + group
}

function pushUnique(list: string[], value: string) {
  return list.includes(value) ? list : [...list, value]
}

function objectCount(objects?: DatabaseObjects | null) {
  if (!objects) return 0
  return objects.tables.length + objects.views.length + objects.procedures.length
    + objects.functions.length + objects.triggers.length + objects.events.length
    + (objects.keys?.length ?? 0)
}

/** SQLite 展示库文件路径，其它数据源展示 host:port */
function connectionAddress(connection: ConnectionProfile) {
  if (connection.source === 'sqlite') return connection.file || '本地文件'
  return connection.host ? `${connection.host}${connection.port ? ':' + connection.port : ''}` : '本地文件'
}

function databaseNames(connection: ConnectionProfile) {
  if (connection.status !== 'connected') return []
  if (connection.databases?.length) return connection.databases
  return connection.database ? [connection.database] : []
}

function objectsOf(connection: ConnectionProfile, database: string) {
  if (database === connection.database) return connection.objects ?? null
  return connection.objectsByDatabase?.[database] ?? null
}

function itemsOf(objects: DatabaseObjects | null, id: GroupId): TreeItem[] {
  if (!objects || id === 'queries') return []
  if (id === 'tables') return objects.tables
  if (id === 'views') return objects.views
  if (id === 'procedures') return objects.procedures
  if (id === 'functions') return objects.functions
  if (id === 'triggers') return objects.triggers
  if (id === 'keys') return objects.keys ?? []
  return objects.events
}

const tree = computed<ConnectionView[]>(() => {
  const kw = keyword.value

  return workspace.connections.map(connection => {
    const selfMatch = Boolean(kw) && [connection.name, connection.host, connection.file, connection.database]
      .some(text => (text ?? '').toLowerCase().includes(kw))

    const databases: DatabaseView[] = databaseNames(connection).map(name => {
      const key = keyOf(connection.id, name)
      const objects = objectsOf(connection, name)
      const databaseMatch = Boolean(kw) && name.toLowerCase().includes(kw)

      const groups: GroupView[] = groupsOf(connection).map(def => {
        const all = itemsOf(objects, def.id)
        const items = !kw || selfMatch || databaseMatch
          ? all
          : all.filter(item => item.name.toLowerCase().includes(kw))
        const groupKey = groupKeyOf(key, def.id)
        return {
          ...def,
          key: groupKey,
          items,
          total: all.length,
          open: all.length > 0 && expandedGroups.value.includes(groupKey),
        }
      }).filter(group => !kw || selfMatch || databaseMatch || group.items.length > 0)

      return {
        name,
        key,
        connectionId: connection.id,
        objects,
        groups,
        total: groups.reduce((sum, group) => sum + group.total, 0),
        open: expandedDatabases.value.includes(key),
        loading: loadingDatabases.value.includes(key),
      }
    })

    const visibleDatabases = !kw || selfMatch
      ? databases
      : databases.filter(database => database.name.toLowerCase().includes(kw)
        || database.groups.some(group => group.items.length > 0))

    return { connection, selfMatch, databases: visibleDatabases }
  }).filter(view => {
    if (!kw) return true
    if (view.selfMatch) return true
    return view.databases.length > 0
  })
})

const totalObjects = computed(() => workspace.connections.reduce((sum, connection) => {
  let count = objectCount(connection.objects)
  for (const [name, objects] of Object.entries(connection.objectsByDatabase ?? {})) {
    if (name !== connection.database) count += objectCount(objects)
  }
  return sum + count
}, 0))

const ctxItems = computed<ContextItem[]>(() => {
  const connection = contextTarget.value
  if (!connection) return []
  const connected = connection.status === 'connected'
  const address = connectionAddress(connection)

  const items: ContextItem[] = [
    { key: 'open', label: '打开连接', icon: Zap, disabled: connected, action: () => void connect(connection) },
    { key: 'close', label: '关闭连接', icon: Unplug, disabled: !connected, action: () => closeConnection(connection) },
    { key: 'd1', label: '', divider: true },
    { key: 'view', label: '查看', icon: Eye, action: () => { detailsOpen.value = true } },
    { key: 'edit', label: '编辑', icon: SlidersHorizontal, action: () => emit('edit', connection.id) },
    { key: 'refresh', label: '刷新', icon: RefreshCw, action: () => void refresh(connection) },
    { key: 'query', label: '新建查询', icon: FilePlus2, action: () => newQuery(connection) },
    {
      key: 'database',
      label: '新建数据库',
      icon: Database,
      tone: 'warning',
      disabled: !connected,
      action: () => {
        if (workspace.activeConnection?.id !== connection.id) {
          push(`请先切换到 ${connection.name} 再新建数据库`, 'warning')
          return
        }
        createDbConnectionId.value = connection.id
        createDbOpen.value = true
      },
    },
    { key: 'table', label: '新建表', icon: Table2, disabled: !connected || !connection.database, action: () => openNewTable(connection) },
    { key: 'd2', label: '', divider: true },
    { key: 'copyName', label: '复制连接名', icon: Clipboard, action: () => void copyText(connection.name, '连接名') },
    { key: 'copyAddr', label: '复制地址', icon: Copy, action: () => void copyText(address, '地址') },
    { key: 'd3', label: '', divider: true },
    { key: 'delete', label: '删除连接', icon: Trash2, tone: 'danger', action: () => emit('delete', connection.id) },
  ]

  // Redis 无库表概念；SQLite 单文件库没有「新建数据库」入口
  if (connection.source === 'redis') {
    return items.filter(item => item.key !== 'database' && item.key !== 'table')
  }
  return connection.source === 'sqlite'
    ? items.filter(item => item.key !== 'database')
    : items
})

function isExpanded(id: string) {
  return expanded.value.includes(id)
}

function toggle(connection: ConnectionProfile) {
  if (isExpanded(connection.id)) {
    expanded.value = expanded.value.filter(item => item !== connection.id)
    return
  }
  expanded.value = [...expanded.value, connection.id]
  if (connection.status === 'connected' && connection.database) {
    openDatabase(connection, connection.database)
  }
}

async function openDatabase(connection: ConnectionProfile, database: string) {
  const key = keyOf(connection.id, database)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)

  if (!preparedDatabases.value.includes(key)) {
    preparedDatabases.value = pushUnique(preparedDatabases.value, key)
    const expand: GroupId[] = connection.source === 'redis' ? ['keys'] : ['tables', 'views']
    expandedGroups.value = [...new Set([
      ...expandedGroups.value,
      ...expand.map(id => groupKeyOf(key, id)),
    ])]
  }

  await ensureObjects(connection, database)
}

async function ensureObjects(connection: ConnectionProfile, database: string) {
  if (connection.status !== 'connected') return
  if (objectsOf(connection, database)) return

  const key = keyOf(connection.id, database)
  if (loadingDatabases.value.includes(key)) return

  loadingDatabases.value = [...loadingDatabases.value, key]
  const result = await workspace.loadDatabaseObjects(connection.id, database)
  loadingDatabases.value = loadingDatabases.value.filter(item => item !== key)
  if (!result.ok) push(result.reason, 'error')
}

function toggleDatabase(connection: ConnectionProfile, database: DatabaseView) {
  if (database.open) {
    expandedDatabases.value = expandedDatabases.value.filter(item => item !== database.key)
    return
  }
  void openDatabase(connection, database.name)
}

function toggleGroup(group: GroupView) {
  if (!group.total) return
  expandedGroups.value = group.open
    ? expandedGroups.value.filter(item => item !== group.key)
    : [...expandedGroups.value, group.key]
}

function isCurrent(connection: ConnectionProfile, database: DatabaseView, item: TreeItem, group: GroupView) {
  if (workspace.activeConnectionId !== connection.id) return false
  if (group.id !== 'tables' && group.id !== 'views') return false
  const tab = workspace.activeTab
  if (!tab || tab.kind !== 'table' || tab.table !== item.name) return false
  return (tab.database ?? connection.database) === database.name
}

async function browseObject(database: DatabaseView, group: GroupView, item: TreeItem) {
  const outcome = await workspace.openTable(item.name, database.name, database.connectionId)
  if (outcome.ok) return
  push(outcome.reason, 'error')
  if (group.id === 'views') {
    push('可在此视图的「…」菜单中选择「查看定义」排查依赖对象与定义者权限', 'warning')
  }
}

function openObject(database: DatabaseView, group: GroupView, item: TreeItem) {
  if (group.id === 'keys') {
    openRedisKey(database, item)
    return
  }
  if (group.id === 'tables' || group.id === 'views') {
    void browseObject(database, group, item)
    return
  }
  openDefinition(database, group, item)
}

/** Redis 键没有结构定义，按类型生成查看命令放到新查询标签 */
function openKeyValue(database: DatabaseView, item: TreeItem) {
  workspace.addQuery(database.connectionId, database.name)
  workspace.updateSql(redisKeyCommand(item.name, item.rows))
  push(`已打开 ${item.name} 的查看命令`, 'success')
}

function keyStateOf(database: DatabaseView) {
  return workspace.redisKeyState(database.connectionId, database.name)
}

function loadedKeyCount(database: DatabaseView) {
  return database.objects?.keys?.length ?? 0
}

/** 剩余过期时间的人读格式（键列表直接展示，避免逐个点开查看） */
function formatKeyTtl(ttl?: number) {
  if (ttl === undefined || ttl < 0) return ''
  const seconds = Math.max(1, Math.round(ttl / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`
  return `${Math.round(seconds / 86400)}d`
}

function keyMetaText(item?: TreeItem) {
  if (!item) return ''
  const ttl = formatKeyTtl(item.ttl)
  const type = item.rows ?? ''
  return ttl ? `${type} · ${ttl}` : type
}

/** 大键阈值来自设置页，单位 KB */
const bigKeyThreshold = computed(() => Math.max(1, Number(settingsState.redisBigKeyKb) || 1024) * 1024)

function isBigKey(item?: TreeItem) {
  return Boolean(item && item.memory && item.memory >= bigKeyThreshold.value)
}

function bigKeyTitle(item?: TreeItem) {
  return item?.memory ? `大键：${formatBytes(item.memory)}（阈值 ${formatBytes(bigKeyThreshold.value)}）` : ''
}

/** 键列表：按 `:` 前缀折叠成分组行，折叠状态按库保存 */
function keyRowsOf(database: DatabaseView, group: GroupView): RedisTreeRow[] {
  const prefix = database.key + '::'
  const collapsed = collapsedFolders.value
    .filter(path => path.startsWith(prefix))
    .map(path => path.slice(prefix.length))
  return buildRedisKeyRows(group.items, { group: keyGrouping.value, collapsed })
}

function toggleFolder(database: DatabaseView, row: RedisTreeRow) {
  const id = database.key + '::' + row.path
  collapsedFolders.value = collapsedFolders.value.includes(id)
    ? collapsedFolders.value.filter(item => item !== id)
    : [...collapsedFolders.value, id]
}

/** 与原有 depth-3 缩进（52px）对齐，每层前缀再缩进 12px，过深时封顶避免挤没键名 */
function keyRowStyle(depth: number) {
  return { paddingLeft: `${Math.min(52 + depth * 12, 140)}px` }
}

function openKeyRow(database: DatabaseView, row: RedisTreeRow) {
  if (row.key) openRedisKey(database, row.key)
}

function openKeyRowContext(event: MouseEvent, database: DatabaseView, group: GroupView, row: RedisTreeRow) {
  if (!row.key) return
  openObjectMenu(event, database, group, row.key)
}

async function toggleKeyGrouping() {
  keyGrouping.value = !keyGrouping.value
  try {
    localStorage.setItem(KEY_GROUP_KEY, keyGrouping.value ? 'tree' : 'flat')
  } catch {
    /* 忽略存储失败 */
  }
  push(keyGrouping.value ? '已按键名前缀折叠分组' : '已切换为平铺键列表', 'success')
}

/** 切换类型过滤：重新从游标 0 扫描，避免旧游标与过滤条件错配 */
async function changeKeyType(database: DatabaseView, value: string) {
  keyType.value = { ...keyType.value, [database.key]: value }
  await scanKeys(database, true)
}

/** 大键标记：按需读取 MEMORY USAGE，再按阈值在键列表上告警 */
async function toggleBigKeyScan(database: DatabaseView) {
  const next = !bigKeyMode.value[database.key]
  bigKeyMode.value = { ...bigKeyMode.value, [database.key]: next }
  const result = await scanKeys(database, true)
  if (!next) push('已关闭大键标记', 'success')
  else if (result.ok) push(`已按 ${formatBytes(bigKeyThreshold.value)} 阈值标记大键`, 'success')
}

function openStreamPanel(database: DatabaseView) {
  streamDialog.value = {
    open: true,
    connectionId: database.connectionId,
    database: database.name,
  }
}

async function copyKeyValue(database: DatabaseView, item: TreeItem) {
  const result = await dbRedisKeyValue(database.connectionId, database.name, item.name)
  if (!result.ok) {
    push(result.error ?? '读取键值失败', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(result.value ?? '')
    push('已复制键值', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function openRedisKey(database: DatabaseView, item: TreeItem) {
  keyDialog.value = {
    open: true,
    databaseKey: database.key,
    connectionId: database.connectionId,
    database: database.name,
    name: item.name,
  }
}

/** 按 MATCH 模式 / 类型过滤重新扫描（reset）或接续游标加载下一页 */
async function scanKeys(database: DatabaseView, reset: boolean) {
  const state = keyStateOf(database)
  const match = keyMatch.value[database.key] ?? state?.match ?? ''
  const type = keyType.value[database.key] ?? state?.type ?? ''
  const withMemory = bigKeyMode.value[database.key] ?? state?.withMemory ?? false
  // 加载更多必须沿用上次扫描的模式、类型与游标，否则结果会串
  const result = reset
    ? await workspace.loadRedisKeys(database.connectionId, database.name, { match, type, withMemory, reset: true })
    : await workspace.loadRedisKeys(database.connectionId, database.name)
  push(result.reason, result.ok ? 'success' : 'error')
  return result
}

/** 键被重命名/删除后刷新当前库；删除时关闭对话框由子组件负责 */
async function onKeyChanged() {
  const dialog = keyDialog.value
  const database = tree.value
    .flatMap(entry => entry.databases)
    .find(item => item.key === dialog.databaseKey)
  if (database) await scanKeys(database, true)
}

async function openDefinition(database: DatabaseView, group: GroupView, item: TreeItem) {
  const connection = workspace.connections.find(entry => entry.id === database.connectionId)

  // SQLite 的定义统一从 sqlite_master 读取，不需要 information_schema
  if (connection?.source === 'sqlite') {
    const type: DbObjectType | undefined = group.id === 'tables'
      ? 'table'
      : group.id === 'views'
        ? 'view'
        : group.id === 'triggers' ? 'trigger' : undefined
    if (!type) {
      push('暂不支持查看该对象的定义', 'error')
      return
    }
    const result = await dbObjectDefinition(database.connectionId, { type, database: database.name, name: item.name })
    if (!result.ok || !result.sql) {
      push(result.error ?? '读取对象定义失败', 'error')
      return
    }
    workspace.addQuery(database.connectionId, database.name)
    workspace.updateSql(result.sql)
    push('已在新查询标签打开定义', 'success')
    return
  }

  const sql = definitionSql(database, group, item)
  if (!sql) {
    push('暂不支持查看该对象的定义', 'error')
    return
  }
  workspace.addQuery(database.connectionId, database.name)
  workspace.updateSql(sql)
  push('已在新查询标签打开定义', 'success')
}

function openTableQuery(database: DatabaseView, item: TreeItem) {
  workspace.addQuery(database.connectionId, database.name)
  workspace.updateSql(`SELECT *\nFROM ${quoteIdentifier(database.name)}.${quoteIdentifier(item.name)}\nLIMIT 100;`)
  push(`已新建查询 · ${item.name}`, 'success')
}

function menuItemsFor(database: DatabaseView, group: GroupView, item: TreeItem): ContextItem[] {
  const items: ContextItem[] = []

  if (group.id === 'keys') {
    return [
      { key: 'view-key', label: '查看键详情', icon: Eye, action: () => openRedisKey(database, item) },
      { key: 'query-key', label: '在查询中打开', icon: FilePlus2, action: () => openKeyValue(database, item) },
      { key: 'd-key', label: '', divider: true },
      { key: 'copy-key', label: '复制键名', icon: Copy, action: () => void copyText(item.name, '键名') },
      ...(item.rows === 'string'
        ? [{ key: 'copy-value', label: '复制键值', icon: Copy, action: () => void copyKeyValue(database, item) }]
        : []),
    ]
  }

  if (group.id === 'tables' || group.id === 'views') {
    items.push({
      key: 'data',
      label: group.id === 'views' ? '浏览视图数据' : '打开数据',
      icon: group.id === 'views' ? Eye : Table2,
      action: () => void browseObject(database, group, item),
    })
  }

  if (group.id === 'tables') {
    items.push({
      key: 'query-table',
      label: '新建查询',
      icon: FilePlus2,
      action: () => openTableQuery(database, item),
    })
    items.push({
      key: 'structure',
      label: '编辑表结构',
      icon: SlidersHorizontal,
      action: () => editTableStructure(database, item),
    })
  }

  items.push({
    key: 'definition',
    label: group.id === 'tables' ? '查看建表语句' : '查看定义',
    icon: FileCode,
    // 建表语句用弹窗直接展示并可一键复制；其他对象仍沿用「新查询标签打开」
    action: () => (group.id === 'tables' ? openTableDdl(database, item) : openDefinition(database, group, item)),
  })

  if (group.id !== 'tables') {
    items.push({
      key: 'edit-definition',
      label: group.id === 'views' ? '编辑视图定义' : '编辑定义',
      icon: FilePenLine,
      action: () => openDefinitionEditor(database, group, item),
    })
  }

  items.push({
    key: 'copy',
    label: '复制名称',
    icon: Copy,
    action: () => void copyText(item.name, '对象名'),
  })

  if (group.id === 'tables') {
    items.push({ key: 'd-table', label: '', divider: true })
    items.push({
      key: 'rename-table',
      label: '重命名表',
      icon: Pencil,
      action: () => openNameDialog('rename', database, item),
    })
    items.push({
      key: 'duplicate-table',
      label: '复制表结构',
      icon: CopyPlus,
      action: () => openNameDialog('duplicate', database, item),
    })
    items.push({
      key: 'truncate-table',
      label: '清空表数据',
      icon: Eraser,
      tone: 'warning',
      action: () => void runTableAction('truncate', database, item),
    })
    items.push({
      key: 'drop-table',
      label: '删除表',
      icon: Trash2,
      tone: 'danger',
      action: () => void runTableAction('drop', database, item),
    })
  } else if (group.id === 'views' || group.id === 'procedures' || group.id === 'functions' || group.id === 'triggers' || group.id === 'events') {
    items.push({ key: 'd-object', label: '', divider: true })
    items.push({
      key: 'drop-object',
      label: group.id === 'views' ? '删除视图' : '删除对象',
      icon: Trash2,
      tone: 'danger',
      action: () => void dropObjectOf(database, group, item),
    })
  }

  return items
}

function openObjectMenu(event: MouseEvent, database: DatabaseView, group: GroupView, item: TreeItem) {
  ctxOpen.value = false
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  objectMenu.value = {
    open: true,
    x: Math.max(8, rect.right - 190),
    y: rect.bottom + 4,
    items: menuItemsFor(database, group, item),
  }
}

function openObjectContext(event: MouseEvent, database: DatabaseView, group: GroupView, item: TreeItem) {
  event.preventDefault()
  event.stopPropagation()
  ctxOpen.value = false
  objectMenu.value = {
    open: true,
    x: event.clientX,
    y: event.clientY,
    items: menuItemsFor(database, group, item),
  }
}

function findTableTab(database: DatabaseView, table: string): TableTab | undefined {
  return workspace.tabs.find((tab): tab is TableTab => (
    tab.kind === 'table'
    && tab.connectionId === database.connectionId
    && tab.database === database.name
    && tab.table === table
  ))
}

function editTableStructure(database: DatabaseView, item: TreeItem) {
  const connection = workspace.connections.find(entry => entry.id === database.connectionId)
  if (!connection || connection.status !== 'connected') {
    push('请先连接数据库', 'error')
    return
  }
  const tab = findTableTab(database, item.name)
  if (tab?.committing) {
    push('正在提交数据，请稍候再编辑表结构', 'warning')
    return
  }
  if (tab?.commitUnknown) {
    push('数据提交结果未知，请先刷新核对后再编辑表结构', 'warning')
    return
  }
  if (tab && workspace.tableHasDraft(tab.id)) {
    push('请先提交或放弃未提交的数据修改，再编辑表结构', 'warning')
    return
  }
  editTableConnectionId.value = connection.id
  editTableDatabase.value = database.name
  editTableName.value = item.name
  editTableOpen.value = true
}

function onEditTableApplied(result: { table: string; renamed: boolean; isNew: boolean }) {
  const connectionId = editTableConnectionId.value
  const database = editTableDatabase.value
  const originalTable = editTableName.value
  editTableOpen.value = false
  if (!connectionId || !database || !originalTable) return
  const key = keyOf(connectionId, database)
  expanded.value = pushUnique(expanded.value, connectionId)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)
  expandedGroups.value = pushUnique(expandedGroups.value, groupKeyOf(key, 'tables'))
  if (result.renamed) {
    const previous = workspace.tabs.find((tab): tab is TableTab => (
      tab.kind === 'table'
      && tab.connectionId === connectionId
      && tab.database === database
      && tab.table === originalTable
    ))
    if (previous) workspace.closeTab(previous.id)
  }
  void workspace.loadDatabaseObjects(connectionId, database, true)
  void workspace.openTable(result.table, database, connectionId).then(outcome => {
    if (!outcome.ok) push(outcome.reason, 'error')
  })
}

/** 关闭指向某张表的标签，删除/重命名后避免留下失效标签 */
function closeTableTabs(connectionId: string, database: string, table: string) {
  for (const tab of [...workspace.tabs]) {
    if (tab.kind === 'table'
      && tab.connectionId === connectionId
      && tab.database === database
      && tab.table === table) {
      workspace.closeTab(tab.id)
    }
  }
}

function openNameDialog(mode: 'rename' | 'duplicate', database: DatabaseView, item: TreeItem) {
  nameDialog.value = {
    open: true,
    mode,
    connectionId: database.connectionId,
    database: database.name,
    table: item.name,
  }
}

async function submitNameDialog(payload: { name: string; withData: boolean }) {
  const dialog = nameDialog.value
  if (!dialog.open) return
  nameDialog.value = { ...dialog, open: false }
  const result = await dbTableAction(dialog.connectionId, {
    action: dialog.mode === 'rename' ? 'rename' : 'duplicate',
    database: dialog.database,
    table: dialog.table,
    newName: payload.name,
    withData: payload.withData,
  })
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '操作失败', 'error')
    return
  }
  if (dialog.mode === 'rename') {
    closeTableTabs(dialog.connectionId, dialog.database, dialog.table)
  }
  const key = keyOf(dialog.connectionId, dialog.database)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)
  expandedGroups.value = pushUnique(expandedGroups.value, groupKeyOf(key, 'tables'))
  await workspace.loadDatabaseObjects(dialog.connectionId, dialog.database, true)
  push(dialog.mode === 'rename' ? `已重命名为 ${payload.name}` : `已复制为 ${payload.name}`, 'success')
  if (dialog.mode === 'duplicate') {
    void workspace.openTable(payload.name, dialog.database, dialog.connectionId)
  }
}

async function runTableAction(action: 'drop' | 'truncate', database: DatabaseView, item: TreeItem) {
  const result = await dbTableAction(database.connectionId, {
    action,
    database: database.name,
    table: item.name,
  })
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '操作失败', 'error')
    return
  }
  if (action === 'drop') closeTableTabs(database.connectionId, database.name, item.name)
  await workspace.loadDatabaseObjects(database.connectionId, database.name, true)
  push(action === 'drop' ? `已删除表 ${item.name}` : `已清空 ${item.name}`, 'success')
}

function objectTypeOfGroup(group: GroupView): DbObjectType | null {
  if (group.id === 'views') return 'view'
  if (group.id === 'procedures') return 'procedure'
  if (group.id === 'functions') return 'function'
  if (group.id === 'triggers') return 'trigger'
  if (group.id === 'events') return 'event'
  return null
}

function openDefinitionEditor(database: DatabaseView, group: GroupView, item: TreeItem) {
  const type = objectTypeOfGroup(group)
  if (!type) return
  definitionDialog.value = {
    open: true,
    connectionId: database.connectionId,
    database: database.name,
    type,
    name: item.name,
  }
}

function onDefinitionApplied() {
  const dialog = definitionDialog.value
  if (!dialog.database) return
  void workspace.loadDatabaseObjects(dialog.connectionId, dialog.database, true)
}

async function dropObjectOf(database: DatabaseView, group: GroupView, item: TreeItem) {
  const type = objectTypeOfGroup(group)
  if (!type) return
  const result = await dbObjectDrop(database.connectionId, {
    type,
    database: database.name,
    name: item.name,
  })
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '删除失败', 'error')
    return
  }
  closeTableTabs(database.connectionId, database.name, item.name)
  await workspace.loadDatabaseObjects(database.connectionId, database.name, true)
  push(`已删除 ${item.name}`, 'success')
}

function openNewView(connection: ConnectionProfile, database: DatabaseView) {
  newViewDialog.value = { open: true, connectionId: connection.id, database: database.name }
}

async function onViewCreated(payload: { name: string }) {
  const dialog = newViewDialog.value
  if (!dialog.database) return
  const key = keyOf(dialog.connectionId, dialog.database)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)
  expandedGroups.value = pushUnique(expandedGroups.value, groupKeyOf(key, 'views'))
  await workspace.loadDatabaseObjects(dialog.connectionId, dialog.database, true)
  push(`已创建视图 ${payload.name}`, 'success')
}

function openNewObject(connection: ConnectionProfile, database: DatabaseView, type: CreatableType) {
  newObjectDialog.value = { open: true, connectionId: connection.id, database: database.name, type }
}

/** 新建成功后刷新对象树，并展开对应的分组，让新对象立即可见 */
async function onObjectCreated(payload: { type: CreatableType }) {
  const dialog = newObjectDialog.value
  if (!dialog.database) return
  const key = keyOf(dialog.connectionId, dialog.database)
  expanded.value = pushUnique(expanded.value, dialog.connectionId)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)
  expandedGroups.value = pushUnique(expandedGroups.value, groupKeyOf(key, CREATABLE_GROUP[payload.type]))
  await workspace.loadDatabaseObjects(dialog.connectionId, dialog.database, true)
}

function openDbCharset(connection: ConnectionProfile, database: DatabaseView) {
  dbCharsetDialog.value = { open: true, connectionId: connection.id, database: database.name }
}

async function onDbCharsetApplied() {
  const dialog = dbCharsetDialog.value
  if (!dialog.database) return
  await workspace.loadDatabases(dialog.connectionId, true)
}

async function dropDatabaseOf(connection: ConnectionProfile, database: DatabaseView) {
  const result = await dbDropDatabase(connection.id, database.name)
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '删除数据库失败', 'error')
    return
  }
  workspace.forgetDatabase(connection.id, database.name)
  await workspace.loadDatabases(connection.id, true)
  push(`已删除数据库 ${database.name}`, 'success')
}

watch(keyword, value => {
  if (!value) return
  for (const view of tree.value) {
    for (const database of view.databases) {
      if (!database.groups.some(group => group.items.length)) continue
      expandedDatabases.value = pushUnique(expandedDatabases.value, database.key)
      for (const group of database.groups) {
        if (group.items.length) expandedGroups.value = pushUnique(expandedGroups.value, group.key)
      }
    }
  }
})

watch(() => workspace.activeConnectionId, id => {
  if (!id) return
  // 启动时不展开：连接树默认收起，只有用户主动切换连接/标签时才自动展开定位
  expanded.value = pushUnique(expanded.value, id)
  const connection = workspace.connections.find(item => item.id === id)
  if (connection?.status === 'connected' && connection.database) {
    void openDatabase(connection, connection.database)
  }
})

/** 收起某个连接下的对象树：连接关闭后不留“已断开但仍展开”的空壳 */
function collapseConnection(connectionId: string) {
  const prefix = connectionId + '::'
  expanded.value = expanded.value.filter(item => item !== connectionId)
  expandedDatabases.value = expandedDatabases.value.filter(item => !item.startsWith(prefix))
  expandedGroups.value = expandedGroups.value.filter(item => !item.startsWith(prefix))
  preparedDatabases.value = preparedDatabases.value.filter(item => !item.startsWith(prefix))
  loadingDatabases.value = loadingDatabases.value.filter(item => !item.startsWith(prefix))
}

const connectionStatuses = computed(
  () => new Map(workspace.connections.map(item => [item.id, item.status])),
)

watch(connectionStatuses, (next, previous) => {
  if (!previous) return
  for (const [id, status] of next) {
    if (status !== 'connected' && previous.get(id) === 'connected') collapseConnection(id)
  }
})

function openContext(event: MouseEvent, connection: ConnectionProfile) {
  event.preventDefault()
  objectMenu.value.open = false
  contextTarget.value = connection
  ctxX.value = event.clientX
  ctxY.value = event.clientY
  ctxOpen.value = true
}

async function connect(connection: ConnectionProfile) {
  const result = await workspace.connectConnection(connection.id)
  push(result.reason, result.ok ? 'success' : 'error')
  if (!result.ok) return
  expanded.value = pushUnique(expanded.value, connection.id)
  if (connection.database) void openDatabase(connection, connection.database)
}

async function closeConnection(connection: ConnectionProfile) {
  const ok = await workspace.requestDisconnectConnection(connection.id)
  if (ok) push(`已关闭 ${connection.name}`, 'success')
}

async function refresh(connection: ConnectionProfile) {
  if (connection.status !== 'connected') {
    await connect(connection)
    return
  }
  if (refreshing.value) return
  refreshing.value = true
  const result = await workspace.connectConnection(connection.id)
  refreshing.value = false
  if (!result.ok) {
    push(result.reason, 'error')
    return
  }
  const unit = connection.source === 'redis' ? '个键' : '个对象'
  push(`已同步 · ${objectCount(connection.objects)} ${unit}`, 'success')
  if (connection.database) void openDatabase(connection, connection.database)
}

function newQuery(connection?: ConnectionProfile) {
  workspace.addQuery(connection?.id, connection?.database)
  push('已新建查询', 'success')
}

function databaseMenuItems(connection: ConnectionProfile, database: DatabaseView): ContextItem[] {
  const connected = connection.status === 'connected'

  if (connection.source === 'redis') {
    return [
      {
        key: 'new-query',
        label: '新建查询',
        icon: FilePlus2,
        disabled: !connected,
        action: () => {
          workspace.addQuery(connection.id, database.name)
          push(`已在 ${database.name} 新建查询`, 'success')
        },
      },
      {
        key: 'refresh-database',
        label: '刷新键列表',
        icon: RefreshCw,
        disabled: !connected || database.loading,
        action: () => void refreshDatabase(connection, database),
      },
      {
        key: 'redis-stream',
        label: '实时流（Pub/Sub / MONITOR）',
        icon: RadioTower,
        disabled: !connected,
        action: () => openStreamPanel(database),
      },
      { key: 'd0', label: '', divider: true },
      { key: 'copy-name', label: '复制库名', icon: Copy, action: () => void copyText(database.name, '库名') },
    ]
  }

  return [
    {
      key: 'new-table',
      label: '新建表',
      icon: Table2,
      disabled: !connected,
      action: () => openNewTable(connection, database.name),
    },
    {
      key: 'new-query',
      label: '新建查询',
      icon: FilePlus2,
      disabled: !connected,
      action: () => {
        workspace.addQuery(connection.id, database.name)
        push(`已在 ${database.name} 新建查询`, 'success')
      },
    },
    {
      key: 'refresh-database',
      label: '刷新数据库',
      icon: RefreshCw,
      disabled: !connected || database.loading,
      action: () => void refreshDatabase(connection, database),
    },
    {
      key: 'new-view',
      label: '新建视图',
      icon: Eye,
      disabled: !connected,
      action: () => openNewView(connection, database),
    },
    // 例程 / 触发器 / 事件只有 MySQL 支持；SQLite 的触发器语法不同，走 SQL 编辑器
    ...(connection.source === 'mysql'
      ? [
        {
          key: 'new-procedure',
          label: '新建存储过程',
          icon: FileCode,
          disabled: !connected,
          action: () => openNewObject(connection, database, 'procedure'),
        },
        {
          key: 'new-function',
          label: '新建函数',
          icon: Braces,
          disabled: !connected,
          action: () => openNewObject(connection, database, 'function'),
        },
        {
          key: 'new-trigger',
          label: '新建触发器',
          icon: Zap,
          disabled: !connected,
          action: () => openNewObject(connection, database, 'trigger'),
        },
        {
          key: 'new-event',
          label: '新建事件',
          icon: Clock,
          disabled: !connected,
          action: () => openNewObject(connection, database, 'event'),
        },
      ]
      : []),
    { key: 'd0', label: '', divider: true },
    {
      key: 'db-charset',
      label: '修改默认字符集',
      icon: SlidersHorizontal,
      disabled: !connected,
      action: () => openDbCharset(connection, database),
    },
    { key: 'd1', label: '', divider: true },
    { key: 'copy-name', label: '复制数据库名', icon: Copy, action: () => void copyText(database.name, '数据库名') },
    {
      key: 'drop-database',
      label: '删除数据库',
      icon: Trash2,
      tone: 'danger',
      disabled: !connected,
      action: () => void dropDatabaseOf(connection, database),
    },
  ]
}

function openDatabaseMenu(event: MouseEvent, connection: ConnectionProfile, database: DatabaseView) {
  event.preventDefault()
  event.stopPropagation()
  ctxOpen.value = false
  objectMenu.value = {
    open: true,
    x: event.clientX,
    y: event.clientY,
    items: databaseMenuItems(connection, database),
  }
}

async function refreshDatabase(connection: ConnectionProfile, database: DatabaseView) {
  if (connection.status !== 'connected') {
    push('请先连接数据库', 'error')
    return
  }
  const key = keyOf(connection.id, database.name)
  loadingDatabases.value = pushUnique(loadingDatabases.value, key)
  const result = await workspace.loadDatabaseObjects(connection.id, database.name, true)
  loadingDatabases.value = loadingDatabases.value.filter(item => item !== key)
  if (!result.ok) {
    push(result.reason, 'error')
    return
  }
  expanded.value = pushUnique(expanded.value, connection.id)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)
  expandedGroups.value = pushUnique(
    expandedGroups.value,
    groupKeyOf(key, connection.source === 'redis' ? 'keys' : 'tables'),
  )
  push(connection.source === 'redis' ? `已刷新 ${database.name} 的键` : `已刷新数据库 ${database.name}`, 'success')
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text)
    push(`已复制${label}`, 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

async function createDatabase(payload: { name: string; charset?: string; collation?: string }) {
  const connection = workspace.connections.find(item => item.id === createDbConnectionId.value) ?? contextTarget.value
  if (!connection) return
  const name = payload.name.trim()
  const charset = (payload.charset ?? '').trim()
  const collation = (payload.collation ?? '').trim()
  if (!/^[A-Za-z0-9_$-]{1,64}$/.test(name)) {
    push('数据库名称不合法', 'error')
    return
  }
  if (charset && !/^[A-Za-z0-9_]+$/.test(charset)) {
    push('字符集不合法', 'error')
    return
  }
  if (collation && !/^[A-Za-z0-9_]+$/.test(collation)) {
    push('排序规则不合法', 'error')
    return
  }
  if (collation && !charset) {
    push('请先选择字符集再指定排序规则', 'error')
    return
  }
  if (workspace.activeConnection?.id !== connection.id) {
    push('请先打开该连接后再新建数据库', 'error')
    return
  }
  if (!workspace.activeQuery) workspace.addQuery(connection.id, connection.database)
  const sql = buildCreateDatabaseSql(name, charset || undefined, collation || undefined)
  const result = await workspace.execute(sql)
  const suffix = charset ? `（${charset}${collation ? ' / ' + collation : ''}）` : ''
  push(result.ok ? `已创建数据库 ${name}${suffix}` : result.reason, result.ok ? 'success' : 'error')
  if (result.ok) {
    const previousDatabases = [...(connection.databases ?? [])]
    const reconnected = await workspace.connectConnection(connection.id)
    if (!reconnected.ok) {
      push(`数据库已创建，但刷新连接失败：${reconnected.reason}`, 'warning')
      return
    }
    const listed = await workspace.loadDatabases(connection.id, true)
    if (!listed.ok) {
      const names = new Set<string>()
      for (const item of [...previousDatabases, ...(connection.databases ?? []), connection.database, name]) {
        if (item) names.add(item)
      }
      connection.databases = [...names]
    }
    await openDatabase(connection, name)
    if (connection.database && connection.database !== name) void openDatabase(connection, connection.database)
  }
}

function openNewTable(connection?: ConnectionProfile, databaseOverride?: string) {
  const target = connection ?? workspace.activeConnection
  if (!target) {
    push('请先连接数据库', 'error')
    return
  }
  if (target.status !== 'connected') {
    push('请先连接数据库', 'error')
    return
  }
  const database = String(databaseOverride || '').trim()
    || (target.id === workspace.activeConnection?.id
      ? (workspace.activeDatabase || target.database)
      : target.database)
  if (!database) {
    push('该连接没有默认数据库，请先在连接配置中指定默认库', 'warning')
    return
  }
  newTableConnectionId.value = target.id
  newTableDatabase.value = database
  newTableOpen.value = true
}

function onNewTableApplied(result: { table: string; renamed: boolean; isNew: boolean }) {
  const connectionId = newTableConnectionId.value
  const database = newTableDatabase.value
  newTableOpen.value = false
  if (!connectionId || !database) return
  const key = keyOf(connectionId, database)
  expanded.value = pushUnique(expanded.value, connectionId)
  expandedDatabases.value = pushUnique(expandedDatabases.value, key)
  expandedGroups.value = pushUnique(expandedGroups.value, groupKeyOf(key, 'tables'))
  void workspace.loadDatabaseObjects(connectionId, database, true)
  void workspace.openTable(result.table, database, connectionId)
}

async function selectConnection(connection: ConnectionProfile) {
  if (connection.status === 'connected') {
    toggle(connection)
    return
  }
  await connect(connection)
}

function refreshActive() {
  const active = workspace.activeConnection
  if (!active) {
    push('请先连接数据库')
    return
  }
  void refresh(active)
}
</script>

<template>
  <aside
    class="object-sidebar"
    :style="{ '--sidebar-width': sidebarWidth + 'px' }"
    aria-label="数据库对象"
  >
    <div class="sidebar-header">
      <div class="sidebar-title">
        <span class="sidebar-title-text">数据库对象</span>
        <span class="count-chip">{{ totalObjects }}</span>
      </div>
      <div class="sidebar-actions">
        <button class="mini-btn" type="button" title="新建连接" aria-label="新建连接" @click="emit('create')">
          <Plus :size="15" :stroke-width="1.8" />
        </button>
        <button
          v-if="workspace.activeConnection?.source !== 'redis'"
          class="mini-btn"
          type="button"
          title="新建表"
          aria-label="新建表"
          @click="openNewTable()"
        >
          <Table2 :size="15" :stroke-width="1.8" />
        </button>
        <button
          class="mini-btn"
          type="button"
          :title="workspace.activeConnection?.source === 'redis' ? '刷新键列表' : '刷新结构'"
          aria-label="刷新"
          @click="refreshActive"
        >
          <RefreshCw :size="15" :stroke-width="1.8" :class="{ 'is-spinning': refreshing }" />
        </button>
      </div>
    </div>

    <div class="sidebar-search">
      <label class="object-search">
        <svg viewBox="0 0 12 12" width="14" height="14" fill="none" aria-hidden="true">
          <circle cx="5.25" cy="5.25" r="3.4" stroke="currentColor" stroke-width="1.3" />
          <path d="M8.1 8.1 10.2 10.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
        </svg>
        <input ref="filterInput" v-model="filter" type="search" aria-label="筛选对象" placeholder="筛选对象" />
        <button v-if="filter" class="search-clear" type="button" title="清空筛选" aria-label="清空筛选" @click="filter = ''">×</button>
      </label>
    </div>

    <div class="object-tree">
      <p v-if="!workspace.connections.length" class="tree-empty">暂无连接，点击右上角 + 新建</p>
      <p v-else-if="!tree.length" class="tree-empty">没有匹配的对象</p>

      <template v-for="entry in tree" :key="entry.connection.id">
        <button
          class="tree-row conn-row"
          :class="{
            'is-connected': entry.connection.status === 'connected',
            'is-selected': entry.connection.status === 'connected'
              && workspace.activeConnection?.id === entry.connection.id,
          }"
          type="button"
          :aria-expanded="isExpanded(entry.connection.id)"
          :title="entry.connection.status === 'connected'
            ? `${connectionAddress(entry.connection)} · 右键查看更多操作`
            : '点击建立连接，右键查看更多操作'"
          @click="selectConnection(entry.connection)"
          @contextmenu="openContext($event, entry.connection)"
        >
          <span class="tree-chevron">
            <component :is="isExpanded(entry.connection.id) ? ChevronDown : ChevronRight" :size="10" :stroke-width="2" />
          </span>
          <span class="tree-icon"><Server :size="13" :stroke-width="1.6" /></span>
          <span class="tree-name">{{ entry.connection.name }}</span>
          <span class="tree-dot" />
          <span class="tree-meta">{{ sourceMeta[entry.connection.source].label }}</span>
        </button>

        <template v-if="isExpanded(entry.connection.id)">
          <template v-if="entry.databases.length">
            <template v-for="database in entry.databases" :key="database.key">
              <button
                class="tree-row depth-1 db-row"
                type="button"
                :aria-expanded="database.open"
                :aria-label="'展开数据库 ' + database.name + '，右键可新建表'"
                :title="database.name + ' · 右键新建表'"
                @click="toggleDatabase(entry.connection, database)"
                @contextmenu.prevent.stop="openDatabaseMenu($event, entry.connection, database)"
              >
                <span class="tree-chevron">
                  <component :is="database.open ? ChevronDown : ChevronRight" :size="10" :stroke-width="2" />
                </span>
                <span class="tree-icon tone-database"><Database :size="13" :stroke-width="1.6" /></span>
                <span class="tree-name">{{ database.name }}</span>
                <span v-if="database.loading" class="tree-meta">读取中</span>
              </button>

              <template v-if="database.open">
                <p v-if="database.loading && !database.objects" class="tree-empty depth-3">正在读取对象…</p>
                <p v-else-if="!database.objects" class="tree-empty depth-3">对象读取失败，点击刷新重试</p>
                <template v-else>
                  <p
                    v-if="entry.connection.source === 'redis' && !database.groups.some(item => item.total)"
                    class="tree-empty depth-3"
                  >{{ keyStateOf(database)?.match || keyStateOf(database)?.type ? '没有匹配的键' : '该库没有键，或当前账号无权访问' }}</p>
                  <template v-for="group in database.groups" :key="group.key">
                    <button
                      class="tree-row depth-2 is-group"
                      type="button"
                      :aria-expanded="group.total > 0 ? group.open : undefined"
                      :aria-label="'展开分组 ' + group.label"
                      @click="toggleGroup(group)"
                    >
                      <span class="tree-chevron">
                        <component
                          :is="group.open && group.total > 0 ? ChevronDown : ChevronRight"
                          :size="10"
                          :stroke-width="2"
                        />
                      </span>
                      <span class="tree-icon" :class="'tone-' + group.tone">
                        <component :is="group.icon" :size="13" :stroke-width="1.6" />
                      </span>
                      <span class="tree-name tree-group-name">
                        {{ group.label }}<span class="tree-count">{{ group.total }}</span>
                      </span>
                    </button>

                    <div v-if="group.id === 'keys' && group.open" class="key-tools">
                      <input
                        v-model="keyMatch[database.key]"
                        class="key-match"
                        type="text"
                        spellcheck="false"
                        placeholder="MATCH 模式，如 user:*"
                        :disabled="keyStateOf(database)?.loading"
                        @keydown.enter.prevent="scanKeys(database, true)"
                      >
                      <select
                        class="key-type-filter"
                        :value="keyType[database.key] ?? keyStateOf(database)?.type ?? ''"
                        aria-label="按键类型过滤"
                        :disabled="keyStateOf(database)?.loading"
                        @change="changeKeyType(database, ($event.target as HTMLSelectElement).value)"
                      >
                        <option value="">全部类型</option>
                        <option v-for="type in REDIS_KEY_TYPES" :key="type" :value="type">{{ type }}</option>
                      </select>
                      <button
                        class="mini-btn"
                        type="button"
                        title="按模式重新扫描"
                        aria-label="按模式重新扫描"
                        :disabled="keyStateOf(database)?.loading"
                        @click="scanKeys(database, true)"
                      >
                        <RefreshCw
                          :size="11"
                          :stroke-width="1.8"
                          :class="{ 'is-spinning': keyStateOf(database)?.loading }"
                        />
                      </button>
                    </div>
                    <div v-if="group.id === 'keys' && group.open" class="key-tools is-secondary">
                      <button
                        class="key-chip-btn"
                        :class="{ 'is-on': keyGrouping }"
                        type="button"
                        :title="keyGrouping ? '已按键名 : 前缀折叠分组，点击平铺' : '已平铺，点击按 : 前缀分组'"
                        :aria-pressed="keyGrouping"
                        @click="toggleKeyGrouping"
                      >
                        <FolderTree :size="11" :stroke-width="1.7" />
                        前缀分组
                      </button>
                      <button
                        class="key-chip-btn"
                        :class="{ 'is-on': bigKeyMode[database.key] }"
                        type="button"
                        :title="`标记 MEMORY USAGE ≥ ${formatBytes(bigKeyThreshold)} 的大键（会额外读取内存占用）`"
                        :aria-pressed="Boolean(bigKeyMode[database.key])"
                        :disabled="keyStateOf(database)?.loading"
                        @click="toggleBigKeyScan(database)"
                      >
                        <TriangleAlert :size="11" :stroke-width="1.7" />
                        大键告警
                      </button>
                      <button
                        class="key-chip-btn"
                        type="button"
                        title="打开 Pub/Sub / MONITOR 只读流"
                        @click="openStreamPanel(database)"
                      >
                        <RadioTower :size="11" :stroke-width="1.7" />
                        实时流
                      </button>
                    </div>

                    <template v-if="group.open && group.items.length">
                      <template v-if="group.id === 'keys'">
                        <template v-for="row in keyRowsOf(database, group)" :key="group.key + '::' + row.kind + '::' + row.path">
                          <button
                            v-if="row.kind === 'folder'"
                            class="tree-row key-folder"
                            type="button"
                            :style="keyRowStyle(row.depth)"
                            :aria-expanded="row.open"
                            :title="`${row.path}: · ${row.count} 个键`"
                            @click="toggleFolder(database, row)"
                          >
                            <span class="tree-chevron">
                              <component :is="row.open ? ChevronDown : ChevronRight" :size="10" :stroke-width="2" />
                            </span>
                            <span class="tree-icon tone-key"><FolderTree :size="12" :stroke-width="1.6" /></span>
                            <span class="tree-name">{{ row.label }}:</span>
                            <span class="tree-count">{{ row.count }}</span>
                          </button>
                          <div
                            v-else
                            class="tree-row obj-row key-leaf"
                            :style="keyRowStyle(row.depth)"
                            :title="`${row.label} · 右键查看更多操作`"
                            @contextmenu.prevent.stop="openKeyRowContext($event, database, group, row)"
                          >
                            <button
                              class="obj-hit"
                              type="button"
                              :aria-label="`打开键 ${row.label}`"
                              @click="openKeyRow(database, row)"
                            >
                              <span class="tree-icon tone-key"><KeyRound :size="12" :stroke-width="1.6" /></span>
                              <span class="tree-name">{{ row.label }}</span>
                              <TriangleAlert
                                v-if="isBigKey(row.key)"
                                class="key-big-icon"
                                :size="11"
                                :stroke-width="1.8"
                                :aria-label="bigKeyTitle(row.key)"
                              />
                              <span
                                v-if="row.key?.rows"
                                class="tree-meta"
                                :class="'key-type-' + (row.key?.rows || 'none')"
                              >{{ keyMetaText(row.key) }}</span>
                            </button>
                            <button
                              class="tree-more"
                              type="button"
                              title="更多操作"
                              :aria-label="`${row.label} 更多操作`"
                              @click.stop="openKeyRowContext($event, database, group, row)"
                            >
                              <Ellipsis :size="12" :stroke-width="1.8" />
                            </button>
                          </div>
                        </template>
                      </template>
                      <template v-else>
                        <div
                          v-for="item in group.items"
                          :key="group.key + '::' + item.name"
                          class="tree-row depth-3 obj-row"
                          :class="{ 'is-selected': isCurrent(entry.connection, database, item, group) }"
                          :title="`${item.name} · ${group.label} · 右键查看更多操作`"
                          @contextmenu.prevent.stop="openObjectContext($event, database, group, item)"
                        >
                          <button
                            class="obj-hit"
                            type="button"
                            :aria-label="`打开${group.label} ${item.name}`"
                            @click="openObject(database, group, item)"
                          >
                            <span class="tree-icon" :class="'tone-' + group.tone">
                              <component :is="group.icon" :size="13" :stroke-width="1.6" />
                            </span>
                            <span class="tree-name">{{ item.name }}</span>
                            <span
                              v-if="group.id === 'tables' && item.rows"
                              class="tree-meta"
                            >{{ item.rows }}</span>
                          </button>
                          <button
                            class="tree-more"
                            type="button"
                            title="更多操作"
                            :aria-label="`${item.name} 更多操作`"
                            @click.stop="openObjectMenu($event, database, group, item)"
                          >
                            <Ellipsis :size="12" :stroke-width="1.8" />
                          </button>
                        </div>
                      </template>
                    </template>

                    <button
                      v-if="group.id === 'keys' && group.open && keyStateOf(database) && keyStateOf(database)?.done === false"
                      class="tree-row depth-3 key-more"
                      type="button"
                      :disabled="keyStateOf(database)?.loading"
                      @click="scanKeys(database, false)"
                    >
                      <span class="tree-chevron">
                        <ChevronDown :size="10" :stroke-width="2" />
                      </span>
                      <span class="tree-name">
                        {{ keyStateOf(database)?.loading
                          ? '扫描中…'
                          : `加载更多（已加载 ${loadedKeyCount(database)}${keyStateOf(database)?.match || keyStateOf(database)?.type ? '' : ` / ${keyStateOf(database)?.total || '?'}`}）` }}
                      </span>
                    </button>
                  </template>
                </template>
              </template>
            </template>
          </template>

          <p v-else-if="entry.connection.status !== 'connected'" class="tree-empty depth-2">未连接，点击名称建立连接</p>
          <p v-else class="tree-empty depth-2">该账号没有可访问的数据库</p>
        </template>
      </template>
    </div>

    <div class="sidebar-footer-divider" />
    <div class="sidebar-footer">
      <span class="status-inline">
        <span class="status-dot" :class="{ 'is-off': workspace.activeConnection?.status !== 'connected' }" />
        <span class="status-label">{{ workspace.activeConnection?.status === 'connected' ? '实时连接' : '未连接' }}</span>
      </span>
      <span class="sidebar-host" :title="workspace.activeConnection ? connectionAddress(workspace.activeConnection) : ''">
        {{ workspace.activeConnection ? connectionAddress(workspace.activeConnection) : '—' }}
      </span>
    </div>

    <div
      ref="resizerEl"
      class="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整数据库对象面板宽度"
      title="拖动调整宽度"
      @pointerdown="onResizeStart"
      @pointermove="onResizeMove"
      @pointerup="onResizeEnd"
      @pointercancel="onResizeEnd"
    >
      <i /><i /><i />
    </div>

    <ContextMenu :open="ctxOpen" :x="ctxX" :y="ctxY" :items="ctxItems" @close="ctxOpen = false" />
    <ContextMenu
      :open="objectMenu.open"
      :x="objectMenu.x"
      :y="objectMenu.y"
      :items="objectMenu.items"
      @close="objectMenu.open = false"
    />
    <ConnectionDetails :open="detailsOpen" :connection="contextTarget" @close="detailsOpen = false" />
    <RedisKeyDialog
      :open="keyDialog.open"
      :connection-id="keyDialog.connectionId"
      :database="keyDialog.database"
      :name="keyDialog.name"
      @close="keyDialog.open = false"
      @changed="onKeyChanged"
    />
    <RedisStreamDialog
      v-if="streamDialog.open"
      :open="streamDialog.open"
      :connection-id="streamDialog.connectionId"
      :database="streamDialog.database"
      @close="streamDialog.open = false"
    />
    <CreateDatabase
      :open="createDbOpen"
      :connection-id="createDbConnectionId"
      @close="createDbOpen = false"
      @submit="createDatabase"
    />
    <SqliteTableDialog
      v-if="newTableConnectionId && newTableDatabase && newTableSource === 'sqlite'"
      v-model:open="newTableOpen"
      :connection-id="newTableConnectionId"
      :database="newTableDatabase"
      is-new
      @applied="onNewTableApplied"
    />
    <TableDesignerDialog
      v-else-if="newTableConnectionId && newTableDatabase"
      v-model:open="newTableOpen"
      :connection-id="newTableConnectionId"
      :database="newTableDatabase"
      is-new
      @applied="onNewTableApplied"
    />
    <SqliteTableDialog
      v-if="editTableConnectionId && editTableDatabase && editTableName && editTableSource === 'sqlite'"
      v-model:open="editTableOpen"
      :connection-id="editTableConnectionId"
      :database="editTableDatabase"
      :table="editTableName"
      @applied="onEditTableApplied"
    />
    <TableDesignerDialog
      v-else-if="editTableConnectionId && editTableDatabase && editTableName"
      v-model:open="editTableOpen"
      :connection-id="editTableConnectionId"
      :database="editTableDatabase"
      :table="editTableName"
      @applied="onEditTableApplied"
    />

    <ObjectNameDialog
      :open="nameDialog.open"
      :title="nameDialog.mode === 'rename' ? '重命名表' : '复制表结构'"
      :subtitle="nameDialog.mode === 'rename'
        ? `${nameDialog.database}.${nameDialog.table} · 只改表名，数据和索引保持不动`
        : `${nameDialog.database}.${nameDialog.table} · 复制字段、索引与约束`"
      :label="nameDialog.mode === 'rename' ? '新表名' : '新表名称'"
      :initial="nameDialog.mode === 'duplicate' ? nameDialog.table + '_copy' : nameDialog.table"
      :confirm-label="nameDialog.mode === 'rename' ? '重命名' : '复制'"
      :with-data-option="nameDialog.mode === 'duplicate'"
      @close="nameDialog.open = false"
      @submit="submitNameDialog"
    />

    <ObjectDefinitionDialog
      v-if="definitionDialog.connectionId && definitionDialog.name"
      :open="definitionDialog.open"
      :connection-id="definitionDialog.connectionId"
      :database="definitionDialog.database"
      :type="definitionDialog.type"
      :name="definitionDialog.name"
      @close="definitionDialog.open = false"
      @applied="onDefinitionApplied"
    />

    <NewViewDialog
      v-if="newViewDialog.connectionId"
      :open="newViewDialog.open"
      :connection-id="newViewDialog.connectionId"
      :database="newViewDialog.database"
      @close="newViewDialog.open = false"
      @applied="onViewCreated"
    />

    <NewObjectDialog
      v-if="newObjectDialog.connectionId"
      :open="newObjectDialog.open"
      :connection-id="newObjectDialog.connectionId"
      :database="newObjectDialog.database"
      :type="newObjectDialog.type"
      @close="newObjectDialog.open = false"
      @applied="onObjectCreated"
    />

    <TableDdlDialog
      v-if="tableDdlDialog.connectionId"
      :open="tableDdlDialog.open"
      :connection-id="tableDdlDialog.connectionId"
      :database="tableDdlDialog.database"
      :table="tableDdlDialog.table"
      @close="tableDdlDialog.open = false"
      @open-query="onDdlOpenQuery"
    />

    <DatabaseCharsetDialog
      v-if="dbCharsetDialog.connectionId"
      :open="dbCharsetDialog.open"
      :connection-id="dbCharsetDialog.connectionId"
      :database="dbCharsetDialog.database"
      @close="dbCharsetDialog.open = false"
      @applied="onDbCharsetApplied"
    />
  </aside>
</template>