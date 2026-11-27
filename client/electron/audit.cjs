/**
 * 运维操作审计：用 SQLite（node:sqlite）把「谁、何时、对哪台机器、做了什么、结果如何」
 * 落盘到 userData/ops-audit.db，供事后复盘与导出。
 *
 * 设计约束：
 * - 记录来自主进程（命令在 ops.write 里按行采集），渲染层只能上报白名单事件；
 * - 详情落库前先脱敏（密码 / token / URL 里的凭据）；
 * - 写入失败绝不打断 SSH 交互，只返回错误；
 * - 默认保留 90 天，打开库时顺带清理过期数据。
 */
const { app, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const DB_FILE = 'ops-audit.db'
const RETENTION_DAYS = 90
const MAX_QUERY_ROWS = 500
const MAX_EXPORT_ROWS = 20000
const MAX_DETAIL_LENGTH = 4000

const CATEGORIES = new Set(['session', 'command', 'sftp', 'hostkey', 'ui'])
const RESULTS = new Set(['ok', 'failed', 'canceled'])

let db = null
let dbFile = ''
/** 复用的插入语句，避免每条命令都重新编译 */
let insertStmt = null

/** 默认库路径；测试可用 openAt 指定临时文件 */
function filePath() {
  return path.join(app.getPath('userData'), DB_FILE)
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  connection_id TEXT NOT NULL DEFAULT '',
  connection_name TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 0,
  username TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'session',
  action TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT 'ok',
  source TEXT NOT NULL DEFAULT 'system'
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_connection ON audit_events (connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_category ON audit_events (category, created_at DESC);
`

/**
 * 脱敏规则：命中即整体替换为 ***。
 * 说明：`ssh -p 22` 这种带空格的端口不会被误伤；`mysql -psecret` 会被脱敏。
 */
const REDACT_RULES = [
  { pattern: /(--?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key)\s*[=: ]\s*)(\S+)/gi, replace: '$1***' },
  { pattern: /(?<![\w-])-p([^\s-]\S*)/g, replace: '-p***' },
  { pattern: /(Authorization:\s*Bearer\s+)(\S+)/gi, replace: '$1***' },
  { pattern: /\b(AKIA[0-9A-Z]{16})\b/g, replace: '***' },
  { pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, replace: '***' },
  { pattern: /\b(sk-[A-Za-z0-9]{16,})\b/g, replace: '***' },
  { pattern: /(\/\/[^:/@\s]+):([^@\s/]+)@/g, replace: '$1:***@' },
]

function redact(text) {
  let output = String(text || '')
  for (const rule of REDACT_RULES) output = output.replace(rule.pattern, rule.replace)
  return output
}

function ensureDb() {
  if (db) return db
  return openAt(filePath())
}

/** 打开指定路径的库（测试用临时文件）；重复调用返回同一连接 */
function openAt(file) {
  if (db) return db
  const target = String(file || filePath())
  fs.mkdirSync(path.dirname(target), { recursive: true })
  // 延迟 require：避免在缺少 node:sqlite 的环境里模块加载即失败
  const { DatabaseSync } = require('node:sqlite')
  const handle = new DatabaseSync(target)
  try {
    handle.exec('PRAGMA journal_mode = WAL')
    handle.exec('PRAGMA synchronous = NORMAL')
    handle.exec(SCHEMA)
  } catch (error) {
    try {
      handle.close()
    } catch {
      /* 忽略 */
    }
    throw error
  }
  db = handle
  dbFile = target
  insertStmt = handle.prepare(
    `INSERT INTO audit_events
      (created_at, connection_id, connection_name, host, port, username, session_id, category, action, detail, result, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  // 顺带清理过期记录，失败不影响使用
  try {
    const cutoff = Date.now() - RETENTION_DAYS * 86400000
    handle.prepare('DELETE FROM audit_events WHERE created_at < ?').run(cutoff)
  } catch {
    /* 忽略 */
  }
  return db
}

function close() {
  if (!db) return { ok: true }
  try {
    db.close()
  } catch (error) {
    return { ok: false, error: error.message }
  } finally {
    db = null
    dbFile = ''
    insertStmt = null
  }
  return { ok: true }
}

function status() {
  return { ok: true, file: dbFile || filePath(), open: Boolean(db) }
}

function record(event = {}) {
  try {
    ensureDb()
    const numericPort = Number(event.port) || 0
    insertStmt.run(
      Date.now(),
      String(event.connectionId || '').slice(0, 128),
      String(event.connectionName || '').slice(0, 128),
      String(event.host || '').slice(0, 255),
      numericPort,
      String(event.username || '').slice(0, 128),
      String(event.sessionId || '').slice(0, 128),
      CATEGORIES.has(event.category) ? event.category : 'session',
      String(event.action || '').slice(0, 64),
      redact(String(event.detail || '')).slice(0, MAX_DETAIL_LENGTH),
      RESULTS.has(event.result) ? event.result : 'ok',
      String(event.source || 'system').slice(0, 16),
    )
    return { ok: true }
  } catch (error) {
    // 审计失败不能影响 SSH 交互
    return { ok: false, error: error.message }
  }
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, ch => '\\' + ch)
}

function buildWhere(filter = {}) {
  const clauses = []
  const params = []
  if (Number(filter.from) > 0) {
    clauses.push('created_at >= ?')
    params.push(Number(filter.from))
  }
  if (Number(filter.to) > 0) {
    clauses.push('created_at <= ?')
    params.push(Number(filter.to))
  }
  if (filter.connectionId) {
    clauses.push('connection_id = ?')
    params.push(String(filter.connectionId))
  }
  if (filter.category && CATEGORIES.has(filter.category)) {
    clauses.push('category = ?')
    params.push(filter.category)
  }
  if (filter.result && RESULTS.has(filter.result)) {
    clauses.push('result = ?')
    params.push(filter.result)
  }
  if (filter.keyword) {
    const like = '%' + escapeLike(filter.keyword) + '%'
    clauses.push(
      "(detail LIKE ? ESCAPE '\\' OR connection_name LIKE ? ESCAPE '\\' OR host LIKE ? ESCAPE '\\')",
    )
    params.push(like, like, like)
  }
  return { where: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '', params }
}

function mapRow(row) {
  return {
    id: Number(row.id),
    createdAt: Number(row.created_at),
    connectionId: row.connection_id || '',
    connectionName: row.connection_name || '',
    host: row.host || '',
    port: Number(row.port) || 0,
    username: row.username || '',
    sessionId: row.session_id || '',
    category: row.category || '',
    action: row.action || '',
    detail: row.detail || '',
    result: row.result || 'ok',
    source: row.source || 'system',
  }
}

function query(filter = {}) {
  try {
    const handle = ensureDb()
    const { where, params } = buildWhere(filter)
    const totalRow = handle.prepare('SELECT COUNT(*) AS n FROM audit_events' + where).get(...params)
    const total = Number(totalRow && totalRow.n) || 0
    const limit = Math.min(MAX_QUERY_ROWS, Math.max(1, Number(filter.limit) || 50))
    const offset = Math.max(0, Number(filter.offset) || 0)
    const rows = handle
      .prepare('SELECT * FROM audit_events' + where + ' ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(...params, limit, offset)
    return { ok: true, total, rows: rows.map(mapRow) }
  } catch (error) {
    return { ok: false, error: error.message, total: 0, rows: [] }
  }
}

function selectRows(filter = {}, maxRows = MAX_EXPORT_ROWS) {
  const handle = ensureDb()
  const { where, params } = buildWhere(filter)
  const rows = handle
    .prepare('SELECT * FROM audit_events' + where + ' ORDER BY id DESC LIMIT ?')
    .all(...params, Math.max(1, Math.min(maxRows, MAX_EXPORT_ROWS)))
  return rows.map(mapRow)
}

const CSV_HEADERS = ['时间', '连接', '主机', '用户', '类别', '动作', '详情', '结果', '来源']
const CATEGORY_LABELS = { session: '会话', command: '命令', sftp: '文件', hostkey: '指纹', ui: '界面' }
const ACTION_LABELS = {
  connect: '建立连接',
  disconnect: '断开连接',
  exec: '执行命令',
  'danger-confirm': '危险命令确认',
  'danger-cancel': '危险命令取消',
  upload: '上传文件',
  download: '下载文件',
  delete: '删除文件',
  mkdir: '新建目录',
  trust: '信任主机指纹',
  forget: '删除主机指纹',
}
const RESULT_LABELS = { ok: '成功', failed: '失败', canceled: '已取消' }
const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/

/** 防公式注入 + 双引号转义，与 CSV 导出口径一致 */
function escapeCsv(value) {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=@\t\r]/.test(text)) text = "'" + text
  else if (/^[+-]/.test(text) && !NUMERIC.test(text)) text = "'" + text
  return '"' + text.replace(/"/g, '""') + '"'
}

function formatTime(timestamp) {
  const date = new Date(Number(timestamp) || 0)
  const pad = (value, size = 2) => String(value).padStart(size, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function toCsv(rows) {
  const lines = [CSV_HEADERS.map(escapeCsv).join(',')]
  for (const row of rows) {
    lines.push([
      formatTime(row.createdAt),
      row.connectionName || row.host,
      `${row.host}:${row.port}`,
      row.username,
      CATEGORY_LABELS[row.category] || row.category,
      ACTION_LABELS[row.action] || row.action,
      row.detail,
      RESULT_LABELS[row.result] || row.result,
      row.source,
    ].map(escapeCsv).join(','))
  }
  return lines.join('\n') + '\n'
}

function stamp() {
  const date = new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

async function exportCsv(win, filter = {}) {
  let rows = []
  try {
    rows = selectRows(filter)
  } catch (error) {
    return { ok: false, error: `读取审计记录失败：${error.message}` }
  }
  if (!rows.length) return { ok: false, error: '没有可导出的记录' }

  const options = {
    title: '导出操作审计',
    defaultPath: path.join(app.getPath('documents'), `ops-audit-${stamp()}.csv`),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  }
  const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }

  try {
    // BOM 让 Excel 正确识别 UTF-8 中文
    fs.writeFileSync(picked.filePath, '\ufeff' + toCsv(rows), 'utf8')
  } catch (error) {
    return { ok: false, error: `写入文件失败：${error.message}` }
  }
  return { ok: true, path: picked.filePath, count: rows.length }
}

function count() {
  try {
    const row = ensureDb().prepare('SELECT COUNT(*) AS n FROM audit_events').get()
    return Number(row && row.n) || 0
  } catch {
    return 0
  }
}

function clear() {
  try {
    const removed = count()
    ensureDb().exec('DELETE FROM audit_events')
    return { ok: true, removed }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** 按天数清理历史记录 */
function prune(days = RETENTION_DAYS) {
  try {
    const cutoff = Date.now() - Math.max(1, Number(days) || RETENTION_DAYS) * 86400000
    const result = ensureDb().prepare('DELETE FROM audit_events WHERE created_at < ?').run(cutoff)
    return { ok: true, removed: Number(result && result.changes) || 0 }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

module.exports = {
  record,
  query,
  count,
  clear,
  prune,
  exportCsv,
  close,
  status,
  filePath,
  REDACT_RULES,
  RETENTION_DAYS,
}

module.exports.__testing = {
  openAt,
  close,
  redact,
  escapeCsv,
  escapeLike,
  toCsv,
  buildWhere,
  mapRow,
  formatTime,
}
