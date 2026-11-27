const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const mysql = require('mysql2/promise')
const csv = require('./csv.cjs')
const importSource = require('./import-source.cjs')
const hostKeys = require('./ssh-host-key.cjs')
const pathGrants = require('./path-grants.cjs')

/** id -> { connection, ssh, database, profile, password, transaction, active } */
const entries = new Map()

const DESIGN_ENGINES = new Set(['innodb', 'myisam', 'memory', 'archive', 'csv'])
const DESIGN_ROW_FORMATS = new Set(['DEFAULT', 'DYNAMIC', 'COMPACT', 'COMPRESSED', 'REDUNDANT'])
/** CHECK 约束自 MySQL 8.0.16 起才真正生效 */
const CHECK_CONSTRAINT_MIN = { major: 8, minor: 0, patch: 16 }

const MAX_ROWS = 100000
const MAX_SETS = 20
const BATCH_SIZE = 400
const FLUSH_MS = 80

const TYPE_NAMES = {
  0: 'DECIMAL', 1: 'TINYINT', 2: 'SMALLINT', 3: 'INT', 4: 'FLOAT', 5: 'DOUBLE', 7: 'TIMESTAMP',
  8: 'BIGINT', 9: 'MEDIUMINT', 10: 'DATE', 11: 'TIME', 12: 'DATETIME', 13: 'YEAR', 15: 'VARCHAR',
  16: 'BIT', 245: 'JSON', 246: 'DECIMAL', 247: 'ENUM', 248: 'SET', 249: 'TINYBLOB', 250: 'MEDIUMBLOB',
  251: 'LONGBLOB', 252: 'BLOB', 253: 'VARCHAR', 254: 'CHAR', 255: 'GEOMETRY',
}

const ERROR_MESSAGES = {
  ER_ACCESS_DENIED_ERROR: '用户名或密码不正确',
  ER_DBACCESS_DENIED_ERROR: '没有该数据库的访问权限',
  ECONNREFUSED: '端口未开放或数据库服务未启动',
  ENOTFOUND: '主机地址无法解析',
  EAI_AGAIN: 'DNS 解析失败',
  ETIMEDOUT: '连接超时，请检查网络或防火墙',
  PROTOCOL_CONNECTION_LOST: '连接已断开',
  ER_BAD_DB_ERROR: '数据库不存在',
  ER_NO_SUCH_TABLE: '表不存在',
  ER_PARSE_ERROR: 'SQL 语法错误',
  ER_DUP_ENTRY: '存在重复的唯一键值',
  ER_QUERY_INTERRUPTED: '查询已被取消',
  ER_DB_CREATE_EXISTS: '数据库已存在',
  ER_VIEW_INVALID: '视图无效：引用的表、列或函数不存在，或定义者缺少权限',
  ER_TABLEACCESS_DENIED_ERROR: '当前账号没有该对象的访问权限',
  ER_COLUMNACCESS_DENIED_ERROR: '当前账号没有该字段的访问权限',
  ER_BAD_FIELD_ERROR: '字段不存在',
  ER_SP_DOES_NOT_EXIST: '存储过程或函数不存在',
  ER_TRG_DOES_NOT_EXIST: '触发器不存在',
  ER_EVENT_DOES_NOT_EXIST: '事件不存在',
  ER_SP_ALREADY_EXISTS: '同名存储过程或函数已存在',
  ER_TRG_ALREADY_EXISTS: '同名触发器已存在',
  ER_EVENT_ALREADY_EXISTS: '同名事件已存在',
  ER_SPECIFIC_ACCESS_DENIED_ERROR: '当前账号没有执行该操作的权限',
  ER_LOCK_WAIT_TIMEOUT: '等待行锁超时，可能与其他会话冲突，请重试',
  ER_LOCK_DEADLOCK: '检测到死锁，事务已回滚，请重试',
  ER_ROW_IS_REFERENCED_2: '该记录被其他表引用，无法删除',
  ER_NO_REFERENCED_ROW_2: '关联的外键记录不存在',
}

function typeName(field) {
  return TYPE_NAMES[field.type] ?? 'TEXT'
}

function errorMessage(error) {
  const code = error && error.code
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code]
  const message = (error && (error.sqlMessage || error.message)) || ''
  if (/authentication methods failed/i.test(message)) return 'SSH 认证失败，请检查用户名或密码'
  if (/Host denied|verification failed|host key verification/i.test(message)) {
    return 'SSH 主机指纹校验未通过：主机不在 known_hosts 中或密钥已变更，可能存在中间人风险'
  }
  if (/timed out while waiting for handshake/i.test(message)) return 'SSH 握手超时，请检查主机与端口'
  if (/forwardOut/i.test(message)) return 'SSH 隧道转发失败，请确认目标地址可达'
  return message || '未知错误'
}

function fail(error) {
  return {
    ok: false,
    error: errorMessage(error),
    code: (error && error.code) || '',
    detail: (error && (error.sqlMessage || error.message)) || '',
  }
}

/** 取消时抛出带标记的错误，便于上层区分“用户取消”和真实失败 */
function cancelledError(label) {
  const error = new Error(label || '操作已取消')
  error.cancelled = true
  return error
}

/** 长任务上下文：进度回调、取消检查与数据库侧取消，未传入时退化为空实现 */
function taskContext(op) {
  const signal = (op && op.signal) || {}
  return {
    signal,
    report(payload) {
      try {
        if (op && typeof op.progress === 'function') op.progress(payload)
      } catch {
        /* 进度推送失败不影响任务本身 */
      }
    },
    setCancel(fn) {
      if (op && typeof op.setCancel === 'function') op.setCancel(fn)
    },
    check(label) {
      if (signal.cancelled) throw cancelledError(label)
    },
  }
}

function timeoutMs(seconds) {
  const value = Number(seconds)
  return Math.max(1000, Math.min(300000, Number.isFinite(value) && value > 0 ? value * 1000 : 8000))
}

function buildConfig(profile, password, withDatabase, timeoutSeconds) {
  const config = {
    host: (profile && profile.host) || '127.0.0.1',
    port: Number(profile && profile.port) || 3306,
    user: (profile && profile.username) || 'root',
    password: password || '',
    connectTimeout: timeoutMs(timeoutSeconds),
    dateStrings: true,
    multipleStatements: false,
    supportBigNumbers: true,
  }
  if (withDatabase && profile && profile.database) config.database = profile.database
  if (profile && profile.ssl) config.ssl = { rejectUnauthorized: profile.sslVerify !== false }
  return config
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
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** 建立 SSH 隧道：支持密码 / 私钥认证与 known_hosts 校验 */
async function openTunnel(profile, sshPassword, timeoutSeconds) {
  if (!profile || !profile.ssh || !profile.sshHost) return null
  const { Client } = require('ssh2')
  const client = new Client()
  const useKey = profile.sshAuth === 'key'
  const verifyHost = profile.sshVerifyHost !== false
  let verifyError = ''

  const options = {
    host: profile.sshHost,
    port: Number(profile.sshPort) || 22,
    username: profile.sshUser || 'root',
    readyTimeout: timeoutMs(timeoutSeconds),
  }

  if (useKey) {
    if (!profile.sshKeyPath) throw new Error('未选择 SSH 私钥文件')
    // 只读取经原生对话框选中的私钥，避免渲染层用任意路径探测本地文件
    if (!pathGrants.allowed(profile.sshKeyPath, 'sshKey')) {
      throw new Error('该私钥未经文件选择器授权，请在连接设置中重新选择私钥')
    }
    try {
      options.privateKey = fs.readFileSync(profile.sshKeyPath)
    } catch (error) {
      throw new Error(`读取私钥失败：${error.message}`)
    }
    if (sshPassword) options.passphrase = sshPassword
  } else {
    options.password = sshPassword || undefined
  }

  if (verifyHost) {
    options.hostVerifier = (key, callback) => {
      // 共享校验逻辑同时支持明文与 hashed known_hosts 条目
      const status = hostKeys.check(profile.sshHost, Number(profile.sshPort) || 22, key)
      if (status === 'match') {
        callback(true)
        return
      }
      verifyError = status === 'unknown'
        ? `主机 ${profile.sshHost} 不在 known_hosts 中，可先手动 ssh 一次或关闭校验`
        : 'SSH 主机指纹与 known_hosts 记录不一致，可能存在中间人风险'
      callback(false)
    }
  }

  try {
    await new Promise((resolve, reject) => {
      client.on('ready', resolve)
      client.on('error', reject)
      client.connect(options)
    })
  } catch (error) {
    throw verifyError ? new Error(verifyError) : error
  }

  return client
}

/** 在已建立的 SSH 会话上打开到目标地址的转发流（Redis 等其它驱动共用） */
function forwardTo(client, host, port) {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, host || '127.0.0.1', Number(port) || 3306, (error, stream) => {
      if (error) reject(error)
      else resolve(stream)
    })
  })
}

function forward(client, profile) {
  return forwardTo(client, profile.host || '127.0.0.1', Number(profile.port) || 3306)
}

async function openSession(profile, password, withDatabase, sshPassword, timeoutSeconds) {
  const ssh = await openTunnel(profile, sshPassword, timeoutSeconds)
  try {
    const config = buildConfig(profile, password, withDatabase, timeoutSeconds)
    if (ssh) config.stream = await forward(ssh, profile)
    const connection = await mysql.createConnection(config)
    return { connection, ssh }
  } catch (error) {
    if (ssh) {
      try { ssh.end() } catch { /* ignore */ }
    }
    throw error
  }
}

const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

function emptyObjects() {
  return { tables: [], views: [], procedures: [], functions: [], triggers: [], events: [] }
}

/** 辅助对象读取失败时降级为空列表，避免整棵树不可用 */
async function safeRows(connection, sql, params) {
  try {
    const [rows] = await connection.query(sql, params)
    return rows
  } catch {
    return []
  }
}

/** 按对象类型分组读取某个库的表、视图、存储过程、函数、触发器和事件 */
async function fetchObjects(connection, database) {
  if (!database) return emptyObjects()
  const [tableRows] = await connection.query(
    'SELECT TABLE_NAME AS name, TABLE_ROWS AS rowCount, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    [database],
  )

  const objects = emptyObjects()
  for (const row of tableRows) {
    const node = { name: row.name, rows: formatCount(row.rowCount) }
    if (String(row.type || '').toUpperCase() === 'VIEW') objects.views.push(node)
    else objects.tables.push(node)
  }

  const [routineRows, triggerRows, eventRows] = await Promise.all([
    safeRows(connection, 'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME', [database]),
    safeRows(connection, 'SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME', [database]),
    safeRows(connection, 'SELECT EVENT_NAME AS name FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME', [database]),
  ])

  for (const row of routineRows) {
    const bucket = String(row.type || '').toUpperCase() === 'FUNCTION' ? objects.functions : objects.procedures
    bucket.push({ name: row.name })
  }
  for (const row of triggerRows) objects.triggers.push({ name: row.name })
  for (const row of eventRows) objects.events.push({ name: row.name })
  return objects
}

function quoteIdent(value) {
  return '`' + String(value).replace(/`/g, '``') + '`'
}

/** 读取表结构、索引与可编辑性 */
async function fetchTableMeta(connection, database, table) {
  const [tableRows] = await connection.query(
    `SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rowCount
     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [database, table],
  )
  if (!tableRows.length) {
    const error = new Error('表不存在')
    error.code = 'ER_NO_SUCH_TABLE'
    throw error
  }

  const [columnRows] = await connection.query(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS dataType, COLUMN_TYPE AS columnType,
            IS_NULLABLE AS nullable, COLUMN_DEFAULT AS defaultValue, COLUMN_KEY AS columnKey,
            EXTRA AS extra, COLUMN_COMMENT AS comment
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    [database, table],
  )
  if (!columnRows.length) {
    throw new Error('无法读取列信息，请确认当前账号对该表有访问权限')
  }

  const [indexRows] = await connection.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS columnName
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [database, table],
  )

  const columns = columnRows.map(row => ({
    name: row.name,
    dataType: row.dataType,
    columnType: row.columnType,
    nullable: String(row.nullable).toUpperCase() === 'YES',
    defaultValue: row.defaultValue,
    columnKey: row.columnKey,
    extra: row.extra,
    comment: row.comment,
  }))
  const nullableByName = new Map(columns.map(column => [column.name, column.nullable]))

  const indexMap = new Map()
  for (const row of indexRows) {
    if (!row.name || !row.columnName) continue
    const list = indexMap.get(row.name) ?? []
    list.push(row.columnName)
    indexMap.set(row.name, list)
  }

  const primaryKey = indexMap.get('PRIMARY') ?? []
  const uniqueKeys = []
  for (const [name, keyColumns] of indexMap.entries()) {
    if (name === 'PRIMARY') continue
    const unique = indexRows.some(row => row.name === name && Number(row.nonUnique) === 0)
    if (!unique) continue
    uniqueKeys.push({
      name,
      columns: keyColumns,
      nullable: keyColumns.some(column => nullableByName.get(column) !== false),
    })
  }

  const reliableUnique = uniqueKeys.find(key => !key.nullable)
  let identifier = null
  if (primaryKey.length) identifier = { kind: 'primary', name: 'PRIMARY', columns: primaryKey }
  else if (reliableUnique) identifier = { kind: 'unique', name: reliableUnique.name, columns: reliableUnique.columns }

  const type = String(tableRows[0].type || '').toUpperCase() === 'VIEW' ? 'view' : 'table'
  const engine = tableRows[0].engine || ''
  const normalizedEngine = String(engine).toLowerCase()
  // MyISAM 没有事务，但支持行级 UPDATE / DELETE，提交时逐条执行、不做回滚
  const transactional = normalizedEngine === 'innodb'

  let editable = false
  let readOnlyReason = ''
  if (type === 'view') {
    readOnlyReason = '视图只读'
  } else if (!transactional && normalizedEngine !== 'myisam') {
    readOnlyReason = `${engine || '未知'} 存储引擎暂不支持编辑数据`
  } else if (!identifier) {
    readOnlyReason = '没有主键或全非空唯一键，无法安全定位行'
  } else {
    editable = true
  }

  return {
    database,
    table,
    type,
    engine,
    transactional,
    estimatedRows: Number(tableRows[0].rowCount) || 0,
    columns,
    primaryKey,
    uniqueKeys,
    identifier,
    editable,
    readOnlyReason,
  }
}

/** 元数据缓存 5 秒，翻页时避免重复读取 information_schema */
async function cachedTableMeta(entry, database, table) {
  const key = database + '.' + table
  const hit = entry.tableMetaCache.get(key)
  if (hit && Date.now() - hit.at < 5000) return hit.value

  const value = await fetchTableMeta(entry.connection, database, table)
  entry.tableMetaCache.set(key, { at: Date.now(), value })
  if (entry.tableMetaCache.size > 60) {
    const oldest = entry.tableMetaCache.keys().next().value
    if (oldest) entry.tableMetaCache.delete(oldest)
  }
  return value
}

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

/** 单次排序最多叠加的列数，防止恶意超长 ORDER BY */
const MAX_ORDER_COLUMNS = 8

/**
 * 多列排序：接受单个 {column, direction} 或数组（兼容旧版单列入参）。
 * 列名必须在表元数据白名单内；同列去重；返回值始终是数组。
 */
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

  // 稳定分页：把主键/唯一键追加为决胜列
  const tieBreakers = meta.identifier?.columns?.length ? meta.identifier.columns : meta.primaryKey
  const parts = [...userParts]
  for (const column of tieBreakers) {
    if (used.has(column)) continue
    parts.push(`${quoteIdent(column)} ASC`)
    used.add(column)
  }
  if (!parts.length && meta.columns[0]) {
    parts.push(`${quoteIdent(meta.columns[0].name)} ASC`)
  }

  return {
    sql: parts.length ? ' ORDER BY ' + parts.join(', ') : '',
    orderBy: applied,
  }
}

/** 读取表结构、主键/唯一键与可编辑性 */
async function tableMeta(connectionId, database, table) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }
  try {
    entry.tableMetaCache.delete(database + '.' + table)
    const meta = await cachedTableMeta(entry, database, table)
    return { ok: true, meta }
  } catch (error) {
    return fail(error)
  }
}

/** 服务端分页、排序与筛选查询 */
async function tablePage(payload) {
  const options = payload || {}
  const { connectionId, database, table } = options
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }

  const started = Date.now()
  try {
    const meta = await cachedTableMeta(entry, database, table)
    const allowed = new Set(meta.columns.map(column => column.name))
    const pageSize = Math.min(Math.max(Number(options.pageSize) || 100, 1), 1000)
    const page = Math.max(Number(options.page) || 1, 1)
    const offset = (page - 1) * pageSize

    const where = buildFilters(options.filters, allowed)
    const order = buildOrderBy(options.orderBy, meta)
    const from = `${quoteIdent(database)}.${quoteIdent(table)}`
    const params = [...where.params, pageSize, offset]

    const [rows, fields] = await entry.connection.query({
      sql: `SELECT * FROM ${from}${where.sql}${order.sql} LIMIT ? OFFSET ?`,
      values: params,
      rowsAsArray: true,
    })

    let total
    if (!options.skipCount) {
      const [countRows] = await entry.connection.query(
        `SELECT COUNT(*) AS total FROM ${from}${where.sql}`,
        where.params,
      )
      total = Number(countRows[0] && countRows[0].total) || 0
    }

    return {
      ok: true,
      columns: (fields || []).map(field => ({ name: field.name, type: typeName(field) })),
      rows: (rows || []).map(row => row.map(normalizeValue)),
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

/**
 * 服务端游标导出：用一条 SELECT 流式读取整表，按批交给调用方写文件。
 * 相比按页查询可以避免 OFFSET 反复扫描，也不会把整表读进内存。
 */
async function tableExportStream(payload, op = {}, onBatch) {
  const options = payload || {}
  const entry = entries.get(options.connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (!options.database || !options.table) return { ok: false, error: '缺少数据库或表名' }
  if (typeof onBatch !== 'function') return { ok: false, error: '导出会话无效' }

  const started = Date.now()
  const task = taskContext(op)
  let session = null
  try {
    const meta = await cachedTableMeta(entry, options.database, options.table)
    const allowed = new Set(meta.columns.map(column => column.name))
    const requested = Array.isArray(options.columns) ? options.columns.map(String) : []
    const columns = (requested.length
      ? requested.filter(name => allowed.has(name))
      : meta.columns.map(column => column.name))
    if (!columns.length) throw new Error('没有可导出的列')

    const where = buildFilters(options.filters, allowed)
    const order = buildOrderBy(options.orderBy, meta)
    const sql = `SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(options.database)}.${quoteIdent(options.table)}${where.sql}${order.sql}`

    session = await openSession(
      { ...entry.profile, database: options.database },
      entry.password,
      false,
      entry.sshPassword,
      entry.timeout,
    )
    const threadId = session.connection.threadId
    task.setCancel(() => {
      // 先尝试从独立会话 KILL QUERY，再断开流式连接，确保服务端停止扫描
      void killQueryThread(entry, threadId)
      try {
        session?.connection.destroy()
      } catch {
        /* 已关闭 */
      }
    })

    let count = 0
    let batch = []
    const flush = async () => {
      if (!batch.length) return
      task.check('导出已取消')
      await onBatch(batch)
      count += batch.length
      batch = []
      task.report({ rows: count })
    }

    const stream = session.connection.connection
      .query({ sql, values: where.params, rowsAsArray: true })
      .stream({ highWaterMark: 32 })
    for await (const row of stream) {
      if (task.signal.cancelled) break
      batch.push(row.map(normalizeValue))
      if (batch.length >= 500) await flush()
    }
    if (!task.signal.cancelled) await flush()
    if (task.signal.cancelled) return { ok: false, canceled: true, error: '导出已取消', count }
    return { ok: true, count, elapsed: `${Date.now() - started} ms` }
  } catch (error) {
    if (task.signal.cancelled || (error && error.cancelled)) {
      return { ok: false, canceled: true, error: '导出已取消' }
    }
    return fail(error)
  } finally {
    if (session) {
      try { await session.connection.end() } catch { /* 已在取消时断开 */ }
      try { session.ssh && session.ssh.end() } catch { /* ignore */ }
    }
  }
}

/** 读取表/视图完整结构：字段、索引、外键 */
async function fetchTableStructure(connection, database, table) {
  const [tableRows] = await connection.query(
    `SELECT t.TABLE_TYPE AS type, t.ENGINE AS engine, t.TABLE_COLLATION AS collation,
            c.CHARACTER_SET_NAME AS charset, t.TABLE_COMMENT AS comment,
            t.ROW_FORMAT AS rowFormat, t.AUTO_INCREMENT AS autoIncrement
     FROM information_schema.TABLES t
     LEFT JOIN information_schema.COLLATIONS c ON c.COLLATION_NAME = t.TABLE_COLLATION
     WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?`,
    [database, table],
  )
  if (!tableRows.length) throw new Error(`表 ${database}.${table} 不存在`)

  const [columnRows] = await connection.query(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS dataType, COLUMN_TYPE AS columnType,
            IS_NULLABLE AS nullable, COLUMN_DEFAULT AS defaultValue, EXTRA AS extra,
            COLUMN_COMMENT AS comment, ORDINAL_POSITION AS position,
            CHARACTER_SET_NAME AS characterSet, COLLATION_NAME AS collation,
            GENERATION_EXPRESSION AS generationExpression
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    [database, table],
  )
  const [indexRows] = await connection.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq,
            COLUMN_NAME AS columnName, SUB_PART AS subPart, INDEX_TYPE AS type
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [database, table],
  )
  const [foreignRows] = await connection.query(
    `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS columnName,
            k.REFERENCED_TABLE_SCHEMA AS refDatabase, k.REFERENCED_TABLE_NAME AS refTable,
            k.REFERENCED_COLUMN_NAME AS refColumn,
            r.UPDATE_RULE AS onUpdate, r.DELETE_RULE AS onDelete
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
     WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    [database, table],
  )

  const checkRows = await safeRows(
    connection,
    `SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS expression, tc.ENFORCED AS enforced
     FROM information_schema.TABLE_CONSTRAINTS tc
     JOIN information_schema.CHECK_CONSTRAINTS cc
       ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
      AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
     WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'
     ORDER BY tc.CONSTRAINT_NAME`,
    [database, table],
  )

  const indexMap = new Map()
  for (const row of indexRows) {
    if (!row.name || !row.columnName) continue
    if (!indexMap.has(row.name)) {
      indexMap.set(row.name, {
        name: row.name,
        primary: row.name === 'PRIMARY',
        unique: Number(row.nonUnique) === 0,
        type: row.type || 'BTREE',
        columns: [],
      })
    }
    indexMap.get(row.name).columns.push({
      name: row.columnName,
      subPart: row.subPart == null ? null : Number(row.subPart),
    })
  }

  const foreignMap = new Map()
  for (const row of foreignRows) {
    if (!row.name) continue
    if (!foreignMap.has(row.name)) {
      foreignMap.set(row.name, {
        name: row.name,
        columns: [],
        refDatabase: row.refDatabase || '',
        refTable: row.refTable || '',
        refColumns: [],
        onUpdate: row.onUpdate || '',
        onDelete: row.onDelete || '',
      })
    }
    const foreign = foreignMap.get(row.name)
    foreign.columns.push(row.columnName)
    foreign.refColumns.push(row.refColumn)
  }

  const columns = columnRows.map(row => {
    const extra = row.extra || ''
    return {
      name: row.name,
      dataType: String(row.dataType || '').toLowerCase(),
      columnType: row.columnType || '',
      nullable: row.nullable === 'YES',
      defaultValue: normalizeValue(row.defaultValue),
      extra,
      comment: row.comment || '',
      position: Number(row.position) || 0,
      characterSet: row.characterSet || null,
      collation: row.collation || null,
      generationExpression: row.generationExpression || '',
      generated: Boolean(row.generationExpression) || /(VIRTUAL|STORED) GENERATED/i.test(extra),
      autoIncrement: /auto_increment/i.test(extra),
      onUpdate: /on update/i.test(extra),
    }
  })

  return {
    database,
    table,
    isView: String(tableRows[0].type || '').toUpperCase() === 'VIEW',
    engine: tableRows[0].engine || '',
    rowFormat: tableRows[0].rowFormat || '',
    charset: tableRows[0].charset || '',
    collation: tableRows[0].collation || '',
    comment: tableRows[0].comment || '',
    autoIncrement: tableRows[0].autoIncrement == null ? null : Number(tableRows[0].autoIncrement),
    columns,
    indexes: [...indexMap.values()],
    checks: checkRows.map(row => ({
      name: String(row.name || ''),
      expression: String(row.expression || ''),
      enforced: String(row.enforced || 'YES').toUpperCase() !== 'NO',
    })),
    foreignKeys: [...foreignMap.values()],
  }
}

/** 读取表结构 */
async function tableStructure(connectionId, database, table) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }
  try {
    const structure = await fetchTableStructure(entry.connection, database, table)
    return { ok: true, structure }
  } catch (error) {
    return fail(error)
  }
}

const DESIGN_INTEGER_TYPES = new Set([
  'tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint',
])
const DESIGN_NUMERIC_TYPES = new Set([
  ...DESIGN_INTEGER_TYPES, 'decimal', 'numeric', 'float', 'double', 'real', 'bit',
])
const DESIGN_STRING_TYPES = new Set([
  'char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set',
])
const DESIGN_TYPES = new Set([
  ...DESIGN_NUMERIC_TYPES, ...DESIGN_STRING_TYPES,
  'binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob',
  'date', 'datetime', 'timestamp', 'time', 'year', 'json', 'boolean', 'bool',
])
const DESIGN_FK_ACTIONS = new Set(['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION'])

function designString(value) {
  return "'" + String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "''") + "'"
}

function designIdent(value) {
  return '`' + String(value).replace(/`/g, '``') + '`'
}

function designName(value, label) {
  const name = String(value ?? '').trim()
  if (!name) throw new Error(`${label}名称不能为空`)
  if (name.length > 64) throw new Error(`${label}名称不能超过 64 个字符`)
  return name
}

function designIntText(value, min, max, label) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) throw new Error(`${label}必须是数字`)
  const number = Number(text)
  if (number < min || number > max) throw new Error(`${label}必须在 ${min}-${max} 之间`)
  return String(number)
}

function designColumnType(column) {
  const type = String(column.dataType || '').toLowerCase()
  if (!DESIGN_TYPES.has(type)) throw new Error(`字段 ${column.name || ''} 的类型 ${type || '(空)'} 不支持`)
  const length = String(column.length ?? '').trim()
  let sql = type

  if (type === 'enum' || type === 'set') {
    const values = Array.isArray(column.values) ? column.values : []
    if (!values.length) throw new Error(`字段 ${column.name} 至少需要一个枚举值`)
    sql += '(' + values.map(value => designString(value)).join(', ') + ')'
  } else if (type === 'decimal' || type === 'numeric') {
    if (!/^\d{1,2}(,\d{1,2})?$/.test(length)) throw new Error(`字段 ${column.name} 的精度格式应为 10 或 10,2`)
    const [precisionText, scaleText] = length.split(',')
    const precision = Number(precisionText)
    const scale = scaleText === undefined ? 0 : Number(scaleText)
    if (precision < 1 || precision > 65 || scale < 0 || scale > 30 || scale > precision) {
      throw new Error(`字段 ${column.name} 的精度或小数位不合法`)
    }
    sql += `(${length})`
  } else if (['char', 'varchar', 'binary', 'varbinary'].includes(type)) {
    const max = type === 'char' || type === 'binary' ? 255 : 65535
    sql += `(${designIntText(length, 1, max, '长度')})`
  } else if (type === 'bit') {
    sql += `(${designIntText(length, 1, 64, '长度')})`
  } else if (['timestamp', 'datetime', 'time'].includes(type)) {
    if (length) sql += `(${designIntText(length, 0, 6, '小数秒精度')})`
  } else if (DESIGN_INTEGER_TYPES.has(type) || ['float', 'double', 'real'].includes(type)) {
    if (length) {
      if (!/^\d{1,3}(,\d{1,3})?$/.test(length)) throw new Error(`字段 ${column.name} 的显示长度格式不正确`)
      sql += `(${length})`
    }
  }

  if (column.unsigned) {
    if (!DESIGN_NUMERIC_TYPES.has(type)) throw new Error(`字段 ${column.name} 不是数值类型，不能设置 unsigned`)
    sql += ' unsigned'
  }
  return sql
}

function designColumnCharset(column, type) {
  if (!DESIGN_STRING_TYPES.has(type)) return ''
  const parts = []
  if (column.characterSet) {
    if (!/^[A-Za-z0-9_]+$/.test(column.characterSet)) throw new Error(`字段 ${column.name} 的字符集不合法`)
    parts.push(`CHARACTER SET ${column.characterSet}`)
  }
  if (column.collation) {
    if (!/^[A-Za-z0-9_]+$/.test(column.collation)) throw new Error(`字段 ${column.name} 的排序规则不合法`)
    parts.push(`COLLATE ${column.collation}`)
  }
  return parts.join(' ')
}

function designColumnDefault(column, type) {
  const mode = column.defaultMode
  if (column.autoIncrement && mode !== 'none') {
    throw new Error(`字段 ${column.name} 是自增字段，不能同时设置默认值`)
  }
  if (mode === 'none') return ''
  if (mode === 'null') {
    if (!column.nullable) throw new Error(`字段 ${column.name} 不允许 NULL，不能设置默认 NULL`)
    return ' DEFAULT NULL'
  }
  const text = String(column.defaultValue ?? '').trim()
  if (mode === 'expression') {
    if (/^NULL$/i.test(text)) {
      if (!column.nullable) throw new Error(`字段 ${column.name} 不允许 NULL，不能设置默认 NULL`)
      return ' DEFAULT NULL'
    }
    if (!/^(CURRENT_TIMESTAMP(?:\(\d+\))?|CURRENT_DATE|CURRENT_TIME|\d+(?:\.\d+)?)$/i.test(text)) {
      throw new Error(`字段 ${column.name} 的默认值表达式不支持`)
    }
    if (/^CURRENT_/i.test(text) && !['timestamp', 'datetime', 'date', 'time'].includes(type)) {
      throw new Error(`字段 ${column.name} 不是时间类型，不能使用时间默认表达式`)
    }
    if (/^\d/.test(text) && !DESIGN_NUMERIC_TYPES.has(type)) {
      throw new Error(`字段 ${column.name} 不是数值类型，默认值表达式应使用值模式`)
    }
    return ` DEFAULT ${text}`
  }
  if ((DESIGN_NUMERIC_TYPES.has(type) || type === 'boolean' || type === 'bool') && /^-?\d+(?:\.\d+)?$/.test(text.trim())) {
    return ` DEFAULT ${text.trim()}`
  }
  return ` DEFAULT ${designString(text)}`
}

function designColumnDefinition(column) {
  const type = designColumnType(column)
  if (column.generated) {
    if (column.autoIncrement) throw new Error(`生成列 ${column.name} 不能自增`)
    if (column.onUpdate) throw new Error(`生成列 ${column.name} 不能设置 ON UPDATE`)
    if (column.defaultMode && column.defaultMode !== 'none') {
      throw new Error(`生成列 ${column.name} 不能设置默认值`)
    }
    const expression = String(column.generationExpression || '').trim()
    if (!expression) throw new Error(`生成列 ${column.name} 需要填写表达式`)
    const parts = [
      designIdent(column.name),
      type,
      'GENERATED ALWAYS',
      `AS (${expression})`,
      column.generatedKind === 'stored' ? 'STORED' : 'VIRTUAL',
      column.nullable ? 'NULL' : 'NOT NULL',
    ]
    if (column.comment) parts.push(`COMMENT ${designString(column.comment)}`)
    return parts.join(' ')
  }
  if (column.autoIncrement) {
    if (!DESIGN_INTEGER_TYPES.has(String(column.dataType || '').toLowerCase())) {
      throw new Error(`字段 ${column.name} 不是整数类型，不能自增`)
    }
    if (column.nullable) throw new Error(`自增字段 ${column.name} 不能允许 NULL`)
  }
  if (column.onUpdate && !['timestamp', 'datetime'].includes(String(column.dataType || '').toLowerCase())) {
    throw new Error(`字段 ${column.name} 不是时间类型，不能设置 ON UPDATE`)
  }

  const parts = [designIdent(column.name), type]
  const charset = designColumnCharset(column, String(column.dataType || '').toLowerCase())
  if (charset) parts.push(charset)
  parts.push(column.nullable ? 'NULL' : 'NOT NULL')
  const defaultValue = designColumnDefault(column, String(column.dataType || '').toLowerCase())
  if (defaultValue) parts.push(defaultValue.trim())
  if (column.autoIncrement) parts.push('AUTO_INCREMENT')
  if (column.onUpdate) {
    const precision = ['timestamp', 'datetime'].includes(String(column.dataType || '').toLowerCase()) && column.length
      ? `(${column.length})`
      : ''
    parts.push(`ON UPDATE CURRENT_TIMESTAMP${precision}`)
  }
  if (column.comment) parts.push(`COMMENT ${designString(column.comment)}`)
  return parts.join(' ')
}

function parseEnumValues(columnType) {
  const inner = String(columnType || '')
  const start = inner.indexOf('(')
  const end = inner.lastIndexOf(')')
  if (start < 0 || end <= start) return []
  const body = inner.slice(start + 1, end)
  const values = []
  const pattern = /'((?:[^']|'')*)'/g
  let match
  while ((match = pattern.exec(body))) values.push(match[1].replace(/''/g, "'"))
  return values
}

function normalizeDesignColumn(column) {
  const data = column || {}
  const dataType = String(data.dataType || '').toLowerCase()
  let defaultMode = ['none', 'null', 'value', 'expression'].includes(data.defaultMode)
    ? data.defaultMode
    : 'none'
  let defaultValue = String(data.defaultValue ?? '')
  if (defaultMode === 'expression' && /^-?\d+(?:\.\d+)?$/.test(defaultValue.trim())) {
    defaultMode = 'value'
    defaultValue = defaultValue.trim()
  }
  return {
    originalName: data.originalName ? designName(data.originalName, '原字段') : null,
    name: designName(data.name, '字段'),
    dataType,
    length: String(data.length ?? '').trim(),
    values: Array.isArray(data.values) ? data.values.map(value => String(value)) : [],
    unsigned: Boolean(data.unsigned),
    nullable: Boolean(data.nullable),
    defaultMode,
    defaultValue,
    autoIncrement: Boolean(data.autoIncrement),
    onUpdate: Boolean(data.onUpdate),
    comment: String(data.comment ?? ''),
    characterSet: data.characterSet ? String(data.characterSet) : null,
    collation: data.collation ? String(data.collation) : null,
    generated: Boolean(data.generated),
    generatedKind: data.generatedKind === 'stored' ? 'stored' : 'virtual',
    generationExpression: String(data.generationExpression ?? '').trim(),
  }
}

function normalizeDesignPayload(payload) {
  const options = payload || {}
  const isNew = Boolean(options.isNew)
  const database = designName(options.database, '数据库')
  const table = designName(options.table, '表')
  const originalTable = isNew ? null : designName(options.originalTable, '原表')
  const charset = String(options.charset || '').trim()
  const collation = String(options.collation || '').trim()
  if (charset && !/^[A-Za-z0-9_]+$/.test(charset)) throw new Error('表字符集不合法')
  if (collation && !/^[A-Za-z0-9_]+$/.test(collation)) throw new Error('表排序规则不合法')
  if (collation && !charset) throw new Error('指定表排序规则时必须同时指定字符集')
  const engine = String(options.engine || '').trim()
  if (engine && !DESIGN_ENGINES.has(engine.toLowerCase())) throw new Error(`不支持的存储引擎 ${engine}`)
  const rowFormat = String(options.rowFormat || '').trim().toUpperCase()
  if (rowFormat && !DESIGN_ROW_FORMATS.has(rowFormat)) throw new Error(`不支持的行格式 ${rowFormat}`)
  const columns = (Array.isArray(options.columns) ? options.columns : []).map(normalizeDesignColumn)
  if (!columns.length) throw new Error('至少需要一个字段')
  if (columns.length > 500) throw new Error('单次最多设计 500 个字段')

  const nameSet = new Set()
  for (const column of columns) {
    const key = column.name.toLowerCase()
    if (nameSet.has(key)) throw new Error(`字段 ${column.name} 重复`)
    nameSet.add(key)
  }

  const byName = new Map(columns.map(column => [column.name.toLowerCase(), column]))
  const primaryKey = []
  const primarySet = new Set()
  for (const value of Array.isArray(options.primaryKey) ? options.primaryKey : []) {
    const name = String(value ?? '').trim()
    if (!name) continue
    const column = byName.get(name.toLowerCase())
    if (!column) throw new Error(`主键字段 ${name} 不存在`)
    if (primarySet.has(name.toLowerCase())) continue
    primarySet.add(name.toLowerCase())
    primaryKey.push(column.name)
  }
  for (const name of primaryKey) {
    const column = byName.get(name.toLowerCase())
    if (column && column.nullable) throw new Error(`主键字段 ${name} 必须为 NOT NULL`)
  }

  const indexNames = new Set()
  const indexes = (Array.isArray(options.indexes) ? options.indexes : []).map(index => {
    const name = designName(index && index.name, '索引')
    if (name.toLowerCase() === 'primary') throw new Error('普通索引名称不能使用 PRIMARY')
    if (indexNames.has(name.toLowerCase())) throw new Error(`索引 ${name} 重复`)
    indexNames.add(name.toLowerCase())
    const columnsOfIndex = []
    for (const value of Array.isArray(index.columns) ? index.columns : []) {
      const columnName = String(value ?? '').trim()
      if (!columnName) continue
      const column = byName.get(columnName.toLowerCase())
      if (!column) throw new Error(`索引 ${name} 的字段 ${columnName} 不存在`)
      columnsOfIndex.push(column.name)
    }
    if (!columnsOfIndex.length) throw new Error(`索引 ${name} 至少需要一个字段`)

    const kindText = String((index && index.kind) || '').toLowerCase()
    const kind = kindText === 'fulltext' || kindText === 'spatial' ? kindText : 'normal'
    const usingText = String((index && index.using) || '').toUpperCase()
    const using = kind === 'normal' && (usingText === 'HASH' || usingText === 'BTREE') ? usingText : ''
    const rawPrefixes = Array.isArray(index && index.prefixes) ? index.prefixes : []
    const prefixes = columnsOfIndex.map((columnName, position) => {
      if (kind !== 'normal') return null
      const value = Number(rawPrefixes[position])
      if (!Number.isFinite(value) || value <= 0) return null
      const rounded = Math.floor(value)
      if (rounded > 3072) throw new Error(`索引 ${name} 的前缀长度不能超过 3072`)
      const column = byName.get(columnName.toLowerCase())
      if (column && DESIGN_INTEGER_TYPES.has(column.dataType)) {
        throw new Error(`索引 ${name} 的整数字段 ${columnName} 不需要前缀长度`)
      }
      return rounded
    })
    if (kind === 'spatial') {
      for (const columnName of columnsOfIndex) {
        const column = byName.get(columnName.toLowerCase())
        if (column && column.nullable) throw new Error(`空间索引 ${name} 的字段 ${columnName} 必须为 NOT NULL`)
      }
    }
    return {
      originalName: index.originalName ? designName(index.originalName, '原索引') : null,
      name,
      unique: kind === 'normal' ? Boolean(index.unique) : false,
      kind,
      using,
      columns: columnsOfIndex,
      prefixes,
    }
  })

  const foreignKeyNames = new Set()
  const foreignKeys = Array.isArray(options.foreignKeys) ? options.foreignKeys.map(foreign => {
    const name = designName(foreign && foreign.name, '外键')
    if (foreignKeyNames.has(name.toLowerCase())) throw new Error(`外键 ${name} 重复`)
    foreignKeyNames.add(name.toLowerCase())
    const refDatabase = designName(foreign && foreign.refDatabase ? foreign.refDatabase : database, '引用数据库')
    const refTable = designName(foreign && foreign.refTable, '引用表')
    const localColumns = []
    for (const value of Array.isArray(foreign && foreign.columns) ? foreign.columns : []) {
      const columnName = String(value ?? '').trim()
      if (!columnName) continue
      const column = byName.get(columnName.toLowerCase())
      if (!column) throw new Error(`外键 ${name} 的字段 ${columnName} 不存在`)
      localColumns.push(column.name)
    }
    const refColumns = (Array.isArray(foreign && foreign.refColumns) ? foreign.refColumns : []).map(value => (
      designName(value, '引用字段')
    ))
    if (!localColumns.length) throw new Error(`外键 ${name} 至少需要一个字段`)
    if (localColumns.length !== refColumns.length) throw new Error(`外键 ${name} 的本地字段和引用字段数量不一致`)
    const action = (value, label) => {
      const text = String(value || 'RESTRICT').trim().toUpperCase().replace(/\s+/g, ' ')
      if (!DESIGN_FK_ACTIONS.has(text)) throw new Error(`外键 ${name} 的${label}动作 ${value} 不受支持`)
      return text
    }
    return {
      originalName: foreign && foreign.originalName ? designName(foreign.originalName, '原外键') : null,
      name,
      columns: localColumns,
      refDatabase,
      refTable,
      refColumns,
      onUpdate: action(foreign && foreign.onUpdate, '更新'),
      onDelete: action(foreign && foreign.onDelete, '删除'),
    }
  }) : (isNew ? [] : null)

  const checkNames = new Set()
  const checks = (Array.isArray(options.checks) ? options.checks : []).map(check => {
    const name = designName(check && check.name, 'CHECK 约束')
    if (checkNames.has(name.toLowerCase())) throw new Error(`CHECK 约束 ${name} 重复`)
    checkNames.add(name.toLowerCase())
    const expression = String((check && check.expression) || '').trim()
    if (!expression) throw new Error(`CHECK 约束 ${name} 需要填写表达式`)
    if (expression.length > 4000) throw new Error(`CHECK 约束 ${name} 的表达式过长`)
    if (expression.includes(';')) throw new Error(`CHECK 约束 ${name} 的表达式不能包含分号`)
    return {
      originalName: check && check.originalName ? designName(check.originalName, '原 CHECK 约束') : null,
      name,
      expression,
      enforced: check && check.enforced === false ? false : true,
    }
  })

  const autoColumns = columns.filter(column => column.autoIncrement)
  if (autoColumns.length > 1) throw new Error('一张表只能有一个自增字段')
  for (const column of autoColumns) {
    if (!DESIGN_INTEGER_TYPES.has(column.dataType)) throw new Error(`字段 ${column.name} 不是整数类型，不能自增`)
    if (column.nullable) throw new Error(`自增字段 ${column.name} 不能允许 NULL`)
    const inPrimary = primaryKey.some(name => name.toLowerCase() === column.name.toLowerCase())
    const inIndex = indexes.some(index => index.columns.some(name => name.toLowerCase() === column.name.toLowerCase()))
    if (!inPrimary && !inIndex) throw new Error(`自增字段 ${column.name} 必须属于主键或索引`)
  }

  return {
    isNew,
    database,
    table,
    originalTable,
    columns,
    primaryKey,
    indexes,
    foreignKeys,
    engine: engine || '',
    rowFormat: rowFormat || '',
    checks,
    charset: charset || null,
    collation: collation || null,
    comment: String(options.comment ?? ''),
    originalColumns: (Array.isArray(options.originalColumns) ? options.originalColumns : []).map(value => String(value)),
    originalIndexes: (Array.isArray(options.originalIndexes) ? options.originalIndexes : []).map(value => String(value)),
    originalStructure: options.originalStructure || null,
  }
}

function currentDesignColumn(column) {
  const type = String(column.dataType || '').toLowerCase()
  const columnType = String(column.columnType || '')
  const match = /\(([^)]*)\)/.exec(columnType)
  const values = type === 'enum' || type === 'set' ? parseEnumValues(columnType) : []
  // MySQL 5.7/8.0.12 会返回 int(11) 这类显示宽度，与设计器里的空长度等价，不能当成类型变更
  const length = type === 'enum' || type === 'set' || DESIGN_INTEGER_TYPES.has(type)
    ? ''
    : match ? match[1].replace(/\s+/g, '') : ''
  let defaultMode = 'none'
  let defaultValue = ''
  if (column.defaultValue !== null && column.defaultValue !== undefined) {
    defaultValue = String(column.defaultValue)
    defaultMode = /^(CURRENT_TIMESTAMP(?:\(\d+\))?|CURRENT_DATE|CURRENT_TIME|NULL)$/i.test(defaultValue.trim())
      ? 'expression'
      : 'value'
  }
  return {
    name: column.name,
    dataType: type,
    length,
    values,
    unsigned: /\bunsigned\b/i.test(columnType),
    nullable: Boolean(column.nullable),
    defaultMode,
    defaultValue,
    autoIncrement: Boolean(column.autoIncrement),
    onUpdate: Boolean(column.onUpdate),
    comment: column.comment || '',
    characterSet: column.characterSet || null,
    collation: column.collation || null,
    generated: Boolean(column.generated),
    generatedKind: /\bstored\b/i.test(String(column.extra || '')) ? 'stored' : 'virtual',
    generationExpression: String(column.generationExpression || ''),
  }
}

function designSignature(column) {
  return JSON.stringify({
    dataType: column.dataType,
    length: column.length,
    values: column.values,
    unsigned: column.unsigned,
    nullable: column.nullable,
    defaultMode: column.defaultMode,
    defaultValue: column.defaultValue,
    autoIncrement: column.autoIncrement,
    onUpdate: column.onUpdate,
    comment: column.comment,
    characterSet: column.characterSet,
    collation: column.collation,
    generated: Boolean(column.generated),
    generatedKind: column.generatedKind || 'virtual',
    generationExpression: column.generationExpression || '',
  })
}

function indexWillDisappear(index, droppedNames) {
  return index.columns.length > 0 && index.columns.every(column => droppedNames.has(column.name.toLowerCase()))
}

/** 生成 KEY 定义：支持前缀长度、FULLTEXT / SPATIAL、USING BTREE|HASH */
function designIndexDefinition(index) {
  const columns = index.columns.map((name, position) => {
    const prefix = index.prefixes ? index.prefixes[position] : null
    return prefix ? `${designIdent(name)}(${prefix})` : designIdent(name)
  }).join(', ')
  const kind = index.kind === 'fulltext' ? 'FULLTEXT ' : index.kind === 'spatial' ? 'SPATIAL ' : ''
  const unique = !kind && index.unique ? 'UNIQUE ' : ''
  const using = index.using ? ` USING ${index.using}` : ''
  return `${kind}${unique}KEY ${designIdent(index.name)} (${columns})${using}`
}

function designCheckDefinition(check) {
  return `CONSTRAINT ${designIdent(check.name)} CHECK (${check.expression})${check.enforced ? '' : ' NOT ENFORCED'}`
}

function designForeignKeyDefinition(foreign) {
  return `CONSTRAINT ${designIdent(foreign.name)} FOREIGN KEY (${foreign.columns.map(designIdent).join(', ')}) REFERENCES ${designIdent(foreign.refDatabase)}.${designIdent(foreign.refTable)} (${foreign.refColumns.map(designIdent).join(', ')}) ON DELETE ${foreign.onDelete} ON UPDATE ${foreign.onUpdate}`
}

function designForeignKeySignature(foreign) {
  return JSON.stringify({
    columns: foreign.columns.map(column => column.toLowerCase()),
    refDatabase: String(foreign.refDatabase || '').toLowerCase(),
    refTable: String(foreign.refTable || '').toLowerCase(),
    refColumns: foreign.refColumns.map(column => column.toLowerCase()),
    onUpdate: String(foreign.onUpdate || 'RESTRICT').toUpperCase(),
    onDelete: String(foreign.onDelete || 'RESTRICT').toUpperCase(),
  })
}

function buildAlterPlan(current, payload, extraWarnings = []) {
  const warnings = [...extraWarnings]
  const warn = message => { if (!warnings.includes(message)) warnings.push(message) }
  const dropIndexClauses = []
  const dropPrimaryClauses = []
  const dropColumnClauses = []
  const addColumnClauses = []
  const changeColumnClauses = []
  const addPrimaryClauses = []
  const addIndexClauses = []
  const dropForeignClauses = []
  const addForeignClauses = []
  const dropCheckClauses = []
  const addCheckClauses = []
  const tailClauses = []
  const dropIndexes = new Set()
  const addIndexes = []
  const currentColumns = new Map(current.columns.map(column => [column.name.toLowerCase(), column]))
  const targetOriginal = new Set(payload.columns.filter(column => column.originalName).map(column => column.originalName.toLowerCase()))
  const droppedColumns = current.columns.filter(column => !targetOriginal.has(column.name.toLowerCase()))
  const droppedNames = new Set(droppedColumns.map(column => column.name.toLowerCase()))
  const changedOriginals = new Set()

  for (const column of payload.columns) {
    if (column.originalName) {
      const original = currentColumns.get(column.originalName.toLowerCase())
      if (!original) throw new Error(`原字段 ${column.originalName} 不存在`)
      const previous = currentDesignColumn(original)
      if (column.generated || previous.generated) {
        if (!column.generated || !previous.generated) throw new Error(`生成列 ${original.name} 不能转换为普通列或反向转换`)
        if (original.name.toLowerCase() !== column.name.toLowerCase()) throw new Error(`生成列 ${original.name} 不支持重命名`)
        if (designSignature(previous) === designSignature(column)) continue
        // 生成列表达式不支持 MODIFY，改为 DROP + ADD；生成列本身不存数据，不会丢数据
        designColumnDefinition(column)
        changedOriginals.add(original.name.toLowerCase())
        dropColumnClauses.push(`DROP COLUMN ${designIdent(original.name)}`)
        addColumnClauses.push(`ADD COLUMN ${designColumnDefinition(column)}`)
        warn(`生成列 ${original.name} 的表达式或类型已变化，将先删除再重建，列顺序会移到末尾`)
        continue
      }
      const changed = original.name !== column.name || designSignature(previous) !== designSignature(column)
      if (!changed) continue
      designColumnDefinition(column)
      changedOriginals.add(original.name.toLowerCase())
      changeColumnClauses.push(`CHANGE COLUMN ${designIdent(original.name)} ${designColumnDefinition(column)}`)
      if (previous.dataType !== column.dataType || previous.length !== column.length) warn(`字段 ${column.name} 的类型变更可能导致数据截断或失败`)
      if (previous.nullable && !column.nullable) warn(`字段 ${column.name} 改为 NOT NULL，存在 NULL 值时将失败`)
    } else {
      if (currentColumns.has(column.name.toLowerCase())) throw new Error(`字段 ${column.name} 已存在`)
      designColumnDefinition(column)
      addColumnClauses.push(`ADD COLUMN ${designColumnDefinition(column)}`)
    }
  }

  for (const column of droppedColumns) {
    dropColumnClauses.push(`DROP COLUMN ${designIdent(column.name)}`)
    droppedNames.add(column.name.toLowerCase())
    warn(`将删除字段 ${column.name}，字段数据不可恢复`)
  }

  const currentPrimary = current.indexes.find(index => index.primary)?.columns.map(column => column.name) ?? []
  const primaryChanged = currentPrimary.map(name => name.toLowerCase()).join('\u0000')
    !== payload.primaryKey.map(name => name.toLowerCase()).join('\u0000')
  if (primaryChanged) {
    if (currentPrimary.length) {
      dropPrimaryClauses.push('DROP PRIMARY KEY')
      warn('将移除当前主键')
    }
    if (payload.primaryKey.length) {
      addPrimaryClauses.push(`ADD PRIMARY KEY (${payload.primaryKey.map(designIdent).join(', ')})`)
    }
  }

  const currentIndexes = new Map(
    current.indexes.filter(index => !index.primary).map(index => [index.name.toLowerCase(), index]),
  )
  const referencedIndexes = new Set(payload.indexes.filter(index => index.originalName).map(index => index.originalName.toLowerCase()))

  for (const index of payload.indexes) {
    if (index.originalName) {
      const previous = currentIndexes.get(index.originalName.toLowerCase())
      if (!previous) throw new Error(`原索引 ${index.originalName} 不存在`)
      const previousColumns = previous.columns.map(column => column.name.toLowerCase()).join('\u0000')
      const nextColumns = index.columns.map(column => column.toLowerCase()).join('\u0000')
      const previousKind = String(previous.type || 'BTREE').toUpperCase()
      const nextKind = index.kind === 'fulltext'
        ? 'FULLTEXT'
        : index.kind === 'spatial' ? 'SPATIAL' : (index.using || 'BTREE')
      const previousPrefixes = previous.columns.map(column => (column.subPart == null ? '' : String(column.subPart))).join('\u0000')
      const nextPrefixes = index.columns.map((_, position) => {
        const value = index.prefixes ? index.prefixes[position] : null
        return value == null ? '' : String(value)
      }).join('\u0000')
      const changed = previous.name.toLowerCase() !== index.name.toLowerCase()
        || Boolean(previous.unique) !== Boolean(index.unique)
        || previousColumns !== nextColumns
        || previousKind !== nextKind
        || previousPrefixes !== nextPrefixes
      if (!changed) continue
      if (previous.columns.some(column => column.subPart != null) && !nextPrefixes.replace(/\u0000/g, '')) {
        warn(`索引 ${previous.name} 重建后会丢失前缀长度`)
      }
      if (!indexWillDisappear(previous, droppedNames)) {
        dropIndexes.add(previous.name.toLowerCase())
        dropIndexClauses.push(`DROP INDEX ${designIdent(previous.name)}`)
      }
      addIndexes.push(index)
    } else {
      if (currentIndexes.has(index.name.toLowerCase())) throw new Error(`索引 ${index.name} 已存在`)
      addIndexes.push(index)
    }
  }

  for (const [name, index] of currentIndexes) {
    if (referencedIndexes.has(name)) continue
    if (indexWillDisappear(index, droppedNames)) continue
    if (dropIndexes.has(name)) continue
    dropIndexClauses.push(`DROP INDEX ${designIdent(index.name)}`)
    warn(`将删除索引 ${index.name}`)
  }

  for (const index of addIndexes) {
    addIndexClauses.push(`ADD ${designIndexDefinition(index)}`)
  }

  const nextEngine = String(payload.engine || '')
  if (nextEngine && nextEngine.toLowerCase() !== String(current.engine || '').toLowerCase()) {
    tailClauses.push(`ENGINE = ${nextEngine}`)
    warn(`存储引擎改为 ${nextEngine}，会重建表并可能耗时较长`)
  }

  const nextRowFormat = String(payload.rowFormat || '').toUpperCase()
  if (nextRowFormat && nextRowFormat !== String(current.rowFormat || '').toUpperCase()) {
    tailClauses.push(`ROW_FORMAT = ${nextRowFormat}`)
    warn('行格式变更会重建表')
  }

  const currentChecks = new Map((current.checks || []).map(item => [String(item.name).toLowerCase(), item]))
  const droppedCheckNames = new Set()
  for (const [key, item] of currentChecks) {
    const next = payload.checks.find(check => (
      (check.originalName || check.name).toLowerCase() === key
    ))
    if (!next) {
      dropCheckClauses.push(`DROP CHECK ${designIdent(item.name)}`)
      warn(`将删除 CHECK 约束 ${item.name}`)
      continue
    }
    const same = next.name.toLowerCase() === key
      && next.expression.replace(/\s+/g, ' ').trim() === String(item.expression || '').replace(/\s+/g, ' ').trim()
      && Boolean(next.enforced) === Boolean(item.enforced)
    if (!same) {
      dropCheckClauses.push(`DROP CHECK ${designIdent(item.name)}`)
      droppedCheckNames.add(key)
    }
  }
  for (const check of payload.checks) {
    const original = (check.originalName || '').toLowerCase()
    if (original && currentChecks.has(original) && !droppedCheckNames.has(original)) continue
    if (!original && currentChecks.has(check.name.toLowerCase())) {
      throw new Error(`CHECK 约束 ${check.name} 已存在`)
    }
    addCheckClauses.push(`ADD ${designCheckDefinition(check)}`)
    warn(`将添加 CHECK 约束 ${check.name}`)
  }

  if (String(payload.comment || '') !== String(current.comment || '')) {
    tailClauses.push(`COMMENT = ${designString(payload.comment || '')}`)
  }

  const nextCharset = String(payload.charset || '')
  const nextCollation = String(payload.collation || '')
  const charsetChanged = nextCharset.toLowerCase() !== String(current.charset || '').toLowerCase()
  const collationChanged = nextCollation.toLowerCase() !== String(current.collation || '').toLowerCase()
  const tableOptionParts = []
  if (charsetChanged && nextCharset) tableOptionParts.push(`DEFAULT CHARACTER SET ${nextCharset}`)
  if ((charsetChanged || collationChanged) && nextCollation) tableOptionParts.push(`COLLATE ${nextCollation}`)
  if (tableOptionParts.length) {
    tailClauses.push(tableOptionParts.join(' '))
    warn('表默认字符集/排序规则只影响新建字段，已有字段不会自动转换')
  }

  const droppedForeignNames = new Set()
  if (payload.foreignKeys === null) {
    for (const foreign of current.foreignKeys || []) {
      if (foreign.columns.some(column => droppedNames.has(column.toLowerCase()))) {
        warn(`外键 ${foreign.name} 依赖被删除的字段，可能需要先移除外键`)
      }
      if (foreign.columns.some(column => changedOriginals.has(column.toLowerCase()))) {
        warn(`外键 ${foreign.name} 依赖正在修改的字段，执行可能失败`)
      }
    }
  } else {
    const currentForeignKeys = new Map((current.foreignKeys || []).map(foreign => [foreign.name.toLowerCase(), foreign]))
    const payloadOriginals = new Set()
    for (const foreign of payload.foreignKeys) {
      if (!foreign.originalName) continue
      const key = foreign.originalName.toLowerCase()
      if (payloadOriginals.has(key)) throw new Error(`原外键 ${foreign.originalName} 重复`)
      payloadOriginals.add(key)
    }

    const dropForeign = foreign => {
      const key = foreign.name.toLowerCase()
      if (droppedForeignNames.has(key)) return
      droppedForeignNames.add(key)
      dropForeignClauses.push(`DROP FOREIGN KEY ${designIdent(foreign.name)}`)
    }
    const affectedColumns = foreign => foreign.columns.some(column => (
      droppedNames.has(column.toLowerCase()) || changedOriginals.has(column.toLowerCase())
    ))
    const foreignForAdd = foreign => {
      if (payload.table === payload.originalTable) return foreign
      if (String(foreign.refDatabase || '').toLowerCase() !== payload.database.toLowerCase()) return foreign
      if (String(foreign.refTable || '').toLowerCase() !== payload.originalTable.toLowerCase()) return foreign
      return { ...foreign, refTable: payload.table }
    }

    for (const foreign of current.foreignKeys || []) {
      const key = foreign.name.toLowerCase()
      if (affectedColumns(foreign)) {
        dropForeign(foreign)
        warn(`外键 ${foreign.name} 依赖被删除或修改的字段，将先移除外键`)
      } else if (!payloadOriginals.has(key)) {
        dropForeign(foreign)
        warn(`将移除外键 ${foreign.name}`)
      }
    }

    for (const foreign of payload.foreignKeys) {
      const key = foreign.originalName ? foreign.originalName.toLowerCase() : ''
      const previous = key ? currentForeignKeys.get(key) : null
      if (key && !previous) throw new Error(`原外键 ${foreign.originalName} 不存在`)
      if (!previous) {
        const collision = currentForeignKeys.get(foreign.name.toLowerCase())
        if (collision && !droppedForeignNames.has(collision.name.toLowerCase())) {
          throw new Error(`外键 ${foreign.name} 已存在`)
        }
        addForeignClauses.push(`ADD ${designForeignKeyDefinition(foreignForAdd(foreign))}`)
        warn(`将添加外键 ${foreign.name}`)
        continue
      }
      const changed = previous.name.toLowerCase() !== foreign.name.toLowerCase()
        || designForeignKeySignature(previous) !== designForeignKeySignature(foreign)
        || affectedColumns(previous)
      if (!changed) continue
      dropForeign(previous)
      addForeignClauses.push(`ADD ${designForeignKeyDefinition(foreignForAdd(foreign))}`)
      warn(`将更新外键 ${foreign.name}`)
    }
  }

  // 外键仍在使用的最左前缀索引不能删除，MySQL 会直接拒绝 DROP INDEX
  if (dropIndexClauses.length && (current.foreignKeys || []).length) {
    const survivingForeignKeys = (current.foreignKeys || [])
      .filter(foreign => !droppedForeignNames.has(foreign.name.toLowerCase()))
    const keptClauses = []
    for (const clause of dropIndexClauses) {
      const match = /^DROP INDEX `(.+)`$/.exec(clause)
      const indexName = match ? match[1].replace(/``/g, '`') : ''
      const index = indexName ? currentIndexes.get(indexName.toLowerCase()) : null
      const needed = Boolean(index) && survivingForeignKeys.some(foreign => {
        const keys = foreign.columns.map(column => column.toLowerCase())
        const columns = index.columns.map(column => column.name.toLowerCase())
        return keys.every((column, position) => columns[position] === column)
      })
      if (needed) {
        warn(`索引 ${indexName} 仍被外键使用，已保留`)
        continue
      }
      keptClauses.push(clause)
    }
    dropIndexClauses.length = 0
    dropIndexClauses.push(...keptClauses)
  }

  if (payload.table !== payload.originalTable) {
    tailClauses.push(`RENAME TO ${designIdent(payload.database)}.${designIdent(payload.table)}`)
    warn(`表将重命名为 ${payload.table}`)
  }

  const clauses = [
    ...dropCheckClauses,
    ...dropIndexClauses,
    ...dropPrimaryClauses,
    ...dropColumnClauses,
    ...addColumnClauses,
    ...changeColumnClauses,
    ...addPrimaryClauses,
    ...addIndexClauses,
    ...addCheckClauses,
    ...tailClauses,
  ]

  /**
   * 外键必须单独分两步：
   * 1) 同名的 DROP + ADD 放在一条 ALTER 里会报 Duplicate foreign key constraint name；
   * 2) 先删索引再删外键会报 needed in a foreign key constraint。
   * 因此顺序固定为「先删外键 → 其他变更 → 再加外键」。
   */
  const statements = []
  if (dropForeignClauses.length) {
    statements.push(
      `ALTER TABLE ${designIdent(payload.database)}.${designIdent(payload.originalTable)} ${dropForeignClauses.join(', ')};`,
    )
  }
  if (clauses.length) {
    statements.push(
      `ALTER TABLE ${designIdent(payload.database)}.${designIdent(payload.originalTable)} ${clauses.join(', ')};`,
    )
  }
  if (addForeignClauses.length) {
    statements.push(
      `ALTER TABLE ${designIdent(payload.database)}.${designIdent(payload.table)} ${addForeignClauses.join(', ')};`,
    )
  }
  return {
    isNew: false,
    statements,
    warnings,
    targetTable: payload.table,
    originalTable: payload.originalTable,
    renamed: payload.table !== payload.originalTable,
  }
}

function buildCreatePlan(payload, extraWarnings = []) {
  const definitions = payload.columns.map(column => designColumnDefinition(column))
  if (payload.primaryKey.length) {
    definitions.push(`PRIMARY KEY (${payload.primaryKey.map(designIdent).join(', ')})`)
  }
  for (const index of payload.indexes) {
    definitions.push(designIndexDefinition(index))
  }
  for (const check of payload.checks || []) {
    definitions.push(designCheckDefinition(check))
  }
  for (const foreign of payload.foreignKeys || []) {
    definitions.push(designForeignKeyDefinition(foreign))
  }
  const engine = payload.engine ? `ENGINE=${payload.engine}` : 'ENGINE=InnoDB'
  const charset = payload.charset ? ` DEFAULT CHARACTER SET ${payload.charset}` : ''
  const collation = payload.collation ? ` COLLATE ${payload.collation}` : ''
  const rowFormat = payload.rowFormat && payload.rowFormat !== 'DEFAULT' ? ` ROW_FORMAT=${payload.rowFormat}` : ''
  const comment = payload.comment ? ` COMMENT=${designString(payload.comment)}` : ''
  const statement = `CREATE TABLE ${designIdent(payload.database)}.${designIdent(payload.table)} (\n  ${definitions.join(',\n  ')}\n) ${engine}${charset}${collation}${rowFormat}${comment};`
  return {
    isNew: true,
    statements: [statement],
    warnings: [...extraWarnings],
    targetTable: payload.table,
    originalTable: null,
    renamed: false,
  }
}

function designStructureSignature(structure) {
  return JSON.stringify({
    engine: structure.engine || '',
    rowFormat: structure.rowFormat || '',
    charset: structure.charset || '',
    collation: structure.collation || '',
    comment: structure.comment || '',
    isView: Boolean(structure.isView),
    columns: (structure.columns || []).map(column => ({
      name: column.name,
      dataType: column.dataType,
      columnType: column.columnType,
      nullable: Boolean(column.nullable),
      defaultValue: normalizeValue(column.defaultValue),
      extra: column.extra || '',
      comment: column.comment || '',
      position: column.position,
      characterSet: column.characterSet || null,
      collation: column.collation || null,
      generationExpression: column.generationExpression || '',
    })),
    indexes: (structure.indexes || []).map(index => ({
      name: index.name,
      primary: Boolean(index.primary),
      unique: Boolean(index.unique),
      type: index.type || '',
      columns: (index.columns || []).map(column => ({
        name: column.name,
        subPart: column.subPart == null ? null : Number(column.subPart),
      })),
    })),
    checks: (structure.checks || []).map(check => ({
      name: check.name,
      expression: String(check.expression || ''),
      enforced: Boolean(check.enforced),
    })),
    foreignKeys: (structure.foreignKeys || []).map(foreign => ({
      name: foreign.name,
      columns: foreign.columns,
      refDatabase: foreign.refDatabase,
      refTable: foreign.refTable,
      refColumns: foreign.refColumns,
      onUpdate: foreign.onUpdate,
      onDelete: foreign.onDelete,
    })),
  })
}

/** 比较外键类型时忽略整数显示宽度这类无意义差异 */
function normalizeTypeForCompare(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/(tinyint|smallint|mediumint|int|bigint)\(\d+\)/g, '$1')
}

async function validateDesignForeignKeys(connection, payload) {
  const warnings = []
  if (!payload.foreignKeys || !payload.foreignKeys.length) return warnings
  for (const foreign of payload.foreignKeys) {
    const selfReference = foreign.refDatabase.toLowerCase() === payload.database.toLowerCase()
      && foreign.refTable.toLowerCase() === payload.table.toLowerCase()

    const [constraintRows] = await connection.query(
      `SELECT TABLE_NAME AS tableName
       FROM information_schema.TABLE_CONSTRAINTS
       WHERE CONSTRAINT_SCHEMA = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'`,
      [payload.database, foreign.name],
    )
    const ownTable = String(payload.originalTable || payload.table)
    const conflict = constraintRows.find(row => String(row.tableName || '') !== ownTable)
    if (conflict) {
      throw new Error(`外键名称 ${foreign.name} 已被表 ${conflict.tableName} 使用，同一数据库内需唯一`)
    }

    if (payload.isNew && selfReference) {
      const columns = new Set(payload.columns.map(column => column.name.toLowerCase()))
      for (const column of foreign.refColumns) {
        if (!columns.has(column.toLowerCase())) {
          throw new Error(`外键 ${foreign.name} 引用的字段 ${payload.table}.${column} 不存在`)
        }
      }
      continue
    }

    const [tableRows] = await connection.query(
      `SELECT TABLE_TYPE AS type
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [foreign.refDatabase, foreign.refTable],
    )
    if (!tableRows.length) throw new Error(`外键 ${foreign.name} 引用的表 ${foreign.refDatabase}.${foreign.refTable} 不存在`)
    if (String(tableRows[0].type || '').toUpperCase() !== 'BASE TABLE') {
      throw new Error(`外键 ${foreign.name} 不能引用视图 ${foreign.refDatabase}.${foreign.refTable}`)
    }

    const [columnRows] = await connection.query(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS columnType
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [foreign.refDatabase, foreign.refTable],
    )
    const refColumns = new Map(columnRows.map(row => [String(row.name || '').toLowerCase(), row]))
    for (const column of foreign.refColumns) {
      if (!refColumns.has(column.toLowerCase())) {
        throw new Error(`外键 ${foreign.name} 引用的字段 ${foreign.refTable}.${column} 不存在`)
      }
    }

    // 类型兼容性预检：类型不一致时 MySQL 会拒绝创建外键
    const selfTable = foreign.refDatabase.toLowerCase() === payload.database.toLowerCase()
      && foreign.refTable.toLowerCase() === (payload.originalTable || payload.table).toLowerCase()
    for (let index = 0; index < foreign.columns.length; index += 1) {
      const localColumn = payload.columns.find(column => column.name.toLowerCase() === foreign.columns[index].toLowerCase())
      if (!localColumn) continue
      const localType = normalizeTypeForCompare(designColumnType(localColumn))
      const refRow = refColumns.get(foreign.refColumns[index].toLowerCase())
      const refType = selfTable
        ? localType
        : normalizeTypeForCompare(refRow && refRow.columnType)
      if (!refType) continue
      if (localType !== refType) {
        warnings.push(
          `外键 ${foreign.name} 的字段 ${localColumn.name}（${localType}）与引用字段 ${foreign.refTable}.${foreign.refColumns[index]}（${refType}）类型不一致，创建可能失败`,
        )
      }
    }
  }

  // 索引兼容性预检：本地字段需要是某个索引的最左前缀，否则 MySQL 会自动建索引
  const indexCandidates = [
    ...(payload.primaryKey.length ? [{ columns: payload.primaryKey, name: 'PRIMARY' }] : []),
    ...payload.indexes.map(index => ({ columns: index.columns, name: index.name })),
  ]
  for (const foreign of payload.foreignKeys) {
    const keys = foreign.columns.map(column => String(column).toLowerCase())
    const covered = indexCandidates.some(candidate => {
      const columns = candidate.columns.map(column => String(column).toLowerCase())
      return keys.every((column, position) => columns[position] === column)
    })
    if (!covered) {
      warnings.push(`外键 ${foreign.name} 的字段没有对应索引，MySQL 会自动创建一个索引`)
    }
  }
  return warnings
}

/** CHECK 约束需要 8.0.16+，低版本会静默忽略，这里直接拒绝 */
async function assertCheckSupport(connection) {
  const [rows] = await connection.query('SELECT VERSION() AS version')
  const version = String((rows[0] && rows[0].version) || '')
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const supported = (major === CHECK_CONSTRAINT_MIN.major && minor === CHECK_CONSTRAINT_MIN.minor && patch >= CHECK_CONSTRAINT_MIN.patch)
    || (major === CHECK_CONSTRAINT_MIN.major && minor > CHECK_CONSTRAINT_MIN.minor)
    || major > CHECK_CONSTRAINT_MIN.major
  if (!supported) throw new Error(`CHECK 约束需要 MySQL 8.0.16 及以上，当前为 ${version}`)
}

async function buildTableDesignPlan(connection, payload) {
  const normalized = normalizeDesignPayload(payload)
  if ((normalized.checks || []).length) await assertCheckSupport(connection)
  if (normalized.isNew) {
    const foreignWarnings = await validateDesignForeignKeys(connection, normalized)
    return buildCreatePlan(normalized, foreignWarnings)
  }
  const current = await fetchTableStructure(connection, normalized.database, normalized.originalTable)
  if (current.isView) throw new Error('视图不支持修改结构')
  if (!normalized.originalStructure) throw new Error('缺少原始表结构信息，请重新打开设计器')
  if (designStructureSignature(normalized.originalStructure) !== designStructureSignature(current)) {
    throw new Error('表结构已变化，请重新打开设计器后再提交')
  }

  const foreignWarnings = await validateDesignForeignKeys(connection, normalized)
  return buildAlterPlan(current, normalized, foreignWarnings)
}

/**
 * 表结构变更的一次性令牌：必须先预览拿到令牌，apply 时校验内容一致且在有效期内。
 * 这样即使渲染层被注入，也无法跳过预览直接执行 DDL。
 */
const designTickets = new Map()
const DESIGN_TICKET_TTL = 10 * 60 * 1000

function designTicketHash(payload) {
  // applyToken 与 requestId 都是执行期的控制字段，不参与内容哈希
  const { applyToken, requestId, ...rest } = payload || {}
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex')
}

function purgeDesignTickets() {
  const now = Date.now()
  for (const [token, item] of designTickets) {
    if (now - item.createdAt > DESIGN_TICKET_TTL) designTickets.delete(token)
  }
}

async function tableDesignPreview(payload) {
  const options = payload || {}
  const entry = entries.get(options.connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  try {
    const plan = await buildTableDesignPlan(entry.connection, payload)
    if (!plan.statements.length) {
      return { ok: true, ...plan, sql: '' }
    }
    purgeDesignTickets()
    const applyToken = 'ddl-' + crypto.randomBytes(9).toString('hex')
    designTickets.set(applyToken, {
      hash: designTicketHash(payload),
      statements: plan.statements.join('\n'),
      createdAt: Date.now(),
    })
    return {
      ok: true,
      ...plan,
      sql: plan.statements.join('\n'),
      applyToken,
    }
  } catch (error) {
    return fail(error)
  }
}

async function tableDesignApply(payload, op = {}) {
  const options = payload || {}
  const task = taskContext(op)
  const entry = entries.get(options.connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.transaction) return { ok: false, error: '当前连接有未提交事务，表结构变更会隐式提交事务，请先提交或回滚' }

  // 必须由预览发放的令牌，且变更内容与预览完全一致
  purgeDesignTickets()
  const token = String(options.applyToken || '')
  const ticket = designTickets.get(token)
  if (!ticket) return { ok: false, error: '表结构变更需先预览确认，请重新预览后再执行' }
  if (ticket.hash !== designTicketHash(options)) {
    return { ok: false, error: '变更内容与预览不一致，请重新预览确认' }
  }
  designTickets.delete(token)

  let session = null
  try {
    session = await openSession(entry.profile, entry.password, false, entry.sshPassword, entry.timeout)
    const plan = await buildTableDesignPlan(session.connection, payload)
    // 预览之后表结构可能已被其他会话修改，语句不一致时要求重新预览
    if (plan.statements.join('\n') !== ticket.statements) {
      return { ok: false, error: '表结构在预览后已发生变化，请重新预览确认' }
    }
    const results = []
    const total = plan.statements.length
    task.setCancel(() => { void killQueryThread(entry, session.connection.threadId) })
    task.report({ phase: 'executing', current: 0, total, sql: '' })
    for (let index = 0; index < total; index += 1) {
      const sql = plan.statements[index]
      if (task.signal.cancelled) {
        // DDL 无法回滚，已执行的语句会保留，结果里如实返回
        return {
          ...plan,
          results,
          sql: plan.statements.join('\n'),
          ok: false,
          canceled: true,
          error: `已取消：前 ${results.length} 条语句已执行且无法回滚，请检查表结构`,
        }
      }
      task.report({ phase: 'executing', current: index + 1, total, sql: sql.slice(0, 120) })
      try {
        await session.connection.query(sql)
        results.push({ sql, ok: true })
      } catch (error) {
        if (task.signal.cancelled) {
          return {
            ...plan,
            results,
            sql: plan.statements.join('\n'),
            ok: false,
            canceled: true,
            error: `已取消：前 ${results.length} 条语句已执行且无法回滚，请检查表结构`,
          }
        }
        results.push({ sql, ok: false, error: errorMessage(error), detail: (error && (error.sqlMessage || error.message)) || '' })
        return { ...fail(error), ...plan, results, sql: plan.statements.join('\n') }
      }
    }
    entry.tableMetaCache.delete(`${payload.database}.${plan.targetTable}`)
    if (plan.originalTable) entry.tableMetaCache.delete(`${payload.database}.${plan.originalTable}`)
    return { ok: true, ...plan, results, sql: plan.statements.join('\n') }
  } catch (error) {
    return fail(error)
  } finally {
    if (session) {
      try { await session.connection.end() } catch { /* ignore */ }
      try { session.ssh && session.ssh.end() } catch { /* ignore */ }
    }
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

function isGeneratedColumn(column) {
  return /(VIRTUAL|STORED) GENERATED/i.test(column && column.extra ? String(column.extra) : '')
}

function validCellValue(cell) {
  if (!cell || typeof cell !== 'object') return false
  if (cell.kind === 'null' || cell.kind === 'default') return true
  if (cell.kind !== 'value') return false
  return typeof cell.value === 'string' || typeof cell.value === 'number'
}

class TableCommitConflict extends Error {
  constructor(conflicts) {
    super('记录已被其他会话修改')
    this.code = 'CONFLICT'
    this.conflicts = conflicts
  }
}

/** 提交表数据：独立连接 + 事务 + 原始值核对 */
async function tableCommit(payload) {
  const options = payload || {}
  const { connectionId, database, table } = options
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (!database || !table) return { ok: false, error: '缺少数据库或表名' }
  if (entry.transaction) return { ok: false, error: '当前连接有未提交事务，请先提交或回滚后再提交表格修改' }

  const updates = Array.isArray(options.updates) ? options.updates : []
  const deletes = Array.isArray(options.deletes) ? options.deletes : []
  const inserts = Array.isArray(options.inserts) ? options.inserts : []
  const total = updates.length + deletes.length + inserts.length
  if (!total) return { ok: false, error: '没有需要提交的修改' }
  if (total > 500) return { ok: false, error: '单次最多提交 500 行，请分批提交' }

  const started = Date.now()
  let session = null
  let commitStarted = false

  try {
    session = await openSession(entry.profile, entry.password, false, entry.sshPassword, entry.timeout)
    const meta = await fetchTableMeta(session.connection, database, table)
    if (!meta.editable) return { ok: false, error: meta.readOnlyReason || '该表为只读' }
    if (!meta.identifier || !meta.identifier.columns.length) {
      return { ok: false, error: '没有可靠的行标识，无法提交' }
    }
    // MyISAM 等非事务引擎：逐条语句自动提交，失败时已执行的修改无法回滚
    const transactional = meta.transactional !== false

    const columnMap = new Map(meta.columns.map(column => [column.name, column]))
    const allowed = new Set(columnMap.keys())
    const from = `${quoteIdent(database)}.${quoteIdent(table)}`
    const whereSql = meta.identifier.columns.map(column => `${quoteIdent(column)} <=> ?`).join(' AND ')
    const results = { updated: 0, deleted: 0, inserted: 0 }

    const identifierValues = original => {
      const values = []
      for (const column of meta.identifier.columns) {
        if (!Object.prototype.hasOwnProperty.call(original || {}, column)) {
          throw new Error(`缺少行标识列 ${column}`)
        }
        values.push(original[column] ?? null)
      }
      return values
    }

    const conflictsOf = (row, original) => {
      const conflicts = []
      for (const [column, value] of Object.entries(original || {})) {
        if (!allowed.has(column)) continue
        if (!sameCellValue(normalizeValue(row[column]), value)) conflicts.push(column)
      }
      return conflicts
    }

    const lockRow = async (values, rowKey) => {
      const [rows] = await session.connection.query(
        `SELECT * FROM ${from} WHERE ${whereSql}${transactional ? ' FOR UPDATE' : ''}`,
        values,
      )
      if (rows.length !== 1) throw new TableCommitConflict([{ rowKey, columns: [] }])
      return rows[0]
    }

    if (transactional) await session.connection.beginTransaction()
    try {
      // 先删除，再更新，最后新增，避免唯一键被同批次占用
      for (const item of deletes) {
        const original = item && item.original
        if (!original) throw new Error('删除行缺少原始数据')
        const values = identifierValues(original)
        const rowKey = JSON.stringify(values)
        const row = await lockRow(values, rowKey)
        const conflicts = conflictsOf(row, original)
        if (conflicts.length) throw new TableCommitConflict([{ rowKey, columns: conflicts }])

        const [result] = await session.connection.query(`DELETE FROM ${from} WHERE ${whereSql}`, values)
        if (result.affectedRows !== 1) throw new TableCommitConflict([{ rowKey, columns: [] }])
        results.deleted += 1
      }

      for (const item of updates) {
        const original = item && item.original
        const changes = item && item.changes
        if (!original || !changes) throw new Error('更新行缺少原始数据')
        const values = identifierValues(original)
        const rowKey = JSON.stringify(values)
        const row = await lockRow(values, rowKey)
        const conflicts = conflictsOf(row, original)
        if (conflicts.length) throw new TableCommitConflict([{ rowKey, columns: conflicts }])

        const setParts = []
        const setValues = []
        for (const [column, cell] of Object.entries(changes)) {
          const metaColumn = columnMap.get(column)
          if (!metaColumn) throw new Error(`未知字段 ${column}`)
          if (isGeneratedColumn(metaColumn)) throw new Error(`字段 ${column} 为生成列，不能修改`)
          if (!validCellValue(cell)) throw new Error(`字段 ${column} 的值无效`)

          if (cell.kind === 'null') {
            setParts.push(`${quoteIdent(column)} = NULL`)
          } else if (cell.kind === 'default') {
            setParts.push(`${quoteIdent(column)} = DEFAULT`)
          } else {
            setParts.push(`${quoteIdent(column)} = ?`)
            setValues.push(cell.value)
          }
        }
        if (!setParts.length) continue

        await session.connection.query(
          `UPDATE ${from} SET ${setParts.join(', ')} WHERE ${whereSql}`,
          [...setValues, ...values],
        )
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
          if (isGeneratedColumn(metaColumn)) throw new Error(`字段 ${column} 为生成列，不能写入`)
          if (!validCellValue(cell)) throw new Error(`字段 ${column} 的值无效`)
          if (cell.kind === 'default') continue

          columns.push(quoteIdent(column))
          if (cell.kind === 'null') {
            placeholders.push('NULL')
          } else {
            placeholders.push('?')
            params.push(cell.value)
          }
        }

        const sql = columns.length
          ? `INSERT INTO ${from} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`
          : `INSERT INTO ${from} () VALUES ()`
        await session.connection.query(sql, params)
        results.inserted += 1
      }

      if (transactional) {
        commitStarted = true
        await session.connection.commit()
      }
      return { ok: true, ...results, elapsed: `${Date.now() - started} ms` }
    } catch (error) {
      if (transactional) {
        try { await session.connection.rollback() } catch { /* ignore */ }
      }

      const applied = results.updated + results.deleted + results.inserted
      if (!transactional && applied > 0) {
        const reason = error instanceof TableCommitConflict || error.code === 'CONFLICT'
          ? '记录已被其他会话修改或删除'
          : errorMessage(error)
        return {
          ok: false,
          code: 'PARTIAL',
          error: `${reason}；${meta.engine || '当前'} 存储引擎不支持事务，已执行的 ${applied} 行修改无法回滚，请刷新核对数据`,
          elapsed: `${Date.now() - started} ms`,
        }
      }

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
  } finally {
    if (session) {
      try { await session.connection.end() } catch { /* ignore */ }
      try { session.ssh && session.ssh.end() } catch { /* ignore */ }
    }
  }
}

/** 列出可访问的数据库（排除系统库） */
async function fetchDatabases(connection) {
  const [rows] = await connection.query('SHOW DATABASES')
  return rows
    .map(row => String(Object.values(row)[0] ?? ''))
    .filter(name => name && !SYSTEM_DATABASES.has(name.toLowerCase()))
}

/** 按需读取某个库的对象分组 */
async function listObjects(connectionId, database) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (!database) return { ok: false, error: '请先指定数据库' }
  try {
    const objects = await fetchObjects(entry.connection, database)
    return { ok: true, database, objects }
  } catch (error) {
    return fail(error)
  }
}

/** 重新读取数据库列表 */
async function listDatabases(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  try {
    return { ok: true, databases: await fetchDatabases(entry.connection) }
  } catch (error) {
    return fail(error)
  }
}

/** 读取服务端可用字符集、排序规则及服务器默认值 */
async function characterSets(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  try {
    const [charsetRows] = await entry.connection.query('SHOW CHARACTER SET')
    const [collationRows] = await entry.connection.query('SHOW COLLATION')
    const [serverRows] = await entry.connection.query(
      'SELECT @@character_set_server AS charset, @@collation_server AS collation',
    )
    const charsets = charsetRows.map(row => ({
      name: String(row.Charset || row.charset || ''),
      defaultCollation: String(
        row['Default collation'] || row['Default Collation']
        || row['default collation'] || row['default Collation']
        || row.defaultCollation || row.Default || '',
      ),
      description: String(row.Description || row.description || ''),
      maxLength: Number(row.Maxlen || row.maxlen || 0) || 0,
    })).filter(item => item.name)
    const collations = collationRows.map(row => ({
      name: String(row.Collation || row.collation || ''),
      charset: String(row.Charset || row.charset || ''),
      isDefault: String(row.Default || row.default || '').toLowerCase() === 'yes',
    })).filter(item => item.name && item.charset)
    const server = serverRows[0] || {}
    return {
      ok: true,
      server: {
        charset: String(server.charset || server.Charset || server.character_set_server || ''),
        collation: String(server.collation || server.Collation || server.collation_server || ''),
      },
      charsets,
      collations,
    }
  } catch (error) {
    return fail(error)
  }
}

/**
 * 按冲突策略构造批量导入 SQL：
 * - insert：撞唯一键直接报错（默认，行为与旧版一致）
 * - ignore：INSERT IGNORE 跳过冲突行
 * - upsert：ON DUPLICATE KEY UPDATE 用新值覆盖冲突行
 * 抽成纯函数便于单元测试。
 */
const IMPORT_CONFLICT_MODES = new Set(['insert', 'ignore', 'upsert'])

function buildImportStatement(mode, qualifiedTable, columnsSql, placeholders, targetNames) {
  const valuesSql = batch => `INSERT${mode === 'ignore' ? ' IGNORE' : ''} INTO ${qualifiedTable} (${columnsSql}) VALUES ${batch.map(() => `(${placeholders})`).join(', ')}`
  if (mode !== 'upsert') return valuesSql
  const updates = targetNames.map(name => `${designIdent(name)} = VALUES(${designIdent(name)})`).join(', ')
  return batch => `${valuesSql(batch)} ON DUPLICATE KEY UPDATE ${updates}`
}

async function tableImport(payload, op = {}) {
  const options = payload || {}
  const entry = entries.get(options.connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.active) return { ok: false, error: '当前连接正在执行查询，请稍候' }
  if (entry.transaction) return { ok: false, error: '当前连接有未提交事务，请先提交或回滚' }

  const task = taskContext(op)
  let session = null
  let started = Date.now()
  try {
    const database = designName(options.database, '数据库')
    const table = designName(options.table, '表')
    entry.tableMetaCache.delete(database + '.' + table)
    const meta = await cachedTableMeta(entry, database, table)
    if (meta.type !== 'table') throw new Error('视图不支持导入数据')
    if (String(meta.engine || '').toLowerCase() !== 'innodb') {
      throw new Error('数据导入需要 InnoDB 引擎，以保证失败时整体回滚')
    }
    const allowed = new Map(meta.columns
      .filter(column => !/(VIRTUAL|STORED) GENERATED/i.test(String(column.extra || '')))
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
    const requestedBatch = Math.min(Math.max(Number(options.batchSize) || 400, 1), 1000)
    const placeholderLimit = Math.max(1, Math.floor(60000 / targets.length))
    const batchSize = Math.min(requestedBatch, placeholderLimit)
    const conflictMode = IMPORT_CONFLICT_MODES.has(options.conflictMode) ? options.conflictMode : 'insert'
    const columnsSql = targets.map(target => designIdent(target.name)).join(', ')
    const placeholders = targets.map(() => '?').join(', ')
    const importSql = buildImportStatement(
      conflictMode,
      `${designIdent(database)}.${designIdent(table)}`,
      columnsSql,
      placeholders,
      targets.map(target => target.name),
    )

    session = await openSession(
      { ...entry.profile, database },
      entry.password,
      false,
      entry.sshPassword,
      entry.timeout,
    )
    await session.connection.beginTransaction()
    // 取消时在数据库侧终止正在执行的批量 INSERT，随后回滚整个事务
    task.setCancel(() => { void killQueryThread(entry, session.connection.threadId) })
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
      const sql = importSql(batch)
      task.check('导入已取消')
      try {
        await session.connection.query(sql, values)
      } catch (error) {
        if (task.signal.cancelled) throw cancelledError('导入已取消')
        throw new Error(`第 ${batchStart} 行附近导入失败：${error.message}`)
      }
      inserted += batch.length
      dataRows += batch.length
      batchStart = dataRows + 1
      batch = []
      task.report({ phase: 'writing', rows: readRows, inserted, mode: conflictMode })
    }

    for await (const row of importSource.readImportRows(filePath, { format, delimiter })) {
      if (!headerSkipped) {
        headerSkipped = true
        continue
      }
      const values = targets.map(target => {
        const raw = target.index < row.length ? row[target.index] : ''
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
    await session.connection.commit()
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
    if (session) {
      try { await session.connection.rollback() } catch { /* ignore */ }
    }
    if (error && error.cancelled) return { ok: false, canceled: true, error: '导入已取消，事务已回滚' }
    return fail(error)
  } finally {
    if (session) {
      try { await session.connection.end() } catch { /* ignore */ }
      try { session.ssh && session.ssh.end() } catch { /* ignore */ }
    }
  }
}

async function tableConvertCharsetPlan(entry, payload) {
  const options = payload || {}
  const database = designName(options.database, '数据库')
  const table = designName(options.table, '表')
  const charset = String(options.charset || '').trim()
  const collation = String(options.collation || '').trim()
  if (!charset) throw new Error('请选择目标字符集')
  if (!/^[A-Za-z0-9_]+$/.test(charset)) throw new Error('目标字符集不合法')
  if (collation && !/^[A-Za-z0-9_]+$/.test(collation)) throw new Error('目标排序规则不合法')
  if (entry.active) throw new Error('当前连接正在执行查询，请稍候')
  if (entry.transaction) throw new Error('当前连接有未提交事务，请先提交或回滚')

  const [rows] = await entry.connection.query(
    `SELECT t.TABLE_TYPE AS type, t.ENGINE AS engine, t.TABLE_ROWS AS estimatedRows,
            t.TABLE_COLLATION AS currentCollation, c.CHARACTER_SET_NAME AS currentCharset
     FROM information_schema.TABLES t
     LEFT JOIN information_schema.COLLATIONS c ON c.COLLATION_NAME = t.TABLE_COLLATION
     WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?`,
    [database, table],
  )
  if (!rows.length) throw new Error(`表 ${database}.${table} 不存在`)
  if (String(rows[0].type || '').toUpperCase() !== 'BASE TABLE') throw new Error('视图不支持转换字符集')

  const [charsetRows] = await entry.connection.query(
    'SELECT 1 FROM information_schema.CHARACTER_SETS WHERE CHARACTER_SET_NAME = ? LIMIT 1',
    [charset],
  )
  if (!charsetRows.length) throw new Error(`服务端不支持字符集 ${charset}`)
  if (collation) {
    const [collationRows] = await entry.connection.query(
      `SELECT 1 FROM information_schema.COLLATIONS
       WHERE COLLATION_NAME = ? AND CHARACTER_SET_NAME = ? LIMIT 1`,
      [collation, charset],
    )
    if (!collationRows.length) throw new Error(`排序规则 ${collation} 不属于字符集 ${charset}`)
  }

  const foreignRows = await safeRows(
    entry.connection,
    `SELECT COUNT(*) AS total
     FROM information_schema.REFERENTIAL_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = ? AND (TABLE_NAME = ? OR REFERENCED_TABLE_NAME = ?)`,
    [database, table, table],
  )

  const estimatedRows = Number(rows[0].estimatedRows) || 0
  const engine = String(rows[0].engine || '')
  const currentCharset = String(rows[0].currentCharset || '')
  const currentCollation = String(rows[0].currentCollation || '')
  const warnings = [
    'CONVERT TO CHARACTER SET 会重写所有字符型字段并重建相关索引，大表可能长时间锁表',
    'DDL 无法回滚，请先确认已有备份',
  ]
  if (estimatedRows >= 1000000) warnings.push(`表约有 ${estimatedRows.toLocaleString('en-US')} 行，转换可能持续较长时间`)
  if (!engine || engine.toLowerCase() !== 'innodb') warnings.push(`当前引擎为 ${engine || '未知'}，转换期间锁表可能更明显`)
  const foreignCount = Number(foreignRows[0] && foreignRows[0].total) || 0
  if (foreignCount) warnings.push(`表关联 ${foreignCount} 个外键，转换可能失败或需要先处理外键`)
  if (charset === currentCharset && collation === currentCollation) {
    warnings.push('目标字符集和排序规则与当前表默认值相同，仍会统一所有字符型字段')
  }

  const sql = `ALTER TABLE ${designIdent(database)}.${designIdent(table)} CONVERT TO CHARACTER SET ${charset}${collation ? ` COLLATE ${collation}` : ''};`
  return {
    database,
    table,
    charset,
    collation: collation || null,
    currentCharset,
    currentCollation,
    engine,
    estimatedRows,
    warnings,
    sql,
  }
}

async function tableConvertCharsetPreview(connectionId, payload) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  try {
    return { ok: true, ...(await tableConvertCharsetPlan(entry, payload)) }
  } catch (error) {
    return fail(error)
  }
}

async function tableConvertCharsetApply(connectionId, payload, op = {}) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const task = taskContext(op)
  let session = null
  try {
    task.report({ phase: 'preparing', hint: '正在校验字符集与外键' })
    const plan = await tableConvertCharsetPlan(entry, payload)
    task.check('字符集转换已取消')
    session = await openSession(
      { ...entry.profile, database: '' },
      entry.password,
      false,
      entry.sshPassword,
      entry.timeout,
    )
    task.setCancel(() => { void killQueryThread(entry, session.connection.threadId) })
    const started = Date.now()
    task.report({
      phase: 'executing',
      hint: '正在重建表与索引，期间可能锁表',
      estimatedRows: plan.estimatedRows,
    })
    // 进度回调里也可能触发取消，执行前再确认一次
    task.check('字符集转换已取消')
    await session.connection.query(plan.sql)
    entry.tableMetaCache.delete(plan.database + '.' + plan.table)
    return {
      ok: true,
      sql: plan.sql,
      elapsed: `${Date.now() - started} ms`,
      estimatedRows: plan.estimatedRows,
    }
  } catch (error) {
    if (task.signal.cancelled) {
      return {
        ok: false,
        canceled: true,
        error: '字符集转换已取消：MySQL 5.7 及以下可能只完成部分转换，请在表结构页核对后再重试',
      }
    }
    return fail(error)
  } finally {
    if (session) {
      try { await session.connection.end() } catch { /* ignore */ }
      try { session.ssh && session.ssh.end() } catch { /* ignore */ }
    }
  }
}

/* ── 对象管理：表 / 库 / 视图 / 例程 / 触发器 / 事件 ───────────────── */

const OBJECT_TYPES = new Set(['table', 'view', 'procedure', 'function', 'trigger', 'event'])

const OBJECT_KEYWORDS = {
  table: 'TABLE',
  view: 'VIEW',
  procedure: 'PROCEDURE',
  function: 'FUNCTION',
  trigger: 'TRIGGER',
  event: 'EVENT',
}

function objectTypeOf(value) {
  const type = String(value || '').toLowerCase()
  if (!OBJECT_TYPES.has(type)) throw new Error('不支持的对象类型')
  return type
}

/** 系统库一律禁止结构变更，避免误删 mysql / information_schema 等 */
function guardSystemDatabase(database) {
  if (SYSTEM_DATABASES.has(String(database || '').toLowerCase())) {
    throw new Error(`系统库 ${database} 不允许执行该操作`)
  }
}

/**
 * 在独立会话里顺序执行 DDL：
 * 不复用用户连接，避免隐式提交用户事务；返回逐条结果便于界面展示。
 */
async function runDdl(entry, statements, defaultDatabase = '') {
  // 带上目标库作为默认库：视图/例程定义里常用不带库名的表引用
  const session = await openSession(
    { ...entry.profile, database: defaultDatabase || '' },
    entry.password,
    // 有目标库时作为默认库连接，视图/例程里的非限定表名才能解析
    Boolean(defaultDatabase),
    entry.sshPassword,
    entry.timeout,
  )
  const results = []
  try {
    for (const sql of statements) {
      try {
        const [result] = await session.connection.query(sql)
        results.push({
          sql,
          ok: true,
          affectedRows: (result && result.affectedRows) || 0,
          warningStatus: (result && result.warningStatus) || 0,
        })
      } catch (error) {
        results.push({
          sql,
          ok: false,
          error: errorMessage(error),
          detail: (error && (error.sqlMessage || error.message)) || '',
        })
        return { ...fail(error), results, failedSql: sql }
      }
    }
    return { ok: true, results }
  } finally {
    try { await session.connection.end() } catch { /* ignore */ }
    try { if (session.ssh) session.ssh.end() } catch { /* ignore */ }
  }
}

function requireEntry(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) throw new Error('连接已断开，请重新连接')
  if (entry.active) throw new Error('当前连接正在执行查询，请稍候')
  return entry
}

/** 表级操作：drop / truncate / rename / duplicate */
async function tableAction(connectionId, payload) {
  const options = payload || {}
  const action = String(options.action || '')
  try {
    const entry = requireEntry(connectionId)
    const database = designName(options.database, '数据库')
    const table = designName(options.table, '表')
    guardSystemDatabase(database)

    if (action === 'drop') {
      const result = await runDdl(entry, [`DROP TABLE ${designIdent(database)}.${designIdent(table)}`], database)
      if (result.ok) entry.tableMetaCache.delete(database + '.' + table)
      return result
    }
    if (action === 'truncate') {
      const result = await runDdl(entry, [`TRUNCATE TABLE ${designIdent(database)}.${designIdent(table)}`], database)
      if (result.ok) entry.tableMetaCache.delete(database + '.' + table)
      return result
    }
    if (action === 'rename') {
      const next = designName(options.newName, '新表名')
      if (next.toLowerCase() === table.toLowerCase()) throw new Error('新表名与原表名相同')
      const result = await runDdl(entry, [
        `RENAME TABLE ${designIdent(database)}.${designIdent(table)} TO ${designIdent(database)}.${designIdent(next)}`,
      ], database)
      if (result.ok) {
        entry.tableMetaCache.delete(database + '.' + table)
        entry.tableMetaCache.delete(database + '.' + next)
      }
      return { ...result, table: next }
    }
    if (action === 'duplicate') {
      const next = designName(options.newName, '新表名')
      if (next.toLowerCase() === table.toLowerCase()) throw new Error('新表名与原表名相同')
      const statements = [
        `CREATE TABLE ${designIdent(database)}.${designIdent(next)} LIKE ${designIdent(database)}.${designIdent(table)}`,
      ]
      if (options.withData) {
        statements.push(
          `INSERT INTO ${designIdent(database)}.${designIdent(next)} SELECT * FROM ${designIdent(database)}.${designIdent(table)}`,
        )
      }
      const result = await runDdl(entry, statements, database)
      entry.tableMetaCache.delete(database + '.' + next)
      return { ...result, table: next, withData: Boolean(options.withData) }
    }
    throw new Error('未知的表操作')
  } catch (error) {
    return fail(error)
  }
}

async function dropDatabase(connectionId, database) {
  try {
    const entry = requireEntry(connectionId)
    const name = designName(database, '数据库')
    guardSystemDatabase(name)
    return await runDdl(entry, [`DROP DATABASE ${designIdent(name)}`])
  } catch (error) {
    return fail(error)
  }
}

async function databaseCharsetPreview(connectionId, payload) {
  try {
    const entry = requireEntry(connectionId)
    const options = payload || {}
    const database = designName(options.database, '数据库')
    const charset = String(options.charset || '').trim()
    const collation = String(options.collation || '').trim()
    if (!charset) throw new Error('请选择目标字符集')
    if (!/^[A-Za-z0-9_]+$/.test(charset)) throw new Error('目标字符集不合法')
    if (collation && !/^[A-Za-z0-9_]+$/.test(collation)) throw new Error('目标排序规则不合法')
    guardSystemDatabase(database)

    const [charsetRows] = await entry.connection.query(
      'SELECT 1 FROM information_schema.CHARACTER_SETS WHERE CHARACTER_SET_NAME = ? LIMIT 1',
      [charset],
    )
    if (!charsetRows.length) throw new Error(`服务端不支持字符集 ${charset}`)
    if (collation) {
      const [collationRows] = await entry.connection.query(
        'SELECT 1 FROM information_schema.COLLATIONS WHERE COLLATION_NAME = ? AND CHARACTER_SET_NAME = ? LIMIT 1',
        [collation, charset],
      )
      if (!collationRows.length) throw new Error(`排序规则 ${collation} 不属于字符集 ${charset}`)
    }

    const [rows] = await entry.connection.query(
      `SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
       FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
      [database],
    )
    if (!rows.length) throw new Error(`数据库 ${database} 不存在`)

    const sql = `ALTER DATABASE ${designIdent(database)} CHARACTER SET ${charset}${collation ? ` COLLATE ${collation}` : ''};`
    return {
      ok: true,
      database,
      charset,
      collation: collation || null,
      currentCharset: String(rows[0].charset || ''),
      currentCollation: String(rows[0].collation || ''),
      sql,
      warnings: [
        '只修改数据库的默认字符集，已有表和字段的字符集不会改变',
        '新建表会使用新的默认字符集，旧表需要逐表转换',
      ],
    }
  } catch (error) {
    return fail(error)
  }
}

async function databaseCharsetApply(connectionId, payload) {
  const preview = await databaseCharsetPreview(connectionId, payload)
  if (!preview.ok) return preview
  try {
    const entry = requireEntry(connectionId)
    const result = await runDdl(entry, [preview.sql], preview.database)
    return { ...result, sql: preview.sql }
  } catch (error) {
    return fail(error)
  }
}

/** 读取对象定义（SHOW CREATE ...），返回可直接编辑的建对象语句 */
async function objectDefinition(connectionId, payload) {
  try {
    const entry = requireEntry(connectionId)
    const options = payload || {}
    const type = objectTypeOf(options.type)
    const database = designName(options.database, '数据库')
    const name = designName(options.name, '对象名')
    const [rows] = await entry.connection.query(
      `SHOW CREATE ${OBJECT_KEYWORDS[type]} ${designIdent(database)}.${designIdent(name)}`,
    )
    if (!rows.length) return { ok: false, error: '对象不存在或没有查看权限' }
    const row = rows[0]
    const createKey = Object.keys(row).find(key => /^Create /i.test(key))
    if (!createKey) return { ok: false, error: '服务端未返回建对象语句' }
    const context = {}
    for (const [key, value] of Object.entries(row)) {
      if (key === createKey) continue
      if (value === null || value === undefined) continue
      context[key] = typeof value === 'string' ? value : String(value)
    }
    return { ok: true, type, database, name, sql: String(row[createKey]), context }
  } catch (error) {
    return fail(error)
  }
}

/** 视图新建 / 覆盖：只接受单条 CREATE ... VIEW 或 SELECT */
async function createView(connectionId, payload) {
  try {
    const entry = requireEntry(connectionId)
    const options = payload || {}
    const database = designName(options.database, '数据库')
    const name = designName(options.name, '视图名')
    const select = String(options.select || '').trim()
    guardSystemDatabase(database)
    if (!select) throw new Error('请填写视图的 SELECT 语句')
    if (!/^(select|with)\b/i.test(select)) throw new Error('视图定义需要以 SELECT 或 WITH 开头')
    const sql = `CREATE OR REPLACE VIEW ${designIdent(database)}.${designIdent(name)} AS ${select}`
    const result = await runDdl(entry, [sql], database)
    entry.tableMetaCache.delete(database + '.' + name)
    return { ...result, sql, name }
  } catch (error) {
    return fail(error)
  }
}

/** 新建对象只接受例程 / 触发器 / 事件；表与视图走各自的入口 */
const CREATE_OBJECT_TYPES = new Set(['procedure', 'function', 'trigger', 'event'])

/**
 * 校验新建对象的定义：类型与 CREATE 关键字必须一致，
 * 避免把改表、删库之类的语句塞进「新建过程」入口执行。
 */
function validateObjectCreate(type, sql) {
  if (!CREATE_OBJECT_TYPES.has(type)) {
    throw new Error('该类型请使用对应的新建入口（表用表设计器，视图用新建视图）')
  }
  const text = String(sql || '').trim()
  if (!text) throw new Error('定义内容为空')
  if (!/^create\b/i.test(text)) throw new Error('定义需要以 CREATE 开头')
  const keyword = OBJECT_KEYWORDS[type]
  // 允许 CREATE DEFINER = `user`@`host` PROCEDURE ... 这种带定义者的写法
  const pattern = new RegExp(`^create\\s+(?:definer\\s*=\\s*\\S+\\s+)?${keyword}\\b`, 'i')
  if (!pattern.test(text)) {
    throw new Error(`未能识别为 CREATE ${keyword} 语句，请检查对象类型与定义`)
  }
  return text
}

/** 新建例程 / 触发器 / 事件：单条 CREATE 语句，同名对象由服务端报错，不会覆盖已有定义 */
async function objectCreate(connectionId, payload) {
  try {
    const entry = requireEntry(connectionId)
    const options = payload || {}
    const type = objectTypeOf(options.type)
    const sql = validateObjectCreate(type, options.sql)
    const database = designName(options.database, '数据库')
    guardSystemDatabase(database)
    const result = await runDdl(entry, [sql], database)
    return { ...result, sql }
  } catch (error) {
    return fail(error)
  }
}

/** 保存对象定义：视图用 CREATE OR REPLACE，例程/触发器/事件先 DROP 再 CREATE */
async function objectApply(connectionId, payload) {
  try {
    const entry = requireEntry(connectionId)
    const options = payload || {}
    const type = objectTypeOf(options.type)
    const database = designName(options.database, '数据库')
    const name = designName(options.name, '对象名')
    guardSystemDatabase(database)
    let sql = String(options.sql || '').trim()
    if (!sql) throw new Error('定义内容为空')
    if (type === 'table') throw new Error('表结构请使用表设计器修改')

    if (type === 'view') {
      if (!/^create\b/i.test(sql)) throw new Error('视图定义需以 CREATE 开头')
      const isView = /^create\s+(or\s+replace\s+)?(algorithm\s*=\s*\w+\s+)?(definer\s*=\s*\S+\s+)?(sql\s+security\s+\w+\s+)?view\s+/i.test(sql)
      if (!isView) throw new Error('未能识别为 CREATE VIEW 语句，请检查定义')
      if (!/^create\s+or\s+replace\b/i.test(sql)) {
        sql = sql.replace(/^create\s+/i, 'CREATE OR REPLACE ')
      }
      const result = await runDdl(entry, [sql], database)
      entry.tableMetaCache.delete(database + '.' + name)
      return { ...result, sql }
    }

    const keyword = OBJECT_KEYWORDS[type]
    const statements = [`DROP ${keyword} IF EXISTS ${designIdent(database)}.${designIdent(name)}`, sql]
    const result = await runDdl(entry, statements, database)
    // 第一条 DROP 成功、第二条失败时对象已被删除，必须明确告知
    const partial = !result.ok && Boolean(result.results?.[0]?.ok)
    return {
      ...result,
      sql,
      partial,
      error: partial
        ? `原对象已删除，但创建失败：${result.error}。请修正定义后重新执行`
        : result.error,
    }
  } catch (error) {
    return fail(error)
  }
}

async function dropObject(connectionId, payload) {
  try {
    const entry = requireEntry(connectionId)
    const options = payload || {}
    const type = objectTypeOf(options.type)
    const database = designName(options.database, '数据库')
    const name = designName(options.name, '对象名')
    guardSystemDatabase(database)
    const result = await runDdl(entry, [
      `DROP ${OBJECT_KEYWORDS[type]} IF EXISTS ${designIdent(database)}.${designIdent(name)}`,
    ], database)
    if (result.ok) entry.tableMetaCache.delete(database + '.' + name)
    return result
  } catch (error) {
    return fail(error)
  }
}

async function test(profile, password, sshPassword, timeoutSeconds) {
  const started = Date.now()
  let session
  try {
    session = await openSession(profile, password, false, sshPassword, timeoutSeconds)
    const [rows] = await session.connection.query('SELECT VERSION() AS version')
    await session.connection.end()
    if (session.ssh) session.ssh.end()
    return { ok: true, version: rows[0] && rows[0].version ? `MySQL ${rows[0].version}` : 'MySQL', latency: Date.now() - started }
  } catch (error) {
    if (session) {
      try { await session.connection.end() } catch { /* ignore */ }
      try { session.ssh && session.ssh.end() } catch { /* ignore */ }
    }
    return fail(error)
  }
}

async function connect(id, profile, password, sshPassword, timeoutSeconds) {
  const started = Date.now()
  try {
    await disconnect(id)
    const session = await openSession(profile, password, true, sshPassword, timeoutSeconds)
    const [rows] = await session.connection.query(
      'SELECT VERSION() AS version, DATABASE() AS db, @@character_set_connection AS charset, @@collation_connection AS collation',
    )
    const version = rows[0] && rows[0].version ? `MySQL ${rows[0].version}` : 'MySQL'
    const database = (rows[0] && rows[0].db) || (profile && profile.database) || ''
    const charset = String((rows[0] && rows[0].charset) || '')
    const collation = String((rows[0] && rows[0].collation) || '')
    const entry = {
      connection: session.connection,
      ssh: session.ssh,
      database,
      profile,
      password: password || '',
      sshPassword: sshPassword || '',
      transaction: false,
      timeout: timeoutSeconds,
      active: null,
      tableMetaCache: new Map(),
    }
    entries.set(id, entry)
    const objects = database ? await fetchObjects(session.connection, database).catch(() => null) : null
    const databases = database ? [] : await fetchDatabases(session.connection).catch(() => [])
    return {
      ok: true,
      version,
      database,
      charset,
      collation,
      objects,
      tables: objects?.tables ?? [],
      databases,
      latency: Date.now() - started,
      tunnel: Boolean(session.ssh),
    }
  } catch (error) {
    return fail(error)
  }
}

/** 连接的目标信息（供 AI 写操作确认卡片展示，数据以主进程已建立的连接为准） */
function connectionTarget(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) return null
  const profile = entry.profile || {}
  return {
    name: String(profile.name || ''),
    host: String(profile.host || ''),
    port: Number(profile.port) || 3306,
    database: String(entry.database || profile.database || ''),
    tunnel: Boolean(entry.ssh),
  }
}

async function disconnect(id) {
  const entry = entries.get(id)
  if (!entry) return { ok: true }
  entries.delete(id)
  try {
    await entry.connection.end()
  } catch {
    /* 忽略关闭失败 */
  }
  try {
    if (entry.ssh) entry.ssh.end()
  } catch {
    /* 忽略关闭失败 */
  }
  return { ok: true }
}

async function closeAll() {
  const ids = [...entries.keys()]
  await Promise.all(ids.map(id => disconnect(id)))
}

function stripComments(sql) {
  return String(sql)
    .replace(/--[^\n]*/g, ' ')
    .replace(/#[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
}

/** 同步连接级事务标记，供表格提交/表设计等保护逻辑使用 */
function updateTransactionFlag(entry, sql) {
  const text = stripComments(sql)
  if (/^(start\s+transaction|begin)\b/i.test(text)) entry.transaction = true
  else if (/^rollback\s+to\b/i.test(text)) return
  else if (/^(commit|rollback)\b/i.test(text)) entry.transaction = false
  else if (/^(create|alter|drop|truncate|rename)\b/i.test(text)) entry.transaction = false
}

function isResultSet(sql) {
  return /^(select|show|describe|desc|explain|with|table|values|call|analyze)\b/i.test(stripComments(sql))
}

function isMultiResult(sql) {
  return /^call\b/i.test(stripComments(sql))
}

/** 多结果集流式读取：按结果集分批推送，总量超限即中止 */
async function runMultiResult(entry, sql, started, send) {
  const raw = entry.connection.connection
  const state = entry.active

  if (!raw || typeof raw.query !== 'function') {
    return runMultiResultBuffered(entry, sql, started, send)
  }

  let setIndex = -1
  let setCount = 0
  let buffer = []
  let total = 0
  let truncated = false
  let flushTimer = null
  let settled = false

  const flush = () => {
    if (!buffer.length || setIndex < 0) return
    send({ type: 'rows', setIndex, rows: buffer })
    buffer = []
  }

  const finish = message => {
    if (settled) return
    settled = true
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    flush()
    entry.active = null
    send(message)
  }

  try {
    const query = raw.query({ sql, rowsAsArray: true })
    state.stream = query

    query.on('fields', fields => {
      flush()
      setIndex += 1
      setCount += 1
      const columns = (fields || []).map(field => ({ name: field.name, type: typeName(field) }))
      send({ type: 'columns', setIndex, columns })
    })

    query.on('result', row => {
      if (!Array.isArray(row)) return
      buffer.push(row.map(normalizeValue))
      total += 1

      if (buffer.length >= BATCH_SIZE) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
        flush()
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null
          flush()
        }, FLUSH_MS)
      }

      if (!truncated && (total >= MAX_ROWS || setCount > MAX_SETS)) {
        truncated = true
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
        flush()
        void killThread(entry)
        try {
          if (typeof query.destroy === 'function') query.destroy()
        } catch {
          /* ignore */
        }
      }
    })

    query.on('error', error => {
      if (state.cancelled || truncated) {
        finish({ type: 'done', elapsed: Date.now() - started, total, truncated, cancelled: state.cancelled })
        return
      }
      finish({ type: 'error', ...fail(error) })
    })

    query.on('end', () => {
      finish({ type: 'done', elapsed: Date.now() - started, total, truncated, cancelled: state.cancelled })
    })

    return { ok: true, streaming: true }
  } catch (error) {
    settled = true
    entry.active = null
    return fail(error)
  }
}

/** 兜底：无法拿到底层连接时一次性读取（仍做行数截断） */
async function runMultiResultBuffered(entry, sql, started, send) {
  try {
    const [results, fields] = await entry.connection.query({ sql, rowsAsArray: true })
    const list = Array.isArray(results) ? results : [results]
    const fieldList = Array.isArray(fields) ? fields : [fields]
    const sets = []
    let total = 0
    let truncated = false

    for (let index = 0; index < list.length; index += 1) {
      if (sets.length >= MAX_SETS) {
        truncated = true
        break
      }
      const item = list[index]
      if (!Array.isArray(item)) continue
      const columns = (fieldList[index] || []).map(field => ({ name: field.name, type: typeName(field) }))
      const rows = []
      for (const row of item) {
        if (total >= MAX_ROWS) {
          truncated = true
          break
        }
        rows.push(row.map(normalizeValue))
        total += 1
      }
      sets.push({ columns, rows })
      if (truncated) break
    }

    entry.active = null
    send({ type: 'done', elapsed: Date.now() - started, total, sets, truncated })
    return { ok: true, streaming: false }
  } catch (error) {
    entry.active = null
    send({ type: 'error', ...fail(error) })
    return { ok: true, streaming: false }
  }
}

async function startQuery(payload, sender) {
  const { connectionId, requestId, sql } = payload
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.active) return { ok: false, error: '该连接还有未完成的查询，请先取消' }

  const started = Date.now()
  const send = message => {
    try {
      sender.send('db:stream', { requestId, ...message })
    } catch {
      /* 窗口已关闭 */
    }
  }

  const state = { requestId, cancelled: false, stream: null }
  entry.active = state

  if (isMultiResult(sql)) return runMultiResult(entry, sql, started, send)

  if (!isResultSet(sql)) {
    try {
      const [result] = await entry.connection.query(sql)
      entry.active = null
      updateTransactionFlag(entry, sql)
      const affectedRows = (result && result.affectedRows) || 0
      send({ type: 'done', elapsed: Date.now() - started, total: 0, affectedRows })
      return { ok: true, streaming: false }
    } catch (error) {
      entry.active = null
      send({ type: 'error', ...fail(error) })
      return { ok: true, streaming: false }
    }
  }

  let buffer = []
  let total = 0
  let truncated = false
  let flushTimer = null
  let settled = false

  const flush = () => {
    if (!buffer.length) return
    send({ type: 'rows', rows: buffer })
    buffer = []
  }

  /** 结束只上报一次：mysql2 在出错后仍会触发 end */
  const finish = message => {
    if (settled) return
    settled = true
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    flush()
    entry.active = null
    send(message)
  }

  const raw = entry.connection.connection

  // 兜底：拿不到底层连接时一次性读取，但仍分批下发
  if (!raw || typeof raw.query !== 'function') {
    try {
      const [rows, fieldDefs] = await entry.connection.query({ sql, rowsAsArray: true })
      send({ type: 'columns', columns: (fieldDefs || []).map(field => ({ name: field.name, type: typeName(field) })) })
      for (const row of rows || []) {
        if (total >= MAX_ROWS) { truncated = true; break }
        buffer.push(row.map(normalizeValue))
        total += 1
        if (buffer.length >= BATCH_SIZE) flush()
      }
      finish({ type: 'done', elapsed: Date.now() - started, total, truncated })
      return { ok: true, streaming: false }
    } catch (error) {
      finish({ type: 'error', ...fail(error) })
      return fail(error)
    }
  }

  try {
    const query = raw.query({ sql, rowsAsArray: true })
    state.stream = query

    query.on('fields', columns => {
      send({
        type: 'columns',
        columns: (columns || []).map(field => ({ name: field.name, type: typeName(field) })),
      })
    })

    query.on('result', row => {
      if (!Array.isArray(row)) return
      buffer.push(row.map(normalizeValue))
      total += 1

      if (buffer.length >= BATCH_SIZE) {
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
        flush()
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null
          flush()
        }, FLUSH_MS)
      }

      if (!truncated && total >= MAX_ROWS) {
        truncated = true
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
        flush()
        void killThread(entry)
        try {
          if (typeof query.destroy === 'function') query.destroy()
        } catch {
          /* ignore */
        }
      }
    })

    query.on('error', error => {
      if (state.cancelled || truncated) {
        finish({ type: 'done', elapsed: Date.now() - started, total, truncated, cancelled: state.cancelled })
        return
      }
      finish({ type: 'error', ...fail(error) })
    })

    query.on('end', () => {
      finish({ type: 'done', elapsed: Date.now() - started, total, truncated, cancelled: state.cancelled })
    })

    return { ok: true, streaming: true }
  } catch (error) {
    settled = true
    entry.active = null
    return fail(error)
  }
}

async function killThread(entry) {
  return killQueryThread(entry, entry.connection.threadId)
}

/** 用独立会话发送 KILL QUERY；连接已断开或权限不足时静默失败 */
async function killQueryThread(entry, threadId) {
  if (!threadId) return
  let killer = null
  try {
    killer = await openSession({ ...entry.profile, database: '' }, entry.password, false, entry.sshPassword, entry.timeout)
    try {
      await killer.connection.query('KILL QUERY ?', [threadId])
    } finally {
      await killer.connection.end()
    }
  } catch {
    /* 已结束或权限不足时忽略 */
    try {
      if (killer) await killer.connection.destroy()
    } catch {
      /* ignore */
    }
  }
}

async function cancelQuery(requestId) {
  for (const entry of entries.values()) {
    if (!entry.active || entry.active.requestId !== requestId) continue
    entry.active.cancelled = true
    const active = entry.active
    try {
      if (active.stream) active.stream.destroy()
    } catch {
      /* ignore */
    }
    await killThread(entry)
    return { ok: true }
  }
  return { ok: false, error: '查询已结束' }
}

/** AI 工具专用：执行单条只读查询，最多返回 maxRows 行，超出即停止读取 */
function runSelect(connectionId, sql, maxRows = 200) {
  const entry = entries.get(connectionId)
  if (!entry) return Promise.resolve({ ok: false, error: '连接已断开，请重新连接' })
  if (entry.active) return Promise.resolve({ ok: false, error: '该连接还有未完成的查询，请稍后再试' })
  const limit = Math.min(Math.max(Number(maxRows) || 200, 1), 500)
  const started = Date.now()
  const state = { requestId: 'ai-' + Date.now().toString(36), cancelled: false, stream: null }
  entry.active = state

  return new Promise(resolve => {
    const rows = []
    let columns = []
    let truncated = false
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      entry.active = null
      resolve(result)
    }
    const done = () => finish({
      ok: true,
      columns,
      rows,
      total: rows.length,
      truncated,
      elapsed: Date.now() - started,
    })

    const raw = entry.connection.connection
    // 兜底：拿不到底层连接时一次性读取，再按上限截断
    if (!raw || typeof raw.query !== 'function') {
      entry.connection.query({ sql, rowsAsArray: true })
        .then(([list, fields]) => {
          columns = (fields || []).map(field => ({ name: field.name, type: typeName(field) }))
          const all = Array.isArray(list) ? list : []
          truncated = all.length > limit
          for (const row of all.slice(0, limit)) rows.push(row.map(normalizeValue))
          finish({ ok: true, columns, rows, total: all.length, truncated, elapsed: Date.now() - started })
        })
        .catch(error => finish(fail(error)))
      return
    }

    try {
      const query = raw.query({ sql, rowsAsArray: true })
      state.stream = query
      query.on('fields', fields => {
        columns = (fields || []).map(field => ({ name: field.name, type: typeName(field) }))
      })
      query.on('result', row => {
        if (!Array.isArray(row)) return
        if (rows.length >= limit) {
          truncated = true
          try {
            if (typeof query.destroy === 'function') query.destroy()
          } catch {
            /* ignore */
          }
          done()
          return
        }
        rows.push(row.map(normalizeValue))
      })
      query.on('error', error => {
        if (truncated || state.cancelled) {
          done()
          return
        }
        finish(fail(error))
      })
      query.on('end', done)
    } catch (error) {
      finish(fail(error))
    }
  })
}

/**
 * AI 只读工具专用执行器：
 * - 独立会话，不污染用户的连接与会话状态
 * - START TRANSACTION READ ONLY，即使语句被绕过也无法写入
 * - MAX_EXECUTION_TIME 语句超时 + AbortSignal 数据库侧取消
 */
async function runReadonlySelect(connectionId, sql, options = {}) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }

  const limit = Math.min(Math.max(Number(options.maxRows) || 200, 1), 500)
  const timeout = Math.min(Math.max(Number(options.timeoutMs) || 15000, 1000), 60000)
  const signal = options.signal
  if (signal && signal.aborted) return { ok: false, error: '查询已取消', cancelled: true }

  let session = null
  let raw = null
  let cancelled = false
  let settled = false
  const started = Date.now()

  const stopConnection = () => {
    try {
      if (session) session.connection.destroy()
    } catch {
      /* ignore */
    }
    try {
      if (session && session.ssh) session.ssh.end()
    } catch {
      /* ignore */
    }
  }

  const onAbort = () => {
    if (settled) return
    cancelled = true
    try {
      if (raw && typeof raw.destroy === 'function') raw.destroy()
    } catch {
      /* ignore */
    }
    if (session) void killQueryThread(entry, session.connection.threadId)
    stopConnection()
  }

  if (signal) signal.addEventListener('abort', onAbort)

  try {
    session = await openSession(
      { ...entry.profile, database: '' },
      entry.password,
      false,
      entry.sshPassword,
      entry.timeout,
    )
    // 建立连接期间可能已被取消，直接收尾避免继续执行
    if (signal && signal.aborted) {
      cancelled = true
      return { ok: false, error: '查询已取消', cancelled: true }
    }
    const connection = session.connection
    // 语句级超时（毫秒）；值已做数值范围校验，可直接拼接
    try {
      await connection.query(`SET SESSION MAX_EXECUTION_TIME = ${timeout}`)
    } catch {
      /* 5.7.8 以下不支持，退化为连接超时 */
    }
    try {
      await connection.query('START TRANSACTION READ ONLY')
    } catch {
      await connection.query('START TRANSACTION')
    }

    const result = await new Promise(resolve => {
      const rows = []
      let columns = []
      let truncated = false
      let innerSettled = false
      const finish = payload => {
        if (innerSettled) return
        innerSettled = true
        settled = true
        resolve(payload)
      }
      const done = () => {
        if (cancelled) {
          finish({ ok: false, error: '查询已取消', cancelled: true })
          return
        }
        finish({
          ok: true,
          columns,
          rows,
          total: rows.length,
          truncated,
          elapsed: Date.now() - started,
          readOnly: true,
        })
      }

      raw = connection.connection
      if (!raw || typeof raw.query !== 'function') {
        connection.query({ sql, rowsAsArray: true })
          .then(([list, fields]) => {
            columns = (fields || []).map(field => ({ name: field.name, type: typeName(field) }))
            const all = Array.isArray(list) ? list : []
            truncated = all.length > limit
            for (const row of all.slice(0, limit)) rows.push(row.map(normalizeValue))
            finish({ ok: true, columns, rows, total: all.length, truncated, elapsed: Date.now() - started, readOnly: true })
          })
          .catch(error => finish(cancelled ? { ok: false, error: '查询已取消', cancelled: true } : fail(error)))
        return
      }

      try {
        const query = raw.query({ sql, rowsAsArray: true })
        query.on('fields', fields => {
          columns = (fields || []).map(field => ({ name: field.name, type: typeName(field) }))
        })
        query.on('result', row => {
          if (!Array.isArray(row)) return
          if (rows.length >= limit) {
            truncated = true
            try {
              if (typeof query.destroy === 'function') query.destroy()
            } catch {
              /* ignore */
            }
            done()
            return
          }
          rows.push(row.map(normalizeValue))
        })
        query.on('error', error => {
          if (truncated) {
            done()
            return
          }
          finish(cancelled ? { ok: false, error: '查询已取消', cancelled: true } : fail(error))
        })
        query.on('end', done)
      } catch (error) {
        finish(fail(error))
      }
    })

    // 只读事务不需要保留任何变更，直接回滚并关闭
    try {
      await connection.query('ROLLBACK')
    } catch {
      /* ignore */
    }
    return result
  } catch (error) {
    if (cancelled) return { ok: false, error: '查询已取消', cancelled: true }
    return fail(error)
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort)
    settled = true
    stopConnection()
  }
}

/** 用户确认后执行单条写操作 */
async function runWrite(connectionId, sql) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.active) return { ok: false, error: '该连接还有未完成的查询，请稍后再试' }
  const started = Date.now()
  entry.active = { requestId: 'write-' + Date.now().toString(36), cancelled: false, stream: null }
  try {
    const [result] = await entry.connection.query(sql)
    return {
      ok: true,
      affectedRows: (result && result.affectedRows) || 0,
      insertId: (result && result.insertId) || 0,
      info: (result && result.info) || '',
      elapsed: Date.now() - started,
    }
  } catch (error) {
    return fail(error)
  } finally {
    entry.active = null
  }
}

async function transaction(connectionId, action) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.active) return { ok: false, error: '有查询正在执行，请先取消' }
  const sql = action === 'begin' ? 'START TRANSACTION' : action === 'commit' ? 'COMMIT' : action === 'rollback' ? 'ROLLBACK' : ''
  if (!sql) return { ok: false, error: '未知的事务操作' }
  try {
    await entry.connection.query(sql)
    entry.transaction = action === 'begin'
    return { ok: true, transaction: entry.transaction }
  } catch (error) {
    return fail(error)
  }
}

module.exports = {
  test, connect, disconnect, closeAll, startQuery, cancelQuery, transaction, runSelect, runReadonlySelect, runWrite,
  connectionTarget,
  /** SSH 隧道能力供 Redis 驱动复用 */
  openTunnel, forwardTo,
  tableAction, dropDatabase, databaseCharsetPreview, databaseCharsetApply,
  objectDefinition, createView, objectApply, objectCreate, dropObject,
  isResultSet, isMultiResult, listObjects, listDatabases, characterSets, tableMeta, tablePage, tableStructure, tableDesignPreview, tableDesignApply, tableCommit,
  tableConvertCharsetPreview, tableConvertCharsetApply, tableImport, tableExportStream,
}

/**
 * 单元测试专用出口：只暴露纯函数（不做 IO、不依赖连接），
 * 供 test/unit 下的 DDL 生成与校验用例直接调用。
 */
module.exports.__testing = {
  designIdent, designName, designString, designColumnType, designColumnDefinition,
  normalizeDesignColumn, normalizeDesignPayload, currentDesignColumn, designSignature,
  designIndexDefinition, designCheckDefinition, designForeignKeyDefinition,
  buildCreatePlan, buildAlterPlan,
  validateObjectCreate,
}


/** 单元测试专用出口：导入语句构造是纯函数 */
module.exports.__testing.buildImportStatement = buildImportStatement


/** 单元测试专用出口 */
module.exports.__testing.buildOrderBy = buildOrderBy
