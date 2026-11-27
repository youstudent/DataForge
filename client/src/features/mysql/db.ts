import { toPlain } from '@/lib/ipc'

export interface DbColumn { name: string; type: string }export type DbCell = string | number | null

export interface DbProfile {
  id: string
  name: string
  host: string
  port: number
  username: string
  database: string
  /** SQLite 等文件型数据源的本地文件路径 */
  file?: string
  /** 驱动类型：主进程按此选择 MySQL / Redis / SQLite 实现 */
  source?: string
  ssl: boolean
  /** 是否校验证书链与主机名，默认 true */
  sslVerify?: boolean
  ssh?: boolean
  sshHost?: string
  sshPort?: number
  sshUser?: string
  sshAuth?: 'password' | 'key'
  sshKeyPath?: string
  sshVerifyHost?: boolean
}

export interface DbTestResult {
  ok: boolean
  version?: string
  latency?: number
  /** 友好文案，例如「用户名或密码不正确」 */
  error?: string
  /** 驱动原始错误码，例如 ER_ACCESS_DENIED_ERROR */
  code?: string
  /** 驱动原始错误消息 */
  detail?: string
}

export interface DbConnectResult extends DbTestResult {
  database?: string
  /** 连接会话的字符集与排序规则，由服务端返回 */
  charset?: string
  collation?: string
  /** 默认库的对象分组 */
  objects?: DbObjects
  /** 未指定数据库时返回可访问的库列表 */
  databases?: string[]
  tunnel?: boolean
}

export interface DbObjectNode {
  name: string
  rows?: string
  /** Redis 键的剩余过期时间（毫秒，-1 永久，-2 不存在）；其它数据源为空 */
  ttl?: number
  /** Redis 键的内存占用（MEMORY USAGE 字节数），仅按需扫描大键时返回 */
  memory?: number
}

/** 按类型分组的库对象 */
export interface DbObjects {
  tables: DbObjectNode[]
  views: DbObjectNode[]
  procedures: DbObjectNode[]
  functions: DbObjectNode[]
  triggers: DbObjectNode[]
  events: DbObjectNode[]
  /** Redis 键列表，rows 为键类型；其它数据源为空 */
  keys?: DbObjectNode[]
}

export interface DbObjectsResult {
  ok: boolean
  database?: string
  objects?: DbObjects
  databases?: string[]
  /** Redis SCAN 游标分页：下一页游标（'0' 表示已扫完） */
  cursor?: string
  done?: boolean
  /** Redis 当前 DB 的键总数（DBSIZE） */
  total?: number
  error?: string
  detail?: string
}

export interface DbObjectsQuery {
  cursor?: string
  /** SCAN MATCH 模式，例如 user:* */
  match?: string
  limit?: number
  /** 按键类型过滤（SCAN ... TYPE，Redis 6.0+；老版本自动本地过滤） */
  type?: string
  /** 同时计算每个键的 MEMORY USAGE（大键标记） */
  withMemory?: boolean
}

export type DbRedisKeyPreview =
  | { type: 'string'; text: string; truncated: boolean }
  | { type: 'table'; columns: DbColumn[]; rows: DbCell[][]; truncated: boolean }

export interface DbRedisKeyMeta {
  key: string
  type: string
  /** PTTL，-1 永久，-2 键不存在 */
  ttl: number
  encoding: string
  /** MEMORY USAGE 字节数，0 表示不可用 */
  memory: number
  length: number
  preview: DbRedisKeyPreview
}

export interface DbRedisKeyMetaResult {
  ok: boolean
  meta?: DbRedisKeyMeta
  error?: string
  detail?: string
  code?: string
}

export interface DbRedisKeyValueResult {
  ok: boolean
  value?: string
  truncated?: boolean
  missing?: boolean
  error?: string
  detail?: string
}

export type DbRedisKeyAction =
  | 'delete' | 'rename' | 'ttl' | 'persist'
  | 'set' | 'hset' | 'hdel' | 'sadd' | 'srem' | 'zadd' | 'zrem' | 'rpush' | 'lrem' | 'linsert'

export interface DbRedisKeyActionResult {
  ok: boolean
  affected?: number
  error?: string
  detail?: string
  code?: string
}

export interface DbRedisSelectResult {
  ok: boolean
  database?: string
  error?: string
  detail?: string
}

/** Pub/Sub / MONITOR 只读流模式 */
export type DbRedisStreamMode = 'subscribe' | 'psubscribe' | 'monitor'

export interface DbRedisStreamEvent {
  kind: 'message' | 'status' | 'log' | 'error'
  /** 频道（message 事件） */
  channel?: string
  /** 模式订阅命中的模式（pmessage 事件） */
  pattern?: string
  /** 消息内容 / MONITOR 原始行 */
  payload?: unknown
  text?: string
}

export interface DbRedisStreamBatch {
  streamId: string
  type: 'events' | 'closed'
  events?: DbRedisStreamEvent[]
  /** 因积压过多被丢弃的事件数 */
  dropped?: number
  reason?: string
}

export interface DbRedisStreamStartResult {
  ok: boolean
  mode?: string
  channels?: string[]
  message?: string
  error?: string
  detail?: string
  code?: string
}

export interface DbCharsetOption {
  name: string
  defaultCollation: string
  description: string
  maxLength?: number
}

export interface DbCollationOption {
  name: string
  charset: string
  isDefault: boolean
}

export interface DbCharacterSetsResult {
  ok: boolean
  charsets?: DbCharsetOption[]
  collations?: DbCollationOption[]
  server?: { charset: string; collation: string }
  error?: string
  detail?: string
}

export interface DbTableConvertCharsetPayload {
  connectionId: string
  database: string
  table: string
  charset: string
  collation?: string | null
  /** 长任务标识，用于订阅进度与取消（可选） */
  requestId?: string
}

/** 长任务进度事件：导入 / 字符集转换 / 表结构变更共用 */
export interface DbTaskProgress {
  taskId: string
  phase: string
  hint?: string
  current?: number
  total?: number
  sql?: string
  rows?: number
  inserted?: number
  estimatedRows?: number
}

export interface DbTableConvertCharsetResult {
  ok: boolean
  canceled?: boolean
  sql?: string
  warnings?: string[]
  estimatedRows?: number
  engine?: string
  currentCharset?: string
  currentCollation?: string
  elapsed?: string
  error?: string
  detail?: string
  code?: string
}

export interface DbTableColumnMeta {
  name: string
  dataType: string
  columnType: string
  nullable: boolean
  defaultValue: string | number | null
  columnKey: string
  extra: string
  comment: string
}

export interface DbTableKey {
  name: string
  columns: string[]
  nullable: boolean
}

export interface DbTableIdentifier {
  kind: 'primary' | 'unique'
  name: string
  columns: string[]
}

export interface DbTableMeta {
  database: string
  table: string
  type: 'table' | 'view'
  engine: string
  /** 引擎是否支持事务：MyISAM 等非事务引擎提交时逐条生效，失败无法回滚 */
  transactional: boolean
  estimatedRows: number
  columns: DbTableColumnMeta[]
  primaryKey: string[]
  uniqueKeys: DbTableKey[]
  identifier: DbTableIdentifier | null
  editable: boolean
  readOnlyReason: string
}

export type DbTableFilterOperator =
  'contains' | 'equals' | 'notEquals' | 'gt' | 'gte' | 'lt' | 'lte' | 'isNull' | 'isNotNull'

export interface DbTableFilter {
  column: string
  operator: DbTableFilterOperator
  value?: string
}

export interface DbTableOrder {
  column: string
  direction: 'asc' | 'desc'
}

export interface DbTableMetaResult {
  ok: boolean
  meta?: DbTableMeta
  error?: string
  detail?: string
  code?: string
}

export interface DbTableStructureColumn {
  name: string
  dataType: string
  columnType: string
  nullable: boolean
  defaultValue: DbCell
  extra: string
  comment: string
  position: number
  characterSet: string | null
  collation: string | null
  generationExpression: string
  generated: boolean
  autoIncrement: boolean
  onUpdate: boolean
}

export interface DbTableStructureIndexColumn {
  name: string
  subPart: number | null
}

export interface DbTableStructureIndex {
  name: string
  primary: boolean
  unique: boolean
  type: string
  /** SQLite 专用：约束自动索引为 null，显式索引带原始 DDL */
  sql?: string | null
  columns: DbTableStructureIndexColumn[]
}

export interface DbTableStructureForeignKey {
  name: string
  columns: string[]
  refDatabase: string
  refTable: string
  refColumns: string[]
  onUpdate: string
  onDelete: string
}

export interface DbTableStructure {
  database: string
  table: string
  isView: boolean
  engine: string
  rowFormat?: string
  charset: string
  collation: string
  comment: string
  autoIncrement: number | null
  columns: DbTableStructureColumn[]
  indexes: DbTableStructureIndex[]
  checks?: DbTableStructureCheck[]
  foreignKeys: DbTableStructureForeignKey[]
}

export interface DbTableStructureCheck {
  name: string
  expression: string
  enforced: boolean
}

export interface DbTableStructureResult {
  ok: boolean
  structure?: DbTableStructure
  error?: string
  detail?: string
  code?: string
}

export type DbColumnDefaultMode = 'none' | 'null' | 'value' | 'expression'

export interface DbTableDesignColumn {
  originalName?: string | null
  name: string
  dataType: string
  length?: string
  values?: string[]
  unsigned?: boolean
  nullable: boolean
  defaultMode: DbColumnDefaultMode
  defaultValue?: string
  autoIncrement?: boolean
  onUpdate?: boolean
  comment?: string
  characterSet?: string | null
  collation?: string | null
  generated?: boolean
  /** virtual（默认）/ stored */
  generatedKind?: 'virtual' | 'stored'
  generationExpression?: string
}

export interface DbTableDesignIndex {
  originalName?: string | null
  name: string
  unique: boolean
  columns: string[]
  /** normal / fulltext / spatial，默认 normal */
  kind?: 'normal' | 'fulltext' | 'spatial'
  using?: '' | 'BTREE' | 'HASH'
  /** 与 columns 平行，null 表示全长 */
  prefixes?: Array<number | null>
}

export interface DbTableDesignCheck {
  originalName?: string | null
  name: string
  expression: string
  enforced: boolean
}

export interface DbTableDesignForeignKey {
  originalName?: string | null
  name: string
  columns: string[]
  refDatabase: string
  refTable: string
  refColumns: string[]
  onUpdate?: string
  onDelete?: string
}

export interface DbTableDesignPayload {
  connectionId: string
  database: string
  table: string
  originalTable?: string | null
  isNew: boolean
  columns: DbTableDesignColumn[]
  primaryKey: string[]
  indexes: DbTableDesignIndex[]
  foreignKeys?: DbTableDesignForeignKey[] | null
  /** 存储引擎与行格式，留空表示沿用默认 / 当前值 */
  engine?: string
  rowFormat?: string
  checks?: DbTableDesignCheck[]
  charset?: string | null
  collation?: string | null
  comment?: string
  originalColumns?: string[]
  originalIndexes?: string[]
  originalStructure?: DbTableStructure | null
  /** 长任务标识，仅执行时使用，不参与预览内容哈希 */
  requestId?: string
}

export interface DbTableDesignResult {
  ok: boolean
  isNew?: boolean
  canceled?: boolean
  /** 预览发放的一次性令牌，执行时必须原样带回 */
  applyToken?: string
  statements?: string[]
  sql?: string
  warnings?: string[]
  targetTable?: string
  originalTable?: string | null
  renamed?: boolean
  results?: { sql: string; ok: boolean; error?: string; detail?: string }[]
  error?: string
  detail?: string
  code?: string
}

/** SQLite 表设计器的字段定义 */
export interface DbSqliteDesignColumn {
  originalName?: string | null
  name: string
  type: string
  notNull: boolean
  primaryKey: boolean
  autoIncrement: boolean
  unique: boolean
  defaultValue: string
}

export interface DbSqliteDesignPayload {
  connectionId: string
  database: string
  table: string
  isNew: boolean
  columns: DbSqliteDesignColumn[]
}

export interface DbSqliteDesignResult {
  ok: boolean
  sql?: string
  statements?: string[]
  warnings?: string[]
  /** 需要重建表（复制数据 + 重建索引） */
  rebuild?: boolean
  error?: string
  detail?: string
  code?: string
  elapsed?: string
}

/** 可管理定义的对象类型（表结构走表设计器） */
export type DbObjectType = 'table' | 'view' | 'procedure' | 'function' | 'trigger' | 'event'

export interface DbDdlStepResult {
  sql: string
  ok: boolean
  error?: string
  detail?: string
  affectedRows?: number
}

export interface DbDdlResult {
  ok: boolean
  canceled?: boolean
  error?: string
  detail?: string
  code?: string
  sql?: string
  table?: string
  /** 例程重建时 DROP 成功但 CREATE 失败，对象已被删除 */
  partial?: boolean
  failedSql?: string
  results?: DbDdlStepResult[]
}

export interface DbTableActionPayload {
  action: 'drop' | 'truncate' | 'rename' | 'duplicate'
  database: string
  table: string
  newName?: string
  withData?: boolean
}

export interface DbObjectDefinitionResult {
  ok: boolean
  type?: DbObjectType
  database?: string
  name?: string
  sql?: string
  context?: Record<string, string>
  error?: string
  detail?: string
}

export interface DbDatabaseCharsetResult extends DbDdlResult {
  database?: string
  charset?: string
  collation?: string | null
  currentCharset?: string
  currentCollation?: string
  warnings?: string[]
}

export interface DbTablePagePayload {
  connectionId: string
  database: string
  table: string
  page: number
  pageSize: number
  /** 多列排序：数组；兼容旧版单列对象 */
  orderBy?: DbTableOrder | DbTableOrder[] | null
  filters?: DbTableFilter[]
  /** 导出等连续分页场景可跳过 COUNT 查询 */
  skipCount?: boolean
}

export interface DbTablePageResult {
  ok: boolean
  columns?: DbColumn[]
  rows?: DbCell[][]
  page?: number
  pageSize?: number
  total?: number
  elapsed?: string
  /** 服务端实际应用的排序（仅用户指定的列，不含决胜主键） */
  orderBy?: DbTableOrder[] | null
  filters?: DbTableFilter[]
  error?: string
  detail?: string
  code?: string
}

export interface DbTableCommitChange {
  kind: 'value' | 'null' | 'default'
  value?: string | number
}

export interface DbTableCommitUpdate {
  original: Record<string, DbCell>
  changes: Record<string, DbTableCommitChange>
}

export interface DbTableCommitDelete {
  original: Record<string, DbCell>
}

export interface DbTableCommitInsert {
  values: Record<string, DbTableCommitChange>
}

export interface DbTableCommitConflict {
  rowKey: string
  columns: string[]
}

export interface DbTableCommitPayload {
  connectionId: string
  database: string
  table: string
  updates: DbTableCommitUpdate[]
  deletes: DbTableCommitDelete[]
  inserts: DbTableCommitInsert[]
}

export interface DbTableCommitResult {
  ok: boolean
  updated?: number
  deleted?: number
  inserted?: number
  elapsed?: string
  error?: string
  detail?: string
  code?: string
  conflicts?: DbTableCommitConflict[]
}

export interface DbStartResult {
  ok: boolean
  streaming?: boolean
  error?: string
  code?: string
  detail?: string
}

export interface DbResultSet {
  columns: DbColumn[]
  rows: DbCell[][]
  /** 产生该结果集的命令文本（Redis 多命令执行时使用） */
  statement?: string
  /** 该结果集对应命令执行失败 */
  error?: boolean
}

export interface DbStreamEvent {
  requestId: string
  type: 'columns' | 'rows' | 'done' | 'error'
  columns?: DbColumn[]
  rows?: DbCell[][]
  /** 多结果集时的结果集序号 */
  setIndex?: number
  sets?: DbResultSet[]
  total?: number
  affectedRows?: number
  truncated?: boolean
  cancelled?: boolean
  elapsed?: number
  error?: string
  code?: string
  detail?: string
  /** Redis 多命令执行时，第一条失败命令的信息 */
  failed?: { statement: string; error: string; code?: string; detail?: string }
  /** Redis 执行 SELECT 后的实际选库（dbN） */
  database?: string
}

export type TransactionAction = 'begin' | 'commit' | 'rollback'

export interface DbTransactionResult {
  ok: boolean
  transaction?: boolean
  error?: string
  detail?: string
}

export type ExportFormat = 'csv' | 'json' | 'xlsx'

export interface ExportStartResult {
  ok: boolean
  token?: string
  path?: string
  format?: ExportFormat
  canceled?: boolean
  error?: string
}

export interface ExportEndResult {
  ok: boolean
  path?: string
  count?: number
  /** 有单元格超过 Excel 单格字符上限被截断时的数量 */
  truncated?: number
  error?: string
}

export interface DbTableExportPayload {
  connectionId: string
  database: string
  table: string
  /** 要导出的列（与网格可见列一致），服务端按此顺序 SELECT */
  columns: string[]
  filters?: DbTableFilter[]
  orderBy?: DbTableOrder | DbTableOrder[] | null
  format: ExportFormat
  fileName: string
  title: string
  /** 长任务标识，用于订阅进度与取消 */
  requestId: string
}

export interface DbTableExportProgress {
  taskId: string
  rows: number
}

export interface DbTableExportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  count?: number
  /** 超长单元格被截断的数量（Excel） */
  truncated?: number
  elapsed?: string
  error?: string
}

interface DesktopDbBridge {
  test: (profile: DbProfile, password: string, sshPassword?: string) => Promise<DbTestResult>
  connect: (id: string, profile: DbProfile, password: string, sshPassword?: string) => Promise<DbConnectResult>
  disconnect: (id: string) => Promise<{ ok: boolean }>
  start: (payload: { connectionId: string; requestId: string; sql: string }) => Promise<DbStartResult>
  cancel: (requestId: string) => Promise<{ ok: boolean; error?: string }>
  transaction: (id: string, action: TransactionAction) => Promise<DbTransactionResult>
  objects: (id: string, database: string, options?: DbObjectsQuery) => Promise<DbObjectsResult>
  redisKeyMeta: (id: string, database: string, key: string) => Promise<DbRedisKeyMetaResult>
  redisKeyValue: (id: string, database: string, key: string) => Promise<DbRedisKeyValueResult>
  redisKeyAction: (id: string, database: string, key: string, action: DbRedisKeyAction, value?: string | number | Record<string, string | number>) => Promise<DbRedisKeyActionResult>
  redisSelect: (id: string, database: string) => Promise<DbRedisSelectResult>
  redisStreamStart: (payload: {
    connectionId: string
    streamId: string
    mode: DbRedisStreamMode
    channels?: string[]
  }) => Promise<DbRedisStreamStartResult>
  redisStreamStop: (streamId: string) => Promise<{ ok: boolean }>
  onRedisStream: (callback: (payload: DbRedisStreamBatch) => void) => () => void
  tableMeta: (id: string, database: string, table: string) => Promise<DbTableMetaResult>
  tablePage: (payload: DbTablePagePayload) => Promise<DbTablePageResult>
  tableExport?: (payload: DbTableExportPayload) => Promise<DbTableExportResult>
  onExportProgress?: (callback: (payload: DbTableExportProgress) => void) => () => void
  tableStructure: (id: string, database: string, table: string) => Promise<DbTableStructureResult>
  tableDesignPreview: (payload: DbTableDesignPayload) => Promise<DbTableDesignResult>
  tableDesignApply: (payload: DbTableDesignPayload & { applyToken?: string; requestId?: string }) => Promise<DbTableDesignResult>
  sqliteDesignPreview?: (payload: DbSqliteDesignPayload) => Promise<DbSqliteDesignResult>
  sqliteDesignApply?: (payload: DbSqliteDesignPayload) => Promise<DbSqliteDesignResult>
  tableCommit: (payload: DbTableCommitPayload) => Promise<DbTableCommitResult>
  databases: (id: string) => Promise<DbObjectsResult>
  characterSets: (id: string) => Promise<DbCharacterSetsResult>
  tableAction: (id: string, payload: DbTableActionPayload) => Promise<DbDdlResult>
  dropDatabase: (id: string, database: string) => Promise<DbDdlResult>
  databaseCharsetPreview: (id: string, payload: { database: string; charset: string; collation?: string | null }) => Promise<DbDatabaseCharsetResult>
  databaseCharsetApply: (id: string, payload: { database: string; charset: string; collation?: string | null }) => Promise<DbDatabaseCharsetResult>
  objectDefinition: (id: string, payload: { type: DbObjectType; database: string; name: string }) => Promise<DbObjectDefinitionResult>
  createView: (id: string, payload: { database: string; name: string; select: string }) => Promise<DbDdlResult>
  objectApply: (id: string, payload: { type: DbObjectType; database: string; name: string; sql: string }) => Promise<DbDdlResult>
  createObject: (id: string, payload: { type: DbObjectType; database: string; sql: string }) => Promise<DbDdlResult>
  objectDrop: (id: string, payload: { type: DbObjectType; database: string; name: string }) => Promise<DbDdlResult>
  tableConvertCharsetPreview: (id: string, payload: DbTableConvertCharsetPayload) => Promise<DbTableConvertCharsetResult>
  tableConvertCharsetApply: (id: string, payload: DbTableConvertCharsetPayload) => Promise<DbTableConvertCharsetResult>
  onConvertProgress?: (callback: (payload: DbTaskProgress) => void) => () => void
  onDesignProgress?: (callback: (payload: DbTaskProgress) => void) => () => void
  onStream: (callback: (event: DbStreamEvent) => void) => () => void
}

interface DesktopConfigBridge {
  load: () => Promise<unknown[]>
  save: (list: unknown[]) => Promise<{ ok: boolean; error?: string; path?: string }>
}

interface DesktopExportBridge {
  start: (payload: {
    columns: string[]
    fileName?: string
    title?: string
    format?: ExportFormat
  }) => Promise<ExportStartResult>
  chunk: (token: string, rows: DbCell[][]) => Promise<{ ok: boolean; error?: string }>
  end: (token: string) => Promise<ExportEndResult>
  cancel: (token: string) => Promise<{ ok: boolean }>
}

const desktop = (window as unknown as {
  desktop?: { db?: DesktopDbBridge; config?: DesktopConfigBridge; exporter?: DesktopExportBridge }
}).desktop

const bridge = desktop?.db
const configBridge = desktop?.config
const exportBridge = desktop?.exporter

/** 是否运行在带数据库能力的桌面端（浏览器预览为 false） */
export const hasDesktopDb = Boolean(bridge)
export const hasDesktopConfig = Boolean(configBridge)
export const hasDesktopExport = Boolean(exportBridge)

export async function dbTest(profile: DbProfile, password: string, sshPassword = ''): Promise<DbTestResult | null> {
  if (!bridge) return null
  try {
    return await bridge.test({ ...profile }, password, sshPassword)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '测试连接失败' }
  }
}

export async function dbConnect(profile: DbProfile, password: string, sshPassword = ''): Promise<DbConnectResult | null> {
  if (!bridge) return null
  try {
    return await bridge.connect(profile.id, { ...profile }, password, sshPassword)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '连接失败' }
  }
}

export async function dbDisconnect(id: string) {
  if (!bridge) return { ok: true }
  try {
    return await bridge.disconnect(id)
  } catch {
    return { ok: false }
  }
}

/** 启动流式查询，返回取消订阅函数 */
export function dbStartQuery(
  payload: { connectionId: string; requestId: string; sql: string },
  onEvent: (event: DbStreamEvent) => void,
): { ok: boolean; error?: string; unsubscribe?: () => void } {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接，请使用桌面端（Electron）运行' }

  const unsubscribe = bridge.onStream(event => {
    if (event.requestId === payload.requestId) onEvent(event)
  })

  void bridge.start(payload).then(result => {
    if (!result || !result.ok) {
      onEvent({
        requestId: payload.requestId,
        type: 'error',
        error: result?.error ?? '执行失败',
        code: result?.code,
        detail: result?.detail,
      })
    }
  })

  return { ok: true, unsubscribe }
}

export async function dbCancelQuery(requestId: string) {
  if (!bridge) return { ok: false, error: '当前环境不支持取消查询' }
  try {
    return await bridge.cancel(requestId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '取消失败' }
  }
}

export async function dbTransaction(id: string, action: TransactionAction): Promise<DbTransactionResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持事务操作' }
  try {
    return await bridge.transaction(id, action)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '事务操作失败' }
  }
}

export async function dbListObjects(
  connectionId: string,
  database: string,
  options?: DbObjectsQuery,
): Promise<DbObjectsResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.objects(connectionId, database, options)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取对象结构失败' }
  }
}

export async function dbRedisKeyMeta(
  connectionId: string,
  database: string,
  key: string,
): Promise<DbRedisKeyMetaResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.redisKeyMeta(connectionId, database, key)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取键详情失败' }
  }
}

export async function dbRedisKeyValue(
  connectionId: string,
  database: string,
  key: string,
): Promise<DbRedisKeyValueResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.redisKeyValue(connectionId, database, key)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取键值失败' }
  }
}

export async function dbRedisKeyAction(
  connectionId: string,
  database: string,
  key: string,
  action: DbRedisKeyAction,
  value?: string | number | Record<string, string | number>,
): Promise<DbRedisKeyActionResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.redisKeyAction(connectionId, database, key, action, value)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '键操作失败' }
  }
}

export async function dbRedisSelect(connectionId: string, database: string): Promise<DbRedisSelectResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.redisSelect(connectionId, database)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '切换 DB 失败' }
  }
}

/** 打开 Pub/Sub 或 MONITOR 只读流（命令由主进程拼装，渲染层无法订阅写命令） */
export async function dbRedisStreamStart(payload: {
  connectionId: string
  streamId: string
  mode: DbRedisStreamMode
  channels?: string[]
}): Promise<DbRedisStreamStartResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持实时流' }
  try {
    // IPC 结构化克隆不接受响应式数组
    return await bridge.redisStreamStart({ ...payload, channels: [...(payload.channels ?? [])] })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '开启实时流失败' }
  }
}

export async function dbRedisStreamStop(streamId: string): Promise<{ ok: boolean }> {
  if (!bridge) return { ok: false }
  try {
    return await bridge.redisStreamStop(streamId)
  } catch {
    return { ok: false }
  }
}

/** 订阅实时流事件，返回取消订阅函数 */
export function onRedisStream(callback: (payload: DbRedisStreamBatch) => void): () => void {
  return bridge?.onRedisStream?.(callback) ?? (() => {})
}

export async function dbTableMeta(connectionId: string, database: string, table: string): Promise<DbTableMetaResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.tableMeta(connectionId, database, table)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取表结构失败' }
  }
}

export async function dbTablePage(payload: DbTablePagePayload): Promise<DbTablePageResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    // IPC 结构化克隆不接受 Vue 响应式代理，先转成纯对象
    const plain: DbTablePagePayload = {
      connectionId: payload.connectionId,
      database: payload.database,
      table: payload.table,
      page: payload.page,
      pageSize: payload.pageSize,
      orderBy: (Array.isArray(payload.orderBy) ? payload.orderBy : payload.orderBy ? [payload.orderBy] : [])
        .map(order => ({ column: order.column, direction: order.direction })),
      filters: (payload.filters ?? []).map(filter => ({
        column: filter.column,
        operator: filter.operator,
        value: filter.value ?? '',
      })),
      skipCount: Boolean(payload.skipCount),
    }
    return await bridge.tablePage(plain)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取表数据失败' }
  }
}

export async function dbTableStructure(connectionId: string, database: string, table: string): Promise<DbTableStructureResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.tableStructure(connectionId, database, table)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取表结构失败' }
  }
}

function plainDesignColumn(column: DbTableDesignColumn): DbTableDesignColumn {
  return {
    originalName: column.originalName ?? null,
    name: column.name,
    dataType: column.dataType,
    length: column.length ?? '',
    values: [...(column.values ?? [])],
    unsigned: Boolean(column.unsigned),
    nullable: Boolean(column.nullable),
    defaultMode: column.defaultMode,
    defaultValue: column.defaultValue ?? '',
    autoIncrement: Boolean(column.autoIncrement),
    onUpdate: Boolean(column.onUpdate),
    comment: column.comment ?? '',
    characterSet: column.characterSet ?? null,
    collation: column.collation ?? null,
    generated: Boolean(column.generated),
    generatedKind: column.generatedKind ?? 'virtual',
    generationExpression: column.generationExpression ?? '',
  }
}

function plainStructure(structure: DbTableStructure): DbTableStructure {
  return {
    ...structure,
    columns: structure.columns.map(column => ({ ...column })),
    indexes: structure.indexes.map(index => ({
      ...index,
      columns: index.columns.map(column => ({ ...column })),
    })),
    checks: (structure.checks ?? []).map(check => ({ ...check })),
    foreignKeys: structure.foreignKeys.map(foreign => ({
      ...foreign,
      columns: [...foreign.columns],
      refColumns: [...foreign.refColumns],
    })),
  }
}

function plainDesignPayload(payload: DbTableDesignPayload): DbTableDesignPayload {
  return toPlain({
    connectionId: payload.connectionId,
    database: payload.database,
    table: payload.table,
    originalTable: payload.originalTable ?? null,
    isNew: Boolean(payload.isNew),
    columns: payload.columns.map(plainDesignColumn),
    primaryKey: [...payload.primaryKey],
    indexes: payload.indexes.map(index => ({
      originalName: index.originalName ?? null,
      name: index.name,
      unique: Boolean(index.unique),
      columns: [...index.columns],
      kind: index.kind ?? 'normal',
      using: index.using ?? '',
      prefixes: index.prefixes ? [...index.prefixes] : [],
    })),
    // 以下字段之前被这里丢掉，导致表字符集、外键在预览/执行时被静默忽略
    checks: (payload.checks ?? []).map(check => ({
      originalName: check.originalName ?? null,
      name: check.name,
      expression: check.expression,
      enforced: check.enforced !== false,
    })),
    foreignKeys: payload.foreignKeys
      ? payload.foreignKeys.map(foreign => ({
        originalName: foreign.originalName ?? null,
        name: foreign.name,
        columns: [...foreign.columns],
        refDatabase: foreign.refDatabase,
        refTable: foreign.refTable,
        refColumns: [...foreign.refColumns],
        onUpdate: foreign.onUpdate,
        onDelete: foreign.onDelete,
      }))
      : null,
    engine: payload.engine ?? '',
    rowFormat: payload.rowFormat ?? '',
    charset: payload.charset ?? null,
    collation: payload.collation ?? null,
    comment: payload.comment ?? '',
    originalColumns: [...(payload.originalColumns ?? [])],
    originalIndexes: [...(payload.originalIndexes ?? [])],
    originalStructure: payload.originalStructure ? plainStructure(payload.originalStructure) : null,
  })
}

export async function dbTableDesignPreview(payload: DbTableDesignPayload): Promise<DbTableDesignResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.tableDesignPreview(plainDesignPayload(payload))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '生成表结构变更失败' }
  }
}

export async function dbTableDesignApply(
  payload: DbTableDesignPayload,
  applyToken?: string,
  requestId?: string,
): Promise<DbTableDesignResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.tableDesignApply({ ...plainDesignPayload(payload), applyToken, requestId })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '执行表结构变更失败' }
  }
}

function plainSqliteDesign(payload: DbSqliteDesignPayload): DbSqliteDesignPayload {
  return toPlain({
    connectionId: payload.connectionId,
    database: payload.database,
    table: payload.table,
    isNew: Boolean(payload.isNew),
    columns: payload.columns.map(column => ({
      originalName: column.originalName ?? null,
      name: column.name,
      type: column.type,
      notNull: Boolean(column.notNull),
      primaryKey: Boolean(column.primaryKey),
      autoIncrement: Boolean(column.autoIncrement),
      unique: Boolean(column.unique),
      defaultValue: column.defaultValue ?? '',
    })),
  })
}

/** SQLite 建表 / 改表结构：由主进程生成并校验 DDL */
export async function dbSqliteDesignPreview(payload: DbSqliteDesignPayload): Promise<DbSqliteDesignResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  if (!bridge.sqliteDesignPreview) return { ok: false, error: '当前版本不支持 SQLite 表设计器' }
  try {
    return await bridge.sqliteDesignPreview(plainSqliteDesign(payload))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '生成表结构变更失败' }
  }
}

export async function dbSqliteDesignApply(payload: DbSqliteDesignPayload): Promise<DbSqliteDesignResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  if (!bridge.sqliteDesignApply) return { ok: false, error: '当前版本不支持 SQLite 表设计器' }
  try {
    return await bridge.sqliteDesignApply(plainSqliteDesign(payload))
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '执行表结构变更失败' }
  }
}

function plainCell(cell: DbTableCommitChange): DbTableCommitChange {
  return cell.kind === 'value'
    ? { kind: 'value', value: cell.value }
    : { kind: cell.kind }
}

function plainOriginal(original: Record<string, DbCell>) {
  const result: Record<string, DbCell> = {}
  for (const [column, value] of Object.entries(original)) result[column] = value
  return result
}

export async function dbTableCommit(payload: DbTableCommitPayload): Promise<DbTableCommitResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    // 草稿来自响应式对象，提交前逐层转成纯对象
    const plain: DbTableCommitPayload = {
      connectionId: payload.connectionId,
      database: payload.database,
      table: payload.table,
      updates: payload.updates.map(item => ({
        original: plainOriginal(item.original),
        changes: Object.fromEntries(
          Object.entries(item.changes).map(([column, cell]) => [column, plainCell(cell)]),
        ),
      })),
      deletes: payload.deletes.map(item => ({ original: plainOriginal(item.original) })),
      inserts: payload.inserts.map(item => ({
        values: Object.fromEntries(
          Object.entries(item.values).map(([column, cell]) => [column, plainCell(cell)]),
        ),
      })),
    }
    return await bridge.tableCommit(plain)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '提交失败' }
  }
}

export async function dbListDatabases(connectionId: string): Promise<DbObjectsResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.databases(connectionId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取数据库列表失败' }
  }
}

export async function dbCharacterSets(connectionId: string): Promise<DbCharacterSetsResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.characterSets(connectionId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取字符集失败' }
  }
}

export async function dbTableConvertCharsetPreview(
  payload: DbTableConvertCharsetPayload,
): Promise<DbTableConvertCharsetResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.tableConvertCharsetPreview(payload.connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '生成字符集转换语句失败' }
  }
}

export async function dbTableConvertCharsetApply(
  payload: DbTableConvertCharsetPayload,
): Promise<DbTableConvertCharsetResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.tableConvertCharsetApply(payload.connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '转换表字符集失败' }
  }
}

export async function loadStoredConnections(): Promise<unknown[] | null> {
  if (!configBridge) return null
  try {
    return await configBridge.load()
  } catch {
    return null
  }
}

export async function saveStoredConnections(list: unknown[]) {
  if (!configBridge) return { ok: false }
  try {
    return await configBridge.save(list)
  } catch {
    return { ok: false }
  }
}

/** 流式导出：逐批写入主进程打开的文件；format 决定扩展名与落盘序列化方式 */
export async function exportStart(
  columns: string[],
  fileName: string,
  title?: string,
  format: ExportFormat = 'csv',
): Promise<ExportStartResult> {
  if (!exportBridge) return { ok: false, error: '当前环境不支持流式导出' }
  try {
    return await exportBridge.start({ columns: columns.map(column => String(column)), fileName, title, format })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '导出失败' }
  }
}

export async function exportChunk(token: string, rows: DbCell[][]) {
  if (!exportBridge) return { ok: false }
  try {
    // 结果行来自响应式数组，逐格取值后再传 IPC
    const plainRows = rows.map(row => row.map(cell => cell))
    return await exportBridge.chunk(token, plainRows)
  } catch {
    return { ok: false }
  }
}

export async function exportCancel(token: string) {
  if (!exportBridge) return { ok: false }
  try {
    return await exportBridge.cancel(token)
  } catch {
    return { ok: false }
  }
}

export async function pickSshKey(): Promise<{ ok: boolean; path?: string; canceled?: boolean }> {
  const bridgePicker = (window as unknown as { desktop?: { pickSshKey?: () => Promise<{ ok: boolean; path?: string; canceled?: boolean }> } }).desktop
  if (!bridgePicker?.pickSshKey) return { ok: false, canceled: true }
  try {
    return await bridgePicker.pickSshKey()
  } catch {
    return { ok: false }
  }
}

interface SqliteFileBridge {
  pickSqliteFile?: () => Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>
  createSqliteFile?: () => Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>
}

/** 通过原生对话框选择已有的 SQLite 数据库文件 */
export async function pickSqliteFile(): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }> {
  const bridgePicker = (window as unknown as { desktop?: SqliteFileBridge }).desktop
  if (!bridgePicker?.pickSqliteFile) return { ok: false, canceled: true, error: '当前环境不支持选择文件' }
  try {
    return await bridgePicker.pickSqliteFile()
  } catch {
    return { ok: false, error: '选择数据库文件失败' }
  }
}

/** 通过原生对话框新建 SQLite 数据库文件 */
export async function createSqliteFile(): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }> {
  const bridgePicker = (window as unknown as { desktop?: SqliteFileBridge }).desktop
  if (!bridgePicker?.createSqliteFile) return { ok: false, canceled: true, error: '当前环境不支持新建文件' }
  try {
    return await bridgePicker.createSqliteFile()
  } catch {
    return { ok: false, error: '新建数据库文件失败' }
  }
}

export async function exportEnd(token: string) {
  if (!exportBridge) return { ok: false }
  try {
    return await exportBridge.end(token)
  } catch {
    return { ok: false }
  }
}

/** 订阅字符集转换进度，返回取消订阅函数 */
export function onConvertProgress(callback: (payload: DbTaskProgress) => void): () => void {
  return bridge?.onConvertProgress?.(callback) ?? (() => {})
}

/** 全表游标导出：主进程流式读取并写文件，渲染层只订阅进度 */
export async function dbTableExport(payload: DbTableExportPayload): Promise<DbTableExportResult> {
  if (!bridge?.tableExport) return { ok: false, error: '当前环境不支持游标导出' }
  try {
    return await bridge.tableExport(payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '导出失败' }
  }
}

/** 订阅游标导出进度，返回取消订阅函数 */
export function onTableExportProgress(callback: (payload: DbTableExportProgress) => void): () => void {
  return bridge?.onExportProgress?.(callback) ?? (() => {})
}

/** 订阅表结构变更进度，返回取消订阅函数 */
export function onDesignProgress(callback: (payload: DbTaskProgress) => void): () => void {
  return bridge?.onDesignProgress?.(callback) ?? (() => {})
}

const EMPTY_DDL: DbDdlResult = { ok: false, error: '当前环境不支持数据库连接' }

export async function dbTableAction(connectionId: string, payload: DbTableActionPayload): Promise<DbDdlResult> {
  if (!bridge) return EMPTY_DDL
  try {
    return await bridge.tableAction(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '执行表操作失败' }
  }
}

export async function dbDropDatabase(connectionId: string, database: string): Promise<DbDdlResult> {
  if (!bridge) return EMPTY_DDL
  try {
    return await bridge.dropDatabase(connectionId, database)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '删除数据库失败' }
  }
}

export async function dbDatabaseCharsetPreview(
  connectionId: string,
  payload: { database: string; charset: string; collation?: string | null },
): Promise<DbDatabaseCharsetResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.databaseCharsetPreview(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '生成字符集语句失败' }
  }
}

export async function dbDatabaseCharsetApply(
  connectionId: string,
  payload: { database: string; charset: string; collation?: string | null },
): Promise<DbDatabaseCharsetResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.databaseCharsetApply(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '修改数据库字符集失败' }
  }
}

export async function dbObjectDefinition(
  connectionId: string,
  payload: { type: DbObjectType; database: string; name: string },
): Promise<DbObjectDefinitionResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持数据库连接' }
  try {
    return await bridge.objectDefinition(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取对象定义失败' }
  }
}

export async function dbCreateView(
  connectionId: string,
  payload: { database: string; name: string; select: string },
): Promise<DbDdlResult> {
  if (!bridge) return EMPTY_DDL
  try {
    return await bridge.createView(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '创建视图失败' }
  }
}

export async function dbObjectApply(
  connectionId: string,
  payload: { type: DbObjectType; database: string; name: string; sql: string },
): Promise<DbDdlResult> {
  if (!bridge) return EMPTY_DDL
  try {
    return await bridge.objectApply(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '保存对象定义失败' }
  }
}

export async function dbObjectCreate(
  connectionId: string,
  payload: { type: DbObjectType; database: string; sql: string },
): Promise<DbDdlResult> {
  if (!bridge) return EMPTY_DDL
  try {
    return await bridge.createObject(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '新建对象失败' }
  }
}

export async function dbObjectDrop(
  connectionId: string,
  payload: { type: DbObjectType; database: string; name: string },
): Promise<DbDdlResult> {
  if (!bridge) return EMPTY_DDL
  try {
    return await bridge.objectDrop(connectionId, payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '删除对象失败' }
  }
}
