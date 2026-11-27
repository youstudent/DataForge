/**
 * SQLite 数据源驱动：直接使用 Node 内置的 node:sqlite，不引入第三方原生依赖。
 *
 * 设计约束：
 * - 与 MySQL / Redis 驱动保持同一套返回结构与流式事件协议，渲染层无需分支；
 * - 单文件数据库，没有主机/端口/账号概念，连接目标就是本地文件路径；
 * - node:sqlite 是同步 API，逐行迭代时分批让出事件循环，取消与流式推送才能生效；
 * - 只做「能安全做到」的功能：表数据浏览/编辑、对象定义、常见 DDL；
 *   字符集、可视化表设计器、CSV 导入等 MySQL 专属能力返回明确的不支持提示。
 */
const fs = require('node:fs')
const path = require('node:path')
const csv = require('./csv.cjs')
const importSource = require('./import-source.cjs')

/** id -> { db, file, profile, transaction, active, tableMetaCache } */
const entries = new Map()

const MAX_ROWS = 100000
const BATCH_SIZE = 400
const MAX_COMMIT_ROWS = 500
/** 没有统计信息时，仅对表数量较少的库执行 COUNT(*)，避免大库刷新卡顿 */
const MAX_COUNT_TABLES = 20

const SYSTEM_TABLES = /^sqlite_/i

let sqliteModule = null

/** node:sqlite 在老版本 Electron 上可能不存在，延迟加载并给出可读错误 */
function loadSqlite() {
  if (sqliteModule) return sqliteModule
  try {
    sqliteModule = require('node:sqlite')
  } catch {
    sqliteModule = null
  }
  if (!sqliteModule || typeof sqliteModule.DatabaseSync !== 'function') {
    const error = new Error('当前运行环境不支持 SQLite（缺少 node:sqlite），请升级应用到最新版本')
    error.code = 'ESQLITEUNAVAILABLE'
    throw error
  }
  return sqliteModule
}

function rawMessage(error) {
  if (!error) return ''
  return String(error.message || error.errstr || '')
}

/** 把 SQLite 的英文错误翻译成可直接展示的提示 */
function errorMessage(error) {
  const raw = rawMessage(error)
  if ((error && error.code) === 'ESQLITEUNAVAILABLE') return raw
  if (/file is not a database/i.test(raw)) return '目标文件不是有效的 SQLite 数据库'
  // 视图/触发器引用了已删除的表时，任何 ALTER TABLE 都会因 schema 重解析失败
  if (/error in (?:view|trigger) .*no such table/i.test(raw)) {
    return '库中存在引用了已删除表的视图或触发器，请先修复后再修改表结构'
  }
  if (/table .* already exists/i.test(raw)) return '表已存在，请更换表名'
  if (/duplicate column name/i.test(raw)) return '字段名重复'
  if (/cannot add a NOT NULL column with default value NULL/i.test(raw)) return '新增非空字段需要提供默认值'
  if (/cannot drop column/i.test(raw)) return '该字段被索引或约束引用，暂时无法直接删除'
  if (/no such table/i.test(raw)) return '表不存在'
  if (/no such column/i.test(raw)) return '字段不存在'
  if (/no such index/i.test(raw)) return '索引不存在'
  if (/no such function/i.test(raw)) return '函数不存在'
  if (/syntax error/i.test(raw)) return 'SQL 语法错误'
  if (/UNIQUE constraint failed/i.test(raw)) return '违反唯一约束：存在重复值'
  if (/NOT NULL constraint failed/i.test(raw)) return '非空字段不能写入 NULL'
  if (/FOREIGN KEY constraint failed/i.test(raw)) return '外键约束校验失败'
  if (/CHECK constraint failed/i.test(raw)) return 'CHECK 约束校验失败'
  if (/database is locked/i.test(raw)) return '数据库被其他进程锁定，请稍后重试'
  if (/database table is locked/i.test(raw)) return '数据表被其他操作锁定，请稍后重试'
  if (/attempt to write a readonly database/i.test(raw)) return '数据库文件只读，无法写入'
  if (/unable to open database file/i.test(raw)) return '无法打开数据库文件，请检查路径与权限'
  if (/disk\s+I\/O error/i.test(raw)) return '读写数据库文件失败（磁盘 I/O 错误）'
  if (/database or disk is full/i.test(raw)) return '磁盘空间不足，无法写入'
  if (/only a single statement/i.test(raw)) return '一次只能执行一条 SQL 语句'
  if (/not authorized/i.test(raw)) return '当前环境没有访问该文件的权限'
  return raw || '未知错误'
}

function fail(error) {
  return {
    ok: false,
    error: errorMessage(error),
    code: String((error && (error.code || error.errstr)) || ''),
    detail: rawMessage(error),
  }
}

function quoteIdent(value) {
  return '"' + String(value ?? '').replace(/"/g, '""') + '"'
}

/** 表/对象名基础校验：不接受空值与 NUL 字符 */
function requireName(value, label) {
  const text = String(value ?? '').trim()
  if (!text) throw new Error(`缺少${label}`)
  if (text.includes('\u0000')) throw new Error(`${label}包含非法字符`)
  return text
}

function formatCount(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count < 0) return '—'
  if (count >= 1000000) return (count / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
  if (count >= 1000) return (count / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
  return String(count)
}

function normalizeValue(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' || typeof value === 'string') return value
  if (typeof value === 'bigint') {
    const numeric = Number(value)
    return Number.isSafeInteger(numeric) ? numeric : value.toString()
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  if (value instanceof Date) return value.toISOString()
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function stripComments(sql) {
  return String(sql ?? '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
}

function stripLeadingComments(sql) {
  return String(sql ?? '').replace(/^(?:\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/))/, '')
}

/** 去掉语句末尾的分号与空白：node:sqlite 的 prepare 只接受单条语句 */
function normalizeStatement(sql) {
  let text = String(sql ?? '').trim()
  while (text.endsWith(';')) text = text.slice(0, -1).trim()
  return text
}

function isResultSet(sql) {
  const head = stripLeadingComments(stripComments(sql))
  // 带 RETURNING 的 DML 也会返回结果集
  if (/\breturning\b/i.test(head)) return true
  return /^(select|with|values|pragma|explain|table)\b/i.test(head)
}

function updateTransactionFlag(entry, sql) {
  const text = stripComments(sql)
  if (/^(start\s+transaction|begin)\b/i.test(text)) entry.transaction = true
  else if (/^rollback\s+to\b/i.test(text)) return
  else if (/^(commit|rollback|end)\b/i.test(text)) entry.transaction = false
  else if (/^(create|alter|drop|truncate|vacuum|attach|detach|reindex)\b/i.test(text)) entry.transaction = false
}

function emptyObjects() {
  return { tables: [], views: [], procedures: [], functions: [], triggers: [], events: [] }
}

/* ------------------------------- 连接管理 ------------------------------- */

function openFile(file, options = {}) {
  const target = String(file ?? '').trim()
  if (!target) throw new Error('请选择 SQLite 数据库文件')
  const resolved = path.resolve(target)
  if (options.mustExist) {
    let stat = null
    try {
      stat = fs.statSync(resolved)
    } catch {
      throw new Error('数据库文件不存在，请重新选择')
    }
    if (!stat.isFile()) throw new Error('请选择 SQLite 数据库文件，而不是目录')
  }
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(resolved)
  try {
    // 写入被其他进程占用时最多等待 5 秒，避免瞬间报 locked
    db.exec('PRAGMA busy_timeout = 5000')
  } catch {
    /* 只读文件上设置 busy_timeout 可能失败，不影响读取 */
  }
  return { db, file: resolved }
}

function databaseRows(db) {
  const rows = db.prepare('SELECT seq, name, file FROM pragma_database_list ORDER BY seq').all()
  return rows
    .map(row => ({ name: String(row.name ?? ''), file: String(row.file ?? '') }))
    .filter(row => row.name && row.name !== 'temp')
}

function databaseNames(db) {
  return databaseRows(db).map(row => row.name)
}

/** 校验库名必须是已挂载的 schema（main / ATTACH 进来的库），再做标识符转义 */
function schemaRef(db, database) {
  const name = String(database ?? '').trim() || 'main'
  if (name === 'temp' || !databaseNames(db).includes(name)) {
    throw new Error(`数据库 ${name} 未挂载，请先使用 ATTACH 打开`)
  }
  return quoteIdent(name)
}

function tableRef(db, database, table) {
  return `${schemaRef(db, database)}.${quoteIdent(table)}`
}

function requireEntry(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) {
    const error = new Error('连接已断开，请重新连接')
    error.code = 'ENOTCONNECTED'
    throw error
  }
  return entry
}

/**
 * 表行数：优先用 ANALYZE 生成的 sqlite_stat1（O(1)），
 * 没有统计信息时才退化为 COUNT(*)，且只在表较少的库里执行，避免大库刷新时全表扫描。
 */
function tableRowCount(db, schema, table, allowScan) {
  try {
    const stat = db.prepare(`SELECT stat FROM ${schema}.sqlite_stat1 WHERE tbl = ? LIMIT 1`).get(table)
    if (stat && stat.stat) {
      const estimate = Number(String(stat.stat).split(/\s+/)[0])
      if (Number.isFinite(estimate)) return formatCount(estimate)
    }
  } catch {
    /* 未执行 ANALYZE 时没有 sqlite_stat1 */
  }
  if (!allowScan) return undefined
  try {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${schema}.${quoteIdent(table)}`).get()
    return formatCount(row ? row.total : 0)
  } catch {
    return undefined
  }
}

function readObjects(db, database) {
  const objects = emptyObjects()
  const schema = schemaRef(db, database)
  const rows = db.prepare(
    `SELECT name, type FROM ${schema}.sqlite_master
     WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
     ORDER BY name`,
  ).all()

  const tableCount = rows.filter(row => row.type === 'table').length
  const allowScan = tableCount <= MAX_COUNT_TABLES
  for (const row of rows) {
    const name = String(row.name ?? '')
    if (!name) continue
    if (row.type === 'table') {
      const count = tableRowCount(db, schema, name, allowScan)
      objects.tables.push(count === undefined ? { name } : { name, rows: count })
    } else if (row.type === 'view') {
      objects.views.push({ name })
    } else if (row.type === 'trigger') {
      objects.triggers.push({ name })
    }
  }
  return objects
}

async function test(profile) {
  const started = Date.now()
  let handle = null
  try {
    handle = openFile(profile && profile.file, { mustExist: true })
    // schema_version 会真正读取文件头，能识别「文件存在但不是 SQLite 库」
    handle.db.prepare('PRAGMA schema_version').get()
    const version = handle.db.prepare('SELECT sqlite_version() AS version').get()
    const databases = databaseNames(handle.db)
    return {
      ok: true,
      version: `SQLite ${version ? version.version : ''}`.trim(),
      latency: Date.now() - started,
      database: databases.includes('main') ? 'main' : (databases[0] || 'main'),
      databases,
    }
  } catch (error) {
    return fail(error)
  } finally {
    if (handle) {
      try { handle.db.close() } catch { /* ignore */ }
    }
  }
}

async function connect(id, profile) {
  const started = Date.now()
  try {
    await disconnect(id)
    const handle = openFile(profile && profile.file, { mustExist: true })
    let version = ''
    try {
      const row = handle.db.prepare('SELECT sqlite_version() AS version').get()
      version = row ? String(row.version ?? '') : ''
    } catch (error) {
      try { handle.db.close() } catch { /* ignore */ }
      throw error
    }

    const databases = databaseNames(handle.db)
    const preferred = String((profile && profile.database) || '').trim()
    const database = databases.includes(preferred) ? preferred : (databases.includes('main') ? 'main' : (databases[0] || 'main'))
    const entry = {
      db: handle.db,
      file: handle.file,
      profile: { ...profile, database },
      transaction: false,
      active: null,
      tableMetaCache: new Map(),
    }
    entries.set(id, entry)
    const objects = readObjects(entry.db, database)
    return {
      ok: true,
      version: `SQLite ${version}`.trim(),
      database,
      databases,
      objects,
      tables: objects.tables,
      charset: 'UTF-8',
      collation: '',
      latency: Date.now() - started,
      tunnel: false,
    }
  } catch (error) {
    return fail(error)
  }
}

async function disconnect(id) {
  const entry = entries.get(id)
  if (!entry) return { ok: true }
  entries.delete(id)
  try {
    entry.db.close()
  } catch {
    /* 忽略关闭失败 */
  }
  return { ok: true }
}

async function closeAll() {
  const ids = [...entries.keys()]
  await Promise.all(ids.map(id => disconnect(id)))
}

function has(id) {
  return entries.has(id)
}

function connectionTarget(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) return null
  const profile = entry.profile || {}
  return {
    name: String(profile.name || ''),
    host: String(entry.file || profile.file || ''),
    port: 0,
    database: String(profile.database || 'main'),
    tunnel: false,
  }
}

/* ------------------------------- 查询执行 ------------------------------- */

function describeColumns(statement) {
  let columns = []
  try {
    columns = statement.columns() || []
  } catch {
    columns = []
  }
  return columns.map(column => ({
    name: String(column.name ?? ''),
    type: String(column.declaredType || column.type || ''),
  }))
}

/** 新版 Node 支持按数组返回行，可避免同名列被对象键覆盖 */
function useArrayRows(statement) {
  if (typeof statement.setReturnArrays !== 'function') return false
  try {
    statement.setReturnArrays(true)
    return true
  } catch {
    return false
  }
}

const nextTick = () => new Promise(resolve => setImmediate(resolve))

async function startQuery(payload, sender) {
  const { connectionId, requestId, sql } = payload || {}
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.active) return { ok: false, error: '该连接还有未完成的查询，请先取消' }

  const text = normalizeStatement(sql)
  if (!text) return { ok: false, error: '没有可执行的 SQL' }

  const started = Date.now()
  const send = message => {
    try {
      sender.send('db:stream', { requestId, ...message })
    } catch {
      /* 窗口已关闭 */
    }
  }

  const state = { requestId, cancelled: false }
  entry.active = state

  let statement = null
  try {
    statement = entry.db.prepare(text)
  } catch (error) {
    entry.active = null
    send({ type: 'error', ...fail(error) })
    return { ok: true, streaming: false }
  }

  let columns = describeColumns(statement)
  const returnsRows = columns.length > 0 || isResultSet(text)

  if (!returnsRows) {
    try {
      const result = statement.run()
      entry.active = null
      updateTransactionFlag(entry, text)
      send({
        type: 'done',
        elapsed: Date.now() - started,
        total: 0,
        affectedRows: Number(result && result.changes) || 0,
      })
      return { ok: true, streaming: false }
    } catch (error) {
      entry.active = null
      send({ type: 'error', ...fail(error) })
      return { ok: true, streaming: false }
    }
  }

  send({ type: 'columns', columns })

  let total = 0
  let truncated = false
  const buffered = []
  const asArray = useArrayRows(statement)

  const flush = () => {
    if (!buffered.length) return
    send({ type: 'rows', rows: buffered.slice() })
    buffered.length = 0
  }

  try {
    const rows = typeof statement.iterate === 'function' ? statement.iterate() : statement.all()
    for (const row of rows) {
      if (state.cancelled) break
      if (total >= MAX_ROWS) {
        truncated = true
        break
      }
      if (!asArray && !columns.length && row && typeof row === 'object') {
        // 少数版本拿不到列元数据时，用首行的键名兜底，避免返回空行
        columns = Object.keys(row).map(name => ({ name, type: '' }))
        send({ type: 'columns', columns })
      }
      buffered.push(asArray
        ? row.map(normalizeValue)
        : columns.map(column => normalizeValue(row[column.name])))
      total += 1
      if (buffered.length >= BATCH_SIZE) {
        flush()
        // 同步迭代会独占主进程：每批让出一次事件循环，取消/流式推送才能生效
        await nextTick()
      }
    }

    flush()
    entry.active = null
    if (!state.cancelled) updateTransactionFlag(entry, text)
    send({
      type: 'done',
      elapsed: Date.now() - started,
      total,
      truncated,
      cancelled: state.cancelled,
    })
    return { ok: true, streaming: true }
  } catch (error) {
    flush()
    entry.active = null
    send({ type: 'error', ...fail(error) })
    return { ok: true, streaming: false }
  }
}

async function cancelQuery(requestId) {
  for (const entry of entries.values()) {
    if (!entry.active || entry.active.requestId !== requestId) continue
    entry.active.cancelled = true
    return { ok: true }
  }
  return { ok: false, error: '查询已结束' }
}

async function transaction(connectionId, action) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  if (entry.active) return { ok: false, error: '有查询正在执行，请先取消' }
  const sql = action === 'begin' ? 'BEGIN IMMEDIATE' : action === 'commit' ? 'COMMIT' : action === 'rollback' ? 'ROLLBACK' : ''
  if (!sql) return { ok: false, error: '未知的事务操作' }
  try {
    entry.db.exec(sql)
    entry.transaction = action === 'begin'
    return { ok: true, transaction: entry.transaction }
  } catch (error) {
    return fail(error)
  }
}

/** AI 只读工具：单条语句、限制行数，不接受写语句 */
async function runReadonlySelect(connectionId, sql, options = {}) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  const text = normalizeStatement(sql)
  if (!text) return { ok: false, error: '没有可执行的 SQL' }
  if (!isResultSet(text)) return { ok: false, error: '只允许执行 SELECT / PRAGMA 等只读查询' }
  const limit = Math.min(Math.max(Number(options.maxRows) || 200, 1), 500)
  const started = Date.now()
  try {
    const statement = entry.db.prepare(text)
    let columns = describeColumns(statement)
    const asArray = useArrayRows(statement)
    const rows = []
    let truncated = false
    const iterator = typeof statement.iterate === 'function' ? statement.iterate() : statement.all()
    for (const row of iterator) {
      if (rows.length >= limit) {
        truncated = true
        break
      }
      if (!asArray && !columns.length && row && typeof row === 'object') {
        columns = Object.keys(row).map(name => ({ name, type: '' }))
      }
      rows.push(asArray ? row.map(normalizeValue) : columns.map(column => normalizeValue(row[column.name])))
    }
    return {
      ok: true,
      columns,
      rows,
      total: rows.length,
      truncated,
      elapsed: Date.now() - started,
    }
  } catch (error) {
    return fail(error)
  }
}

/** AI 写操作确认后执行单条语句 */
async function runWrite(connectionId, sql) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  const text = normalizeStatement(sql)
  if (!text) return { ok: false, error: '没有可执行的 SQL' }
  const started = Date.now()
  try {
    const statement = entry.db.prepare(text)
    const result = statement.run()
    updateTransactionFlag(entry, text)
    entry.tableMetaCache.clear()
    return {
      ok: true,
      affectedRows: Number(result && result.changes) || 0,
      insertId: Number(result && result.lastInsertRowid) || 0,
      info: '',
      elapsed: Date.now() - started,
    }
  } catch (error) {
    return fail(error)
  }
}

/* ------------------------------- 对象读取 ------------------------------- */

async function listObjects(connectionId, database) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  const target = String(database ?? '').trim()
  if (!target) return { ok: false, error: '请先指定数据库' }
  try {
    return { ok: true, database: target, objects: readObjects(entry.db, target) }
  } catch (error) {
    return fail(error)
  }
}

async function listDatabases(connectionId) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    return { ok: true, databases: databaseNames(entry.db) }
  } catch (error) {
    return fail(error)
  }
}

/* ------------------------------- 表元数据 ------------------------------- */

function tableTypeOf(db, schema, table) {
  const row = db.prepare(
    `SELECT type, sql FROM ${schema}.sqlite_master WHERE name = ? AND type IN ('table', 'view')`,
  ).get(table)
  return row || null
}

function tableColumns(db, database, table) {
  return db.prepare(
    `SELECT cid, name, type, "notnull" AS not_null, dflt_value, pk, hidden
     FROM pragma_table_xinfo(?, ?)
     ORDER BY cid`,
  ).all(table, database)
}

function columnDataType(declared) {
  const text = String(declared ?? '').trim()
  if (!text) return ''
  const match = /^([A-Za-z ]+)/.exec(text)
  return (match ? match[1] : text).trim().toLowerCase()
}

function singleIntegerPk(columns) {
  const pkColumns = columns.filter(column => Number(column.pk) > 0)
  return pkColumns.length === 1 && /^integer$/i.test(String(pkColumns[0].type ?? '').trim())
}

function fetchTableMeta(entry, database, table) {
  const db = entry.db
  const schema = schemaRef(db, database)
  const info = tableTypeOf(db, schema, table)
  if (!info) {
    const error = new Error('表不存在')
    error.code = 'ENOTABLE'
    throw error
  }

  const columnRows = tableColumns(db, database, table)
  if (!columnRows.length) throw new Error('无法读取列信息，请确认该表有效')

  const columns = columnRows.map(row => ({
    name: String(row.name ?? ''),
    dataType: columnDataType(row.type),
    columnType: String(row.type ?? ''),
    nullable: Number(row.not_null) === 0,
    defaultValue: normalizeValue(row.dflt_value),
    columnKey: Number(row.pk) > 0 ? 'PRI' : '',
    extra: Number(row.hidden) >= 2 ? 'generated' : '',
    comment: '',
  }))
  const nullableByName = new Map(columns.map(column => [column.name, column.nullable]))

  const indexRows = db.prepare(
    'SELECT name, "unique" AS uniq, origin, partial FROM pragma_index_list(?, ?)',
  ).all(table, database)

  const primaryKey = columnRows
    .filter(row => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map(row => String(row.name))

  const uniqueKeys = []
  for (const index of indexRows) {
    if (Number(index.uniq) !== 1) continue
    if (String(index.origin) === 'pk') continue
    const indexColumns = db.prepare(
      'SELECT seqno, cid, name FROM pragma_index_info(?, ?) ORDER BY seqno',
    ).all(String(index.name), database)
      .map(row => String(row.name ?? ''))
      .filter(Boolean)
    if (!indexColumns.length) continue
    uniqueKeys.push({
      name: String(index.name),
      columns: indexColumns,
      nullable: indexColumns.some(column => nullableByName.get(column) !== false),
    })
  }

  const reliableUnique = uniqueKeys.find(key => !key.nullable)
  let identifier = null
  if (primaryKey.length) identifier = { kind: 'primary', name: 'PRIMARY', columns: primaryKey }
  else if (reliableUnique) identifier = { kind: 'unique', name: reliableUnique.name, columns: reliableUnique.columns }

  const type = String(info.type) === 'view' ? 'view' : 'table'
  const tableSql = String(info.sql || '')
  // 普通 rowid 表即使没有主键也能用 rowid 精确定位行；列名占用 rowid 时不能用
  const shadowedRowid = columns.some(column => ['rowid', '_rowid_', 'oid'].includes(column.name.toLowerCase()))
  const canUseRowid = type === 'table'
    && !/WITHOUT\s+ROWID/i.test(tableSql)
    && !shadowedRowid

  if (!identifier && canUseRowid) {
    columns.push({
      name: 'rowid',
      dataType: 'integer',
      columnType: 'INTEGER',
      nullable: false,
      defaultValue: null,
      columnKey: '',
      extra: 'rowid',
      comment: '',
    })
    identifier = { kind: 'rowid', name: 'rowid', columns: ['rowid'] }
  }

  let editable = false
  let readOnlyReason = ''
  if (type === 'view') readOnlyReason = '视图只读'
  else if (!identifier) readOnlyReason = '没有主键或全非空唯一键，无法安全定位行'
  else editable = true

  let estimatedRows = 0
  try {
    const row = db.prepare(`SELECT COUNT(*) AS total FROM ${schema}.${quoteIdent(table)}`).get()
    estimatedRows = Number(row && row.total) || 0
  } catch {
    estimatedRows = 0
  }

  return {
    database,
    table,
    type,
    engine: 'sqlite',
    transactional: true,
    estimatedRows,
    columns,
    primaryKey,
    uniqueKeys,
    identifier,
    editable,
    readOnlyReason,
  }
}

/** 元数据缓存 5 秒，翻页时避免重复读 PRAGMA（与 MySQL 驱动一致） */
function cachedTableMeta(entry, database, table) {
  const key = database + '.' + table
  const hit = entry.tableMetaCache.get(key)
  if (hit && Date.now() - hit.at < 5000) return hit.value
  const value = fetchTableMeta(entry, database, table)
  entry.tableMetaCache.set(key, { at: Date.now(), value })
  if (entry.tableMetaCache.size > 60) {
    const oldest = entry.tableMetaCache.keys().next().value
    if (oldest) entry.tableMetaCache.delete(oldest)
  }
  return value
}

async function tableMeta(connectionId, database, table) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }
  try {
    entry.tableMetaCache.delete(database + '.' + table)
    return { ok: true, meta: cachedTableMeta(entry, database, table) }
  } catch (error) {
    return fail(error)
  }
}

const MAX_ORDER_COLUMNS = 8

function buildFilters(filters, allowedColumns) {
  const clauses = []
  const params = []
  const applied = []
  const list = Array.isArray(filters) ? filters.slice(0, 10) : []
  const operators = { equals: '=', notEquals: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }

  for (const filter of list) {
    if (!filter || !allowedColumns.has(filter.column)) continue
    const column = quoteIdent(filter.column)
    if (filter.operator === 'isNull') {
      clauses.push(`${column} IS NULL`)
      applied.push({ column: filter.column, operator: 'isNull', value: '' })
      continue
    }
    if (filter.operator === 'isNotNull') {
      clauses.push(`${column} IS NOT NULL`)
      applied.push({ column: filter.column, operator: 'isNotNull', value: '' })
      continue
    }
    if (filter.operator === 'contains') {
      clauses.push(`${column} LIKE ?`)
      params.push(`%${filter.value ?? ''}%`)
      applied.push({ column: filter.column, operator: 'contains', value: filter.value ?? '' })
      continue
    }
    const symbol = operators[filter.operator]
    if (!symbol) continue
    clauses.push(`${column} ${symbol} ?`)
    params.push(filter.value ?? '')
    applied.push({ column: filter.column, operator: filter.operator, value: filter.value ?? '' })
  }

  return {
    sql: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '',
    params,
    filters: applied,
  }
}

function buildOrderBy(orderBy, meta) {
  const allowed = new Set(meta.columns.map(column => column.name))
  const requested = Array.isArray(orderBy) ? orderBy.slice(0, MAX_ORDER_COLUMNS) : orderBy ? [orderBy] : []
  const userParts = []
  const applied = []
  const used = new Set()

  for (const item of requested) {
    if (!item || typeof item.column !== 'string' || !allowed.has(item.column) || used.has(item.column)) continue
    const direction = String(item.direction).toLowerCase() === 'desc' ? 'DESC' : 'ASC'
    used.add(item.column)
    userParts.push(`${quoteIdent(item.column)} ${direction}`)
    applied.push({ column: item.column, direction: direction.toLowerCase() })
  }

  const tieBreakers = meta.identifier?.columns?.length ? meta.identifier.columns : meta.primaryKey
  const parts = [...userParts]
  for (const column of tieBreakers) {
    if (used.has(column)) continue
    parts.push(`${quoteIdent(column)} ASC`)
    used.add(column)
  }
  if (!parts.length && meta.columns[0]) parts.push(`${quoteIdent(meta.columns[0].name)} ASC`)

  return {
    sql: parts.length ? ' ORDER BY ' + parts.join(', ') : '',
    orderBy: applied,
  }
}

async function tablePage(payload) {
  const options = payload || {}
  const { connectionId, database, table } = options
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }

  const started = Date.now()
  try {
    const meta = cachedTableMeta(entry, database, table)
    const allowed = new Set(meta.columns.map(column => column.name))
    const pageSize = Math.min(Math.max(Number(options.pageSize) || 100, 1), 1000)
    const page = Math.max(Number(options.page) || 1, 1)
    const offset = (page - 1) * pageSize

    const where = buildFilters(options.filters, allowed)
    const order = buildOrderBy(options.orderBy, meta)
    const from = tableRef(entry.db, database, table)
    const params = [...where.params, pageSize, offset]
    // 无主键表用 rowid 作为行标识，需要显式查出这一列
    const projection = meta.identifier && meta.identifier.kind === 'rowid' ? 'rowid AS "rowid", *' : '*'

    const statement = entry.db.prepare(
      `SELECT ${projection} FROM ${from}${where.sql}${order.sql} LIMIT ? OFFSET ?`,
    )
    const asArray = useArrayRows(statement)
    const declared = statement.columns() || []
    const names = declared.map(column => String(column.name ?? ''))
    const columnDefs = names.length
      ? declared.map(column => {
        const match = meta.columns.find(item => item.name === String(column.name ?? ''))
        return {
          name: String(column.name ?? ''),
          type: String(match ? match.columnType : (column.declaredType || '')),
        }
      })
      : meta.columns.map(column => ({ name: column.name, type: column.columnType }))

    const raw = statement.all(...params)
    const rows = raw.map(row => (asArray
      ? row.map(normalizeValue)
      : (names.length ? names : meta.columns.map(column => column.name))
        .map(name => normalizeValue(row[name]))))

    let total
    if (!options.skipCount) {
      const countStatement = entry.db.prepare(`SELECT COUNT(*) AS total FROM ${from}${where.sql}`)
      const countRow = countStatement.get(...where.params)
      total = Number(countRow && countRow.total) || 0
    }

    return {
      ok: true,
      columns: columnDefs,
      rows,
      page,
      pageSize,
      total,
      elapsed: `${Date.now() - started} ms`,
      orderBy: order.orderBy,
      filters: where.filters,
    }
  } catch (error) {
    return fail(error)
  }
}

async function tableStructure(connectionId, database, table) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }
  try {
    const db = entry.db
    const schema = schemaRef(db, database)
    const info = tableTypeOf(db, schema, table)
    if (!info) throw new Error(`表 ${database}.${table} 不存在`)

    const columnRows = tableColumns(db, database, table)
    if (!columnRows.length) throw new Error('无法读取列信息，请确认该表有效')
    // 只有真正带 AUTOINCREMENT 关键字的表才会在 sqlite_sequence 里登记，
    // 仅靠 INTEGER PRIMARY KEY 无法区分，设计器回填时需要这个精确信号
    let hasSequence = false
    if (singleIntegerPk(columnRows)) {
      try {
        hasSequence = Boolean(db.prepare(`SELECT 1 FROM ${schema}.sqlite_sequence WHERE name = ?`).get(table))
      } catch {
        hasSequence = false
      }
    }

    const columns = columnRows.map(row => {
      const generated = Number(row.hidden) >= 2
      return {
        name: String(row.name ?? ''),
        dataType: columnDataType(row.type),
        columnType: String(row.type ?? ''),
        nullable: Number(row.not_null) === 0,
        defaultValue: normalizeValue(row.dflt_value),
        extra: generated ? 'generated' : (Number(row.pk) > 0 && hasSequence ? 'auto_increment' : ''),
        comment: '',
        position: Number(row.cid) + 1,
        characterSet: null,
        collation: null,
        generationExpression: '',
        generated,
        autoIncrement: Number(row.pk) > 0 && hasSequence,
        onUpdate: false,
      }
    })

    const indexRows = db.prepare(
      'SELECT name, "unique" AS uniq, origin, partial FROM pragma_index_list(?, ?)',
    ).all(table, database)
    // sql 为 NULL 说明是约束自动创建的索引，重建表时只能靠列级约束恢复
    const indexSqlRows = db.prepare(
      `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'index' AND tbl_name = ?`,
    ).all(table)
    const indexSqlMap = new Map(indexSqlRows.map(row => [String(row.name), row.sql === null ? null : String(row.sql)]))
    const indexes = indexRows.map(index => {
      const indexColumns = db.prepare(
        'SELECT seqno, cid, name FROM pragma_index_info(?, ?) ORDER BY seqno',
      ).all(String(index.name), database)
      return {
        name: String(index.name),
        primary: String(index.origin) === 'pk',
        unique: Number(index.uniq) === 1,
        type: 'BTREE',
        sql: indexSqlMap.get(String(index.name)) ?? null,
        columns: indexColumns
          .filter(row => row.name !== null && row.name !== undefined)
          .map(row => ({ name: String(row.name), subPart: null })),
      }
    })

    // INTEGER PRIMARY KEY 是 rowid 别名，SQLite 不会为它建立索引，
    // 这里补一条虚拟主键索引，结构页才能标出主键列
    const pkColumns = columnRows
      .filter(row => Number(row.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map(row => String(row.name))
    if (pkColumns.length && !indexes.some(index => index.primary)) {
      indexes.unshift({
        name: 'PRIMARY',
        primary: true,
        unique: true,
        type: 'BTREE',
        sql: null,
        columns: pkColumns.map(name => ({ name, subPart: null })),
      })
    }

    const foreignRows = db.prepare(
      `SELECT id, seq, "table" AS refTable, "from" AS fromColumn, "to" AS toColumn,
              on_update AS onUpdate, on_delete AS onDelete
       FROM pragma_foreign_key_list(?, ?)
       ORDER BY id, seq`,
    ).all(table, database)
    const foreignMap = new Map()
    for (const row of foreignRows) {
      const id = Number(row.id)
      if (!foreignMap.has(id)) {
        foreignMap.set(id, {
          name: `fk_${table}_${id}`,
          columns: [],
          refDatabase: database,
          refTable: String(row.refTable ?? ''),
          refColumns: [],
          onUpdate: String(row.onUpdate ?? ''),
          onDelete: String(row.onDelete ?? ''),
        })
      }
      const foreign = foreignMap.get(id)
      foreign.columns.push(String(row.fromColumn ?? ''))
      foreign.refColumns.push(row.toColumn === null || row.toColumn === undefined ? '' : String(row.toColumn))
    }

    return {
      ok: true,
      structure: {
        database,
        table,
        isView: String(info.type) === 'view',
        engine: 'sqlite',
        rowFormat: '',
        charset: 'UTF-8',
        collation: '',
        comment: '',
        autoIncrement: null,
        columns,
        indexes,
        checks: [],
        foreignKeys: [...foreignMap.values()],
      },
    }
  } catch (error) {
    return fail(error)
  }
}

/* ------------------------------- 表数据写入 ------------------------------- */

class TableCommitConflict extends Error {
  constructor(conflicts) {
    super('记录已被其他会话修改')
    this.code = 'CONFLICT'
    this.conflicts = conflicts
  }
}

function sameCellValue(a, b) {
  if (a === null || b === null) return a === b
  if (typeof a === 'object' || typeof b === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b)
    } catch {
      return false
    }
  }
  return String(a) === String(b)
}

function validCellValue(cell) {
  if (!cell || typeof cell !== 'object') return false
  if (cell.kind === 'null' || cell.kind === 'default') return true
  if (cell.kind !== 'value') return false
  return typeof cell.value === 'string' || typeof cell.value === 'number'
}

function sameValues(a, b) {
  if (a === null || b === null) return a === b
  return String(a) === String(b)
}

async function tableCommit(payload) {
  const options = payload || {}
  const { connectionId, database, table } = options
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }
  if (entry.transaction) return { ok: false, error: '当前连接有未提交事务，请先提交或回滚后再提交表格修改' }

  const updates = Array.isArray(options.updates) ? options.updates : []
  const deletes = Array.isArray(options.deletes) ? options.deletes : []
  const inserts = Array.isArray(options.inserts) ? options.inserts : []
  const totalCount = updates.length + deletes.length + inserts.length
  if (!totalCount) return { ok: false, error: '没有需要提交的修改' }
  if (totalCount > MAX_COMMIT_ROWS) return { ok: false, error: `单次最多提交 ${MAX_COMMIT_ROWS} 行，请分批提交` }

  const started = Date.now()
  const db = entry.db
  let commitStarted = false

  try {
    const meta = cachedTableMeta(entry, database, table)
    if (!meta.editable) return { ok: false, error: meta.readOnlyReason || '该表为只读' }
    if (!meta.identifier || !meta.identifier.columns.length) {
      return { ok: false, error: '没有可靠的行标识，无法提交' }
    }

    const columnMap = new Map(meta.columns.map(column => [column.name, column]))
    const allowed = new Set(columnMap.keys())
    const from = tableRef(db, database, table)
    const identifier = meta.identifier.columns
    const whereSql = identifier.map(column => `${quoteIdent(column)} = ?`).join(' AND ')
    const results = { updated: 0, deleted: 0, inserted: 0 }

    const identifierValues = original => identifier.map(column => {
      if (!Object.prototype.hasOwnProperty.call(original || {}, column)) {
        throw new Error(`缺少行标识列 ${column}`)
      }
      return original[column] ?? null
    })

    const conflictsOf = (row, original) => {
      const conflicts = []
      for (const [column, value] of Object.entries(original || {})) {
        if (!allowed.has(column)) continue
        if (!sameCellValue(normalizeValue(row[column]), value)) conflicts.push(column)
      }
      return conflicts
    }

    // rowid 不是 * 展开出来的列，冲突核对时必须显式取出
    const lockProjection = meta.identifier.kind === 'rowid' ? 'rowid AS "rowid", *' : '*'
    const lockRow = (values, rowKey) => {
      const rows = db.prepare(`SELECT ${lockProjection} FROM ${from} WHERE ${whereSql}`).all(...values)
      if (rows.length !== 1) throw new TableCommitConflict([{ rowKey, columns: [] }])
      return rows[0]
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of deletes) {
        const original = item && item.original
        if (!original) throw new Error('删除行缺少原始数据')
        const values = identifierValues(original)
        const rowKey = JSON.stringify(values)
        const row = lockRow(values, rowKey)
        const conflicts = conflictsOf(row, original)
        if (conflicts.length) throw new TableCommitConflict([{ rowKey, columns: conflicts }])
        const result = db.prepare(`DELETE FROM ${from} WHERE ${whereSql}`).run(...values)
        if (Number(result.changes) !== 1) throw new TableCommitConflict([{ rowKey, columns: [] }])
        results.deleted += 1
      }

      for (const item of updates) {
        const original = item && item.original
        const changes = item && item.changes
        if (!original || !changes) throw new Error('更新行缺少原始数据')
        const values = identifierValues(original)
        const rowKey = JSON.stringify(values)
        const row = lockRow(values, rowKey)
        const conflicts = conflictsOf(row, original)
        if (conflicts.length) throw new TableCommitConflict([{ rowKey, columns: conflicts }])

        const setParts = []
        const setValues = []
        for (const [column, cell] of Object.entries(changes)) {
          const metaColumn = columnMap.get(column)
          if (!metaColumn) throw new Error(`未知字段 ${column}`)
          if (identifier.includes(column)) throw new Error(`字段 ${column} 是行标识，不能修改`)
          if (metaColumn.extra === 'generated') throw new Error(`字段 ${column} 为生成列，不能修改`)
          if (meta.identifier.kind === 'rowid' && identifier.includes(column)) {
            throw new Error('rowid 是隐式行标识，不能修改')
          }
          if (!validCellValue(cell)) throw new Error(`字段 ${column} 的值无效`)

          if (cell.kind === 'null') {
            setParts.push(`${quoteIdent(column)} = NULL`)
          } else if (cell.kind === 'default') {
            // SQLite 的 UPDATE 不支持 DEFAULT 关键字，改写成列的真实默认值
            const expression = metaColumn.defaultValue === null || metaColumn.defaultValue === undefined
              ? 'NULL'
              : String(metaColumn.defaultValue)
            setParts.push(`${quoteIdent(column)} = ${expression}`)
          } else {
            setParts.push(`${quoteIdent(column)} = ?`)
            setValues.push(cell.value)
          }
        }
        if (!setParts.length) continue
        db.prepare(`UPDATE ${from} SET ${setParts.join(', ')} WHERE ${whereSql}`).run(...setValues, ...values)
        results.updated += 1
      }

      for (const item of inserts) {
        const values = item && item.values
        if (!values || typeof values !== 'object') throw new Error('新增行缺少字段值')
        const columns = []
        const placeholders = []
        const params = []
        for (const [column, cell] of Object.entries(values)) {
          const metaColumn = columnMap.get(column)
          if (!metaColumn) throw new Error(`未知字段 ${column}`)
          if (metaColumn.extra === 'generated') throw new Error(`字段 ${column} 为生成列，不能写入`)
          if (!validCellValue(cell)) throw new Error(`字段 ${column} 的值无效`)
          if (cell.kind === 'default') continue
          columns.push(quoteIdent(column))
          if (cell.kind === 'null') placeholders.push('NULL')
          else {
            placeholders.push('?')
            params.push(cell.value)
          }
        }
        const sql = columns.length
          ? `INSERT INTO ${from} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`
          : `INSERT INTO ${from} DEFAULT VALUES`
        db.prepare(sql).run(...params)
        results.inserted += 1
      }

      commitStarted = true
      db.exec('COMMIT')
      entry.tableMetaCache.delete(database + '.' + table)
      return { ok: true, ...results, elapsed: `${Date.now() - started} ms` }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      if (error instanceof TableCommitConflict || error.code === 'CONFLICT') {
        return {
          ok: false,
          code: 'CONFLICT',
          error: '记录已被其他会话修改或删除，请刷新后重试',
          conflicts: error.conflicts || [],
          elapsed: `${Date.now() - started} ms`,
        }
      }
      if (commitStarted) {
        return {
          ok: false,
          code: 'COMMIT_UNKNOWN',
          error: '提交过程中连接中断，结果未知，请刷新核对数据',
          elapsed: `${Date.now() - started} ms`,
        }
      }
      return { ...fail(error), elapsed: `${Date.now() - started} ms` }
    }
  } catch (error) {
    return { ...fail(error), elapsed: `${Date.now() - started} ms` }
  }
}

/* ------------------------------- DDL / 对象管理 ------------------------------- */

const OBJECT_KEYWORDS = {
  table: 'TABLE',
  view: 'VIEW',
  trigger: 'TRIGGER',
  index: 'INDEX',
}

const UNSUPPORTED_OBJECTS = {
  procedure: 'SQLite 不支持存储过程',
  function: 'SQLite 不支持自定义函数',
  event: 'SQLite 不支持事件调度器',
}

function objectTypeOf(type) {
  const key = String(type ?? '').trim().toLowerCase()
  if (OBJECT_KEYWORDS[key]) return key
  if (UNSUPPORTED_OBJECTS[key]) throw new Error(UNSUPPORTED_OBJECTS[key])
  throw new Error('未知的对象类型')
}

async function objectDefinition(connectionId, payload) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    const options = payload || {}
    const type = objectTypeOf(options.type)
    const database = String(options.database || 'main').trim() || 'main'
    const name = requireName(options.name, '对象名')
    const schema = schemaRef(entry.db, database)
    const row = entry.db.prepare(
      `SELECT sql, type FROM ${schema}.sqlite_master WHERE name = ? AND type = ?`,
    ).get(name, type)
    if (!row) return { ok: false, error: '对象不存在' }
    return {
      ok: true,
      type,
      database,
      name,
      sql: String(row.sql ?? '') + ';',
      context: {},
    }
  } catch (error) {
    return fail(error)
  }
}

async function createView(connectionId, payload) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    const options = payload || {}
    const database = String(options.database || 'main').trim() || 'main'
    const name = requireName(options.name, '视图名')
    const select = String(options.select || '').trim()
    if (!select) throw new Error('视图定义不能为空')
    const sql = `CREATE VIEW ${tableRef(entry.db, database, name)} AS ${select}`
    entry.db.exec(sql)
    entry.tableMetaCache.clear()
    return { ok: true, sql, table: name }
  } catch (error) {
    return fail(error)
  }
}

async function objectApply(connectionId, payload) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    const options = payload || {}
    if (entry.transaction) throw new Error('当前连接有未提交事务，请先提交或回滚')
    const type = objectTypeOf(options.type)
    const database = String(options.database || 'main').trim() || 'main'
    const name = requireName(options.name, '对象名')
    const sql = String(options.sql || '').trim()
    if (!sql) throw new Error('对象定义不能为空')
    const ref = tableRef(entry.db, database, name)
    const keyword = OBJECT_KEYWORDS[type]

    entry.db.exec('BEGIN IMMEDIATE')
    try {
      entry.db.exec(`DROP ${keyword} IF EXISTS ${ref}`)
      entry.db.exec(sql)
      entry.db.exec('COMMIT')
    } catch (error) {
      try { entry.db.exec('ROLLBACK') } catch { /* ignore */ }
      return fail(error)
    }
    entry.tableMetaCache.clear()
    return { ok: true, sql: `${sql.replace(/;\s*$/, '')};`, table: name }
  } catch (error) {
    return fail(error)
  }
}

async function dropObject(connectionId, payload) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    const options = payload || {}
    const type = objectTypeOf(options.type)
    const database = String(options.database || 'main').trim() || 'main'
    const name = requireName(options.name, '对象名')
    const sql = `DROP ${OBJECT_KEYWORDS[type]} IF EXISTS ${tableRef(entry.db, database, name)}`
    entry.db.exec(sql)
    entry.tableMetaCache.clear()
    return { ok: true, sql }
  } catch (error) {
    return fail(error)
  }
}

async function tableAction(connectionId, payload) {
  let entry = null
  try {
    entry = requireEntry(connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    const options = payload || {}
    const action = String(options.action || '')
    const database = String(options.database || 'main').trim() || 'main'
    const table = requireName(options.table, '表名')
    const ref = tableRef(entry.db, database, table)

    if (action === 'drop') {
      const sql = `DROP TABLE IF EXISTS ${ref}`
      entry.db.exec(sql)
      entry.tableMetaCache.clear()
      return { ok: true, sql }
    }

    if (action === 'truncate') {
      entry.db.exec(`DELETE FROM ${ref}`)
      // AUTOINCREMENT 会记录自增水位，清空表时一并复位
      try {
        entry.db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(table)
      } catch {
        /* 没有 sqlite_sequence 说明该表未使用 AUTOINCREMENT */
      }
      return { ok: true, sql: `DELETE FROM ${ref}` }
    }

    const newName = requireName(options.newName, '新表名')
    if (action === 'rename') {
      const sql = `ALTER TABLE ${ref} RENAME TO ${quoteIdent(newName)}`
      entry.db.exec(sql)
      entry.tableMetaCache.clear()
      return { ok: true, sql, table: newName }
    }

    if (action === 'duplicate') {
      const target = tableRef(entry.db, database, newName)
      const withData = options.withData !== false
      const sql = `CREATE TABLE ${target} AS SELECT * FROM ${ref}${withData ? '' : ' WHERE 0'}`
      entry.db.exec(sql)
      entry.tableMetaCache.clear()
      return { ok: true, sql, table: newName }
    }

    return { ok: false, error: '不支持的表操作' }
  } catch (error) {
    return fail(error)
  }
}

/* ------------------------------- 表结构设计 ------------------------------- */

/** 允许的类型写法：INTEGER / TEXT / VARCHAR(255) / DECIMAL(10,2) / DOUBLE PRECISION */
const SQLITE_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_ ]*(?:\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\))?$/

function normalizeDesignType(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase()
}

/** 默认值只接受安全字面量，避免把任意 SQL 拼进 DDL */
function safeDefaultExpression(value) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  if (/^(?:NULL|TRUE|FALSE|CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP)$/i.test(text)) return text
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return text
  if (/^'(?:[^']|'')*'$/.test(text)) return text
  if (/^"(?:[^"]|"")*"$/.test(text)) return text
  if (/^\([^;]*\)$/.test(text)) return text
  throw new Error(`默认值 ${text} 格式不正确：请使用数字、带引号字符串、CURRENT_TIMESTAMP 或括号表达式`)
}

function sameDefaultText(a, b) {
  const left = String(a ?? '').trim()
  const right = String(b ?? '').trim()
  if (!left && !right) return true
  const keyword = /^(?:NULL|TRUE|FALSE|CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP)$/i
  if (keyword.test(left) && keyword.test(right)) return left.toUpperCase() === right.toUpperCase()
  return left === right
}

/** 校验并规范化设计器提交的字段 */
function normalizeDesignColumns(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('至少需要一个字段')
  if (list.length > 200) throw new Error('字段数量过多，请分批调整')
  const seen = new Set()
  const columns = list.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`第 ${index + 1} 个字段定义无效`)
    const name = requireName(raw.name, `第 ${index + 1} 个字段名`)
    const key = name.toLowerCase()
    if (seen.has(key)) throw new Error(`字段名 ${name} 重复`)
    seen.add(key)
    const originalName = raw.originalName ? requireName(raw.originalName, '原字段名') : null
    const type = String(raw.type ?? '').trim().replace(/\s+/g, ' ')
    if (!type) throw new Error(`字段 ${name} 缺少类型`)
    if (!SQLITE_TYPE_PATTERN.test(type)) throw new Error(`字段 ${name} 的类型 ${type} 不合法`)
    const primaryKey = Boolean(raw.primaryKey)
    const autoIncrement = Boolean(raw.autoIncrement)
    if (autoIncrement) {
      if (!primaryKey) throw new Error(`字段 ${name} 只有主键才能自增`)
      if (!/^integer$/i.test(type)) throw new Error(`字段 ${name} 的自增要求 INTEGER 类型`)
    }
    return {
      name,
      originalName,
      type,
      // 主键列一律按 NOT NULL 处理，与 SQLite 实际行为保持一致
      notNull: Boolean(raw.notNull) || primaryKey,
      primaryKey,
      autoIncrement,
      unique: Boolean(raw.unique) && !primaryKey,
      defaultValue: safeDefaultExpression(raw.defaultValue),
    }
  })
  const pk = columns.filter(column => column.primaryKey)
  if (pk.length > 1 && pk.some(column => column.autoIncrement)) {
    throw new Error('复合主键不支持 AUTOINCREMENT')
  }
  return columns
}

function buildColumnSql(column, inlinePrimaryKey) {
  const parts = [quoteIdent(column.name), column.type]
  if (column.primaryKey && inlinePrimaryKey) {
    parts.push('PRIMARY KEY')
    if (column.autoIncrement) parts.push('AUTOINCREMENT')
  }
  if (column.notNull) parts.push('NOT NULL')
  if (column.unique) parts.push('UNIQUE')
  if (column.defaultValue) parts.push(`DEFAULT ${column.defaultValue}`)
  return parts.join(' ')
}

function buildCreateTableSql(schema, table, columns, suffix = '') {
  const pk = columns.filter(column => column.primaryKey)
  const inline = pk.length === 1
  const definitions = columns.map(column => '  ' + buildColumnSql(column, inline))
  if (pk.length > 1) {
    definitions.push('  PRIMARY KEY (' + pk.map(column => quoteIdent(column.name)).join(', ') + ')')
  }
  return `CREATE TABLE ${schema}.${quoteIdent(table)} (\n${definitions.join(',\n')}\n)${suffix}`
}

/** 重建表时保留 WITHOUT ROWID / STRICT 等表级选项 */
function tableOptionSuffix(original, hasPrimaryKey) {
  const options = []
  if (original.withoutRowid) {
    if (!hasPrimaryKey) throw new Error('WITHOUT ROWID 表必须保留主键')
    options.push('WITHOUT ROWID')
  }
  if (original.strict) options.push('STRICT')
  return options.length ? ` ${options.join(', ')}` : ''
}

function readOriginalTable(entry, database, table) {
  const db = entry.db
  const schema = schemaRef(db, database)
  const info = tableTypeOf(db, schema, table)
  if (!info) throw new Error(`表 ${table} 不存在`)
  if (String(info.type) !== 'table') throw new Error('视图不支持修改结构')
  const sql = String(info.sql || '')
  const rows = tableColumns(db, database, table)
  const pk = rows
    .filter(row => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map(row => String(row.name))

  const indexRows = db.prepare(
    'SELECT name, "unique" AS uniq, origin FROM pragma_index_list(?, ?)',
  ).all(table, database)
  const indexSqlRows = db.prepare(
    `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'index' AND tbl_name = ?`,
  ).all(table)
  const indexSqlMap = new Map(indexSqlRows.map(row => [String(row.name), row.sql === null ? null : String(row.sql)]))

  // 只有约束自动索引（sql 为 NULL）用列级 UNIQUE 表达，显式索引统一在重建后重放
  const uniqueSingle = new Set()
  for (const index of indexRows) {
    if (Number(index.uniq) !== 1 || String(index.origin) === 'pk') continue
    if (indexSqlMap.get(String(index.name)) !== null) continue
    const names = db.prepare('SELECT name FROM pragma_index_info(?, ?) ORDER BY seqno')
      .all(String(index.name), database)
      .map(row => String(row.name ?? ''))
      .filter(Boolean)
    if (names.length === 1) uniqueSingle.add(names[0])
  }

  const columns = rows.map(row => {
    const name = String(row.name ?? '')
    const primaryKey = pk.includes(name)
    return {
      name,
      type: String(row.type ?? ''),
      notNull: Number(row.not_null) === 1 || primaryKey,
      primaryKey,
      unique: uniqueSingle.has(name),
      defaultValue: row.dflt_value === null || row.dflt_value === undefined ? '' : String(row.dflt_value),
      generated: Number(row.hidden) >= 2,
    }
  })

  let autoIncrement = false
  if (pk.length === 1) {
    try {
      autoIncrement = Boolean(db.prepare(`SELECT 1 FROM ${schema}.sqlite_sequence WHERE name = ?`).get(table))
    } catch {
      autoIncrement = false
    }
  }

  const triggers = db.prepare(
    `SELECT name, sql FROM ${schema}.sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL`,
  ).all(table)
  const hasRows = Boolean(db.prepare(`SELECT 1 AS found FROM ${schema}.${quoteIdent(table)} LIMIT 1`).get())

  return {
    columns,
    pk,
    autoIncrement,
    indexes: indexSqlRows
      .filter(row => row.sql)
      .map(row => ({ name: String(row.name), sql: String(row.sql) })),
    triggers: triggers.map(row => ({ name: String(row.name), sql: String(row.sql) })),
    hasRows,
    withoutRowid: /WITHOUT\s+ROWID/i.test(sql),
    strict: /\)\s*(?:STRICT|WITHOUT\s+ROWID)/i.test(sql) && /\bSTRICT\b/i.test(sql),
  }
}

function buildRebuildStatements(schema, table, columns, original) {
  const tmpName = `__df_new_${Date.now().toString(36)}`
  const tmpRef = `${schema}.${quoteIdent(tmpName)}`
  const hasPrimaryKey = columns.some(column => column.primaryKey)
  const statements = [buildCreateTableSql(schema, tmpName, columns, tableOptionSuffix(original, hasPrimaryKey))]

  if (original.hasRows) {
    const copies = columns
      .map(column => ({
        column,
        source: column.originalName ? original.columns.find(item => item.name === column.originalName) : null,
      }))
      .filter(item => item.source && !item.source.generated)
    if (!copies.length) throw new Error('至少保留一个现有字段，否则无法迁移已有数据')
    const targetColumns = copies.map(item => quoteIdent(item.column.name)).join(', ')
    const sourceColumns = copies.map(item => quoteIdent(item.source.name)).join(', ')
    statements.push(
      `INSERT INTO ${tmpRef} (${targetColumns}) SELECT ${sourceColumns} FROM ${schema}.${quoteIdent(table)}`,
    )
  }

  statements.push(`DROP TABLE ${schema}.${quoteIdent(table)}`)
  statements.push(`ALTER TABLE ${tmpRef} RENAME TO ${quoteIdent(table)}`)
  for (const index of original.indexes) statements.push(index.sql)
  for (const trigger of original.triggers) statements.push(trigger.sql)
  return statements
}

function finishDesignPlan(statements, warnings, rebuild) {
  const clean = statements.filter(Boolean)
  return {
    statements: clean,
    warnings,
    rebuild,
    sql: clean.length
      ? clean.map(sql => sql.trim().replace(/;\s*$/, '') + ';').join('\n')
      : '',
  }
}

function buildDesignPlan(entry, payload) {
  const options = payload || {}
  const database = String(options.database || 'main').trim() || 'main'
  const schema = schemaRef(entry.db, database)
  const table = requireName(options.table, '表名')
  if (/^sqlite_/i.test(table)) throw new Error('不能修改 SQLite 系统表')
  const columns = normalizeDesignColumns(options.columns)
  const warnings = []

  if (options.isNew) {
    return finishDesignPlan([buildCreateTableSql(schema, table, columns)], warnings, false)
  }

  const original = readOriginalTable(entry, database, table)
  const originalByName = new Map(original.columns.map(column => [column.name, column]))
  const originalNames = new Set(original.columns.map(column => column.name))
  const matched = new Set()
  const added = []
  const renamed = []
  let rebuild = false

  for (const column of columns) {
    const source = column.originalName ? originalByName.get(column.originalName) : null
    if (!source) {
      added.push(column)
      continue
    }
    matched.add(source.name)
    if (column.name !== source.name) {
      // 与其它现有列重名（交换 / 覆盖）时逐条 RENAME 会撞名，直接重建
      if (originalNames.has(column.name)) rebuild = true
      renamed.push({ from: source.name, to: column.name })
    }
    if (normalizeDesignType(column.type) !== normalizeDesignType(source.type)
      || Boolean(column.notNull) !== source.notNull
      || Boolean(column.primaryKey) !== source.primaryKey
      || Boolean(column.unique) !== source.unique
      || !sameDefaultText(column.defaultValue, source.defaultValue)) {
      rebuild = true
    }
  }

  const dropped = original.columns.filter(column => !matched.has(column.name))
  if (dropped.length) rebuild = true
  if (added.some(column => column.primaryKey || column.unique || column.autoIncrement)) rebuild = true

  const singlePk = columns.filter(column => column.primaryKey)
  const wantAutoIncrement = singlePk.length === 1 && Boolean(singlePk[0].autoIncrement)
  if (wantAutoIncrement !== Boolean(original.autoIncrement)) rebuild = true
  if (original.withoutRowid && !singlePk.length) throw new Error('WITHOUT ROWID 表必须保留主键')

  if (rebuild) {
    if (original.columns.some(column => column.generated)) {
      throw new Error('表中包含生成列，暂不支持通过设计器重建表，请使用 SQL 语句修改')
    }
    for (const column of added) {
      if (column.notNull && !column.defaultValue && original.hasRows) {
        throw new Error(`新增非空字段 ${column.name} 需要提供默认值（表中已有数据）`)
      }
    }
    const statements = buildRebuildStatements(schema, table, columns, original)
    warnings.push('将重建表并复制数据，执行期间会短暂锁表；原有索引与触发器会自动重建')
    if (dropped.length) warnings.push(`字段 ${dropped.map(column => column.name).join('、')} 的数据会被永久删除`)
    return finishDesignPlan(statements, warnings, true)
  }

  const statements = []
  for (const rename of renamed) {
    statements.push(
      `ALTER TABLE ${schema}.${quoteIdent(table)} RENAME COLUMN ${quoteIdent(rename.from)} TO ${quoteIdent(rename.to)}`,
    )
  }
  for (const column of added) {
    // ADD COLUMN 不能带主键 / 唯一约束，上面已保证这类改动会走重建
    statements.push(`ALTER TABLE ${schema}.${quoteIdent(table)} ADD COLUMN ${buildColumnSql(column, true)}`)
  }
  return finishDesignPlan(statements, warnings, false)
}

async function tableDesignPreview(payload) {
  let entry = null
  try {
    entry = requireEntry(payload && payload.connectionId)
  } catch (error) {
    return fail(error)
  }
  try {
    return { ok: true, ...buildDesignPlan(entry, payload) }
  } catch (error) {
    return fail(error)
  }
}

async function tableDesignApply(payload) {
  let entry = null
  try {
    entry = requireEntry(payload && payload.connectionId)
  } catch (error) {
    return fail(error)
  }
  if (entry.transaction) return { ok: false, error: '当前连接有未提交事务，请先提交或回滚' }

  let plan = null
  try {
    plan = buildDesignPlan(entry, payload)
  } catch (error) {
    return fail(error)
  }
  const started = Date.now()
  if (!plan.statements.length) {
    return { ok: true, ...plan, elapsed: '0 ms' }
  }

  const db = entry.db
  let foreignKeysOn = false
  try {
    const row = db.prepare('PRAGMA foreign_keys').get()
    foreignKeysOn = Number(row && row.foreign_keys) === 1
    // PRAGMA 必须在事务外设置，重建表期间先关闭外键校验
    if (foreignKeysOn) db.exec('PRAGMA foreign_keys = OFF')
  } catch {
    foreignKeysOn = false
  }

  try {
    db.exec('BEGIN IMMEDIATE')
    for (const sql of plan.statements) db.exec(sql)
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    if (foreignKeysOn) {
      try { db.exec('PRAGMA foreign_keys = ON') } catch { /* ignore */ }
    }
    entry.tableMetaCache.clear()
    return fail(error)
  }

  if (foreignKeysOn) {
    try { db.exec('PRAGMA foreign_keys = ON') } catch { /* ignore */ }
  }
  entry.tableMetaCache.clear()
  return {
    ok: true,
    ...plan,
    elapsed: `${Date.now() - started} ms`,
  }
}

/* --------------------------- MySQL 专属能力兜底 --------------------------- */

const UNSUPPORTED_CHARSET = 'SQLite 使用内置 UTF-8 编码，不支持切换字符集'

async function characterSets() {
  return { ok: false, error: UNSUPPORTED_CHARSET }
}

async function dropDatabase() {
  return { ok: false, error: 'SQLite 连接只有一个主库文件，无法删除数据库' }
}

async function databaseCharsetPreview() {
  return { ok: false, error: UNSUPPORTED_CHARSET }
}

async function databaseCharsetApply() {
  return { ok: false, error: UNSUPPORTED_CHARSET }
}

async function tableConvertCharsetPreview() {
  return { ok: false, error: UNSUPPORTED_CHARSET }
}

async function tableConvertCharsetApply() {
  return { ok: false, error: UNSUPPORTED_CHARSET }
}

const IMPORT_CONFLICT_MODES = new Set(['insert', 'ignore', 'upsert'])
const MAX_IMPORT_BATCH = 400
/** 老版本 SQLite 的变量上限是 999，按目标列数反推每批行数，留一点余量 */
const SQL_VARIABLE_LIMIT = 900

function cancelledError(label) {
  const error = new Error(label || '操作已取消')
  error.cancelled = true
  return error
}

/** 与 db.cjs 的 taskContext 协议保持一致：进度、取消检查，未传入时退化为空实现 */
function importTaskContext(op) {
  const signal = (op && op.signal) || {}
  return {
    signal,
    report(payload) {
      try {
        if (op && typeof op.progress === 'function') op.progress(payload)
      } catch {
        /* 进度推送失败不影响导入本身 */
      }
    },
    check(label) {
      if (signal.cancelled) throw cancelledError(label)
    },
  }
}

/** 生成批量 INSERT；ignore 用 OR IGNORE，upsert 用 ON CONFLICT DO UPDATE 覆盖冲突行 */
function buildImportSql(mode, target, columns, rowCount) {
  const placeholders = columns.map(() => '?').join(', ')
  const values = Array.from({ length: rowCount }, () => `(${placeholders})`).join(', ')
  const head = `INSERT${mode === 'ignore' ? ' OR IGNORE' : ''} INTO ${target} (${columns.join(', ')}) VALUES ${values}`
  if (mode !== 'upsert') return head
  const updates = columns
    .map(column => `${column} = excluded.${column}`)
    .join(', ')
  return `${head} ON CONFLICT DO UPDATE SET ${updates}`
}

/**
 * SQLite 数据导入：与 MySQL 导入共用文件令牌、预览与映射协议，
 * 差异只在写入方式——node:sqlite 是同步 API，按批插入并主动让出事件循环。
 */
async function tableImport(payload, op = {}) {
  const options = payload || {}
  let entry = null
  try {
    entry = requireEntry(options.connectionId)
  } catch (error) {
    return fail(error)
  }
  if (entry.transaction) return { ok: false, error: '当前连接有未提交事务，请先提交或回滚' }

  const task = importTaskContext(op)
  const started = Date.now()
  const db = entry.db
  let began = false
  try {
    const database = requireName(options.database, '数据库')
    const table = requireName(options.table, '表')
    entry.tableMetaCache.delete(database + '.' + table)
    const meta = cachedTableMeta(entry, database, table)
    if (meta.type !== 'table') throw new Error('视图不支持导入数据')

    // rowid 是为了定位行补出来的伪列，生成列不可写，都不能作为导入目标
    const allowed = new Map(meta.columns
      .filter(column => column.extra !== 'generated' && column.extra !== 'rowid')
      .map(column => [column.name.toLowerCase(), column.name]))
    const mapping = Array.isArray(options.mapping) ? options.mapping : []
    const targets = []
    const targetNames = new Set()
    for (let index = 0; index < mapping.length; index += 1) {
      const rawName = String(mapping[index] ?? '').trim()
      if (!rawName) continue
      const name = allowed.get(rawName.toLowerCase())
      if (!name) throw new Error(`目标字段 ${rawName} 不存在、不可写或是生成列`)
      if (targetNames.has(name.toLowerCase())) throw new Error(`目标字段 ${name} 重复映射`)
      targetNames.add(name.toLowerCase())
      targets.push({ name, index })
    }
    if (!targets.length) throw new Error('至少映射一个目标字段')

    const filePath = csv.resolveFile(options.filePath)
    const delimiter = csv.normalizeDelimiter(options.delimiter)
    const format = importSource.normalizeFormat(options.format)
    const hasHeader = Boolean(options.header)
    const nullAsEmpty = options.nullAsEmpty !== false
    const requestedBatch = Math.min(Math.max(Number(options.batchSize) || 400, 1), MAX_IMPORT_BATCH)
    const batchSize = Math.min(requestedBatch, Math.max(1, Math.floor(SQL_VARIABLE_LIMIT / targets.length)))
    const conflictMode = IMPORT_CONFLICT_MODES.has(options.conflictMode) ? options.conflictMode : 'insert'
    const columns = targets.map(target => quoteIdent(target.name))
    const target = tableRef(db, database, table)

    db.exec('BEGIN IMMEDIATE')
    began = true
    task.report({ phase: 'reading', rows: 0, inserted: 0, mode: conflictMode })

    let inserted = 0
    let dataRows = 0
    let readRows = 0
    let headerSkipped = !hasHeader
    let batch = []
    let batchStart = 1

    const flush = async () => {
      if (!batch.length) return
      const values = []
      for (const row of batch) for (const value of row) values.push(value)
      const sql = buildImportSql(conflictMode, target, columns, batch.length)
      task.check('导入已取消')
      try {
        db.prepare(sql).run(...values)
      } catch (error) {
        if (task.signal.cancelled) throw cancelledError('导入已取消')
        throw new Error(`第 ${batchStart} 行附近导入失败：${rawMessage(error)}`)
      }
      inserted += batch.length
      dataRows += batch.length
      batchStart = dataRows + 1
      batch = []
      task.report({ phase: 'writing', rows: readRows, inserted, mode: conflictMode })
      // 同步写入期间无法响应取消，逐批让出事件循环
      await new Promise(resolve => setImmediate(resolve))
    }

    for await (const row of importSource.readImportRows(filePath, { format, delimiter })) {
      if (!headerSkipped) {
        headerSkipped = true
        continue
      }
      const values = targets.map(item => {
        const raw = item.index < row.length ? row[item.index] : ''
        if (nullAsEmpty && raw === '') return null
        return raw
      })
      batch.push(values)
      readRows += 1
      if (readRows % 200 === 0) {
        task.check('导入已取消')
        task.report({ phase: 'reading', rows: readRows, inserted })
      }
      if (batch.length >= batchSize) await flush()
    }
    await flush()
    if (!inserted) throw new Error('文件中没有可导入的数据行')
    task.check('导入已取消')
    task.report({ phase: 'committing', rows: readRows, inserted })
    db.exec('COMMIT')
    began = false
    entry.tableMetaCache.delete(database + '.' + table)
    return {
      ok: true,
      inserted,
      conflictMode,
      elapsed: `${Date.now() - started} ms`,
      filePath,
      database,
      table,
    }
  } catch (error) {
    if (began) {
      try { db.exec('ROLLBACK') } catch { /* 回滚失败时保留原始错误 */ }
    }
    if (error && error.cancelled) return { ok: false, canceled: true, error: '导入已取消，事务已回滚' }
    return fail(error)
  }
}

async function redisUnavailable() {
  return { ok: false, error: '该连接不是 Redis 连接' }
}

module.exports = {
  test, connect, disconnect, closeAll, has, connectionTarget,
  startQuery, cancelQuery, transaction, runReadonlySelect, runWrite,
  listObjects, listDatabases, tableMeta, tablePage, tableStructure,
  tableCommit, tableAction, dropDatabase,
  databaseCharsetPreview, databaseCharsetApply,
  tableConvertCharsetPreview, tableConvertCharsetApply,
  tableDesignPreview, tableDesignApply, tableImport,
  objectDefinition, createView, objectApply, dropObject,
  characterSets,
  // Redis 专属接口在 SQLite 连接上统一返回空，避免主进程分支遗漏
  keyMeta: redisUnavailable,
  keyValue: redisUnavailable,
  keyAction: redisUnavailable,
  selectDatabaseById: redisUnavailable,
}
