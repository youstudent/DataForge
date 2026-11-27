const net = require('node:net')
const tls = require('node:tls')
const { openTunnel, forwardTo } = require('./db.cjs')

/**
 * 轻量 Redis 客户端：只实现本应用需要的 RESP2 能力（AUTH / SELECT / 命令执行 / SCAN），
 * 不引入第三方依赖，打包体积与主进程依赖保持可控。
 */

const DEFAULT_PORT = 6379
/** 键浏览分页：单次最多返回的键数，SCAN 游标为 0 表示扫完 */
const KEY_PAGE_SIZE = 200
const SCAN_COUNT = 500
const SCAN_ROUNDS = 20
/** 键详情预览：集合类最多取多少项，字符串最多取多少字符 */
const PREVIEW_ITEMS = 100
const PREVIEW_STRING = 4096
const MAX_VALUE_CHARS = 200000
const MAX_COMMANDS = 100
const MAX_ROWS = 100000
const MAX_DATABASES = 64
/** 大键检测：MEMORY USAGE 只抽样，避免对超大集合做全量遍历 */
const MEMORY_SAMPLES = 5
/** SCAN ... TYPE 需要 Redis 6.0+（版本号 60000） */
const SCAN_TYPE_MIN_VERSION = 60000
/** 只读流：最多同时开启的流、单个流订阅的频道数、单批事件上限 */
const MAX_STREAMS = 8
const MAX_STREAM_CHANNELS = 20
const MAX_CHANNEL_CHARS = 256
const STREAM_FLUSH_MS = 120
const STREAM_BATCH_LIMIT = 500

/** id -> { client, ssh, profile, password, sshPassword, db, timeout, chain, active, version } */
const entries = new Map()
/** streamId -> { client, ssh, connectionId, timer, queue, dropped } */
const streams = new Map()

const ERROR_MESSAGES = {
  NOAUTH: '需要密码才能执行命令（NOAUTH），请检查连接配置里的密码',
  WRONGPASS: '密码错误，或 ACL 用户名不存在',
  NOPERM: '当前用户没有执行该命令的权限',
  WRONGTYPE: '键的类型与该命令不匹配，请先确认键类型',
  LOADING: 'Redis 正在加载数据，请稍后再试',
  READONLY: '当前节点是只读副本，无法执行写命令',
  MISCONF: 'Redis 持久化配置异常，已拒绝写入，请检查服务端日志',
  OOM: 'Redis 内存已满，请清理数据或调整 maxmemory 配置',
  ECONNREFUSED: '端口未开放或 Redis 服务未启动',
  ENOTFOUND: '主机地址无法解析',
  EAI_AGAIN: 'DNS 解析失败',
  ETIMEDOUT: '连接超时，请检查网络或防火墙',
  ECONNRESET: '连接被服务端重置',
}

function errorMessage(error) {
  const code = String((error && error.code) || '').toUpperCase()
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code]
  const message = (error && error.message) || ''
  if (/invalid password|wrong number of arguments for 'auth'/i.test(message)) return '密码错误，或认证参数不正确'
  if (/unknown command/i.test(message)) return '不支持的 Redis 命令'
  if (/WRONGTYPE/i.test(message)) return ERROR_MESSAGES.WRONGTYPE
  return message || '未知错误'
}

function fail(error) {
  return {
    ok: false,
    error: errorMessage(error),
    code: String((error && error.code) || ''),
    detail: (error && error.message) || '',
  }
}

function timeoutMs(seconds) {
  const value = Number(seconds)
  return Math.max(1000, Math.min(300000, Number.isFinite(value) && value > 0 ? value * 1000 : 8000))
}

function emptyObjects() {
  return { tables: [], views: [], procedures: [], functions: [], triggers: [], events: [], keys: [] }
}

/** 「0」「5」「db3」都接受；留空按 0 处理 */
function parseDbIndex(value) {
  const text = String(value ?? '').trim()
  if (!text) return { ok: true, index: 0 }
  const match = /^(?:db)?(\d{1,3})$/i.exec(text)
  if (!match) return { ok: false, error: '数据库请填写 DB 索引（例如 0 或 db3）' }
  return { ok: true, index: Number(match[1]) }
}

/* ------------------------------- RESP 协议 ------------------------------- */

function protocolError(message) {
  const error = new Error(message)
  error.code = 'EPROTO'
  return error
}

/** 按 RESP 报错文本构造错误，保留 WRONGTYPE 这类错误码 */
function replyError(line) {
  const error = new Error(line)
  const head = String(line).split(' ')[0]
  if (head) error.code = head.toUpperCase()
  return error
}

/**
 * 从 buffer 的 start 位置解析一条完整回复。
 * 数据不完整时返回 null，由调用方等待更多数据；否则返回 { value | error, offset }。
 */
function readReply(buffer, start) {
  if (start >= buffer.length) return null
  const end = buffer.indexOf('\r\n', start)
  if (end < 0) return null

  const marker = String.fromCharCode(buffer[start])
  const line = buffer.toString('utf8', start + 1, end)

  if (marker === '+') return { value: line, offset: end + 2 }
  if (marker === '-') return { error: replyError(line), offset: end + 2 }
  if (marker === ':') return { value: Number(line), offset: end + 2 }
  if (marker === '_') return { value: null, offset: end + 2 }
  if (marker === '#') return { value: line === 't', offset: end + 2 }
  if (marker === ',') return { value: Number(line), offset: end + 2 }

  if (marker === '$' || marker === '=') {
    const length = Number(line)
    if (!Number.isFinite(length)) return { error: protocolError('Redis 响应长度无效'), offset: end + 2 }
    if (length < 0) return { value: null, offset: end + 2 }
    const dataStart = end + 2
    const dataEnd = dataStart + length
    if (buffer.length < dataEnd + 2) return null
    return { value: buffer.toString('utf8', dataStart, dataEnd), offset: dataEnd + 2 }
  }

  if (marker === '*' || marker === '~' || marker === '>') {
    const count = Number(line)
    if (!Number.isFinite(count)) return { error: protocolError('Redis 响应长度无效'), offset: end + 2 }
    if (count < 0) return { value: null, offset: end + 2 }
    const items = []
    let offset = end + 2
    for (let index = 0; index < count; index += 1) {
      const item = readReply(buffer, offset)
      if (!item) return null
      offset = item.offset
      if (item.error) return { error: item.error, offset }
      items.push(item.value)
    }
    return { value: items, offset }
  }

  if (marker === '%') {
    const count = Number(line)
    if (!Number.isFinite(count)) return { error: protocolError('Redis 响应长度无效'), offset: end + 2 }
    const items = []
    let offset = end + 2
    for (let index = 0; index < count * 2; index += 1) {
      const item = readReply(buffer, offset)
      if (!item) return null
      offset = item.offset
      if (item.error) return { error: item.error, offset }
      items.push(item.value)
    }
    return { value: items, offset }
  }

  return { error: protocolError(`不支持的 Redis 响应类型「${marker}」`), offset: end + 2 }
}

function encodeCommand(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`, 'utf8')]
  for (const arg of args) {
    const text = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8')
    parts.push(Buffer.from(`$${text.length}\r\n`, 'utf8'), text, Buffer.from('\r\n', 'utf8'))
  }
  return Buffer.concat(parts)
}

class RedisConnection {
  /** onPush 用于 MONITOR / Pub/Sub 这类「没有请求也有回复」的只读流 */
  constructor(socket, onPush) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.pending = []
    this.closed = false
    this.failure = null
    this.onPush = onPush || null
    socket.on('data', chunk => this.onData(chunk))
    socket.on('error', error => this.abort(error))
    socket.on('close', () => this.abort(new Error('连接已关闭')))
  }

  onData(chunk) {
    if (this.closed) return
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    for (;;) {
      const parsed = readReply(this.buffer, 0)
      if (!parsed) return
      this.buffer = this.buffer.subarray(parsed.offset)
      const waiter = this.pending.shift()
      if (!waiter) {
        // 服务端主动推送：交给流的监听器，命令连接上则直接丢弃
        if (this.onPush) this.onPush(parsed)
        continue
      }
      clearTimeout(waiter.timer)
      if (parsed.error) waiter.reject(parsed.error)
      else waiter.resolve(parsed.value)
    }
  }

  abort(error) {
    if (this.closed) return
    this.closed = true
    this.failure = error
    for (const waiter of this.pending.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(this.failure)
    }
    try {
      this.socket.destroy()
    } catch {
      /* 忽略关闭失败 */
    }
  }

  command(args, timeout) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(this.failure || new Error('连接已关闭'))
        return
      }
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.abort(Object.assign(new Error('Redis 命令执行超时，请检查服务端是否阻塞'), { code: 'ETIMEDOUT' }))
        }, timeout),
      }
      this.pending.push(waiter)
      try {
        this.socket.write(encodeCommand(args), error => {
          if (error) this.abort(error)
        })
      } catch (error) {
        this.abort(error)
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.pending.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('连接已关闭'))
    }
    try {
      this.socket.end()
      this.socket.destroy()
    } catch {
      /* 忽略关闭失败 */
    }
  }
}

/* ------------------------------- 连接管理 ------------------------------- */

function waitForConnect(socket, secure, timeout) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener(secure ? 'secureConnect' : 'connect', onReady)
      socket.removeListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onReady = () => finish(null)
    const onError = error => finish(error)
    const timer = setTimeout(() => {
      const error = Object.assign(new Error('连接超时，请检查主机、端口与网络'), { code: 'ETIMEDOUT' })
      finish(error)
      socket.destroy()
    }, timeout)
    socket.once(secure ? 'secureConnect' : 'connect', onReady)
    socket.once('error', onError)
  })
}

/** 建立 TCP / TLS 连接（可选经 SSH 隧道），完成认证与 SELECT */
async function openConnection(profile, password, sshPassword, timeoutSeconds) {
  const config = profile || {}
  const timeout = timeoutMs(timeoutSeconds)
  const host = String(config.host || '127.0.0.1').trim() || '127.0.0.1'
  const port = Number(config.port) || DEFAULT_PORT
  const secure = Boolean(config.ssl)
  const verify = config.sslVerify !== false

  const db = parseDbIndex(config.database)
  if (!db.ok) throw new Error(db.error)

  let ssh = null
  let socket
  /** ssh2 转发流建立后不会再触发 connect 事件，只有 TLS 才需要等握手 */
  let needsHandshake = true
  try {
    if (config.ssh && config.sshHost) {
      ssh = await openTunnel(config, sshPassword, timeoutSeconds)
      const stream = await forwardTo(ssh, host, port)
      if (secure) {
        socket = tls.connect({ socket: stream, servername: host, rejectUnauthorized: verify })
      } else {
        socket = stream
        needsHandshake = false
      }
    } else if (secure) {
      socket = tls.connect({ host, port, servername: host, rejectUnauthorized: verify })
    } else {
      socket = net.connect({ host, port })
    }
  } catch (error) {
    if (ssh) {
      try { ssh.end() } catch { /* ignore */ }
    }
    throw error
  }

  try {
    if (needsHandshake) await waitForConnect(socket, secure, timeout)
  } catch (error) {
    try { socket.destroy() } catch { /* ignore */ }
    if (ssh) {
      try { ssh.end() } catch { /* ignore */ }
    }
    throw error
  }

  const client = new RedisConnection(socket)
  try {
    const username = String(config.username || '').trim()
    if (password) {
      const args = username && username.toLowerCase() !== 'default'
        ? ['AUTH', username, password]
        : ['AUTH', password]
      await client.command(args, timeout)
    }
    if (db.index > 0) await client.command(['SELECT', db.index], timeout)
    return { client, ssh, db: db.index, timeout }
  } catch (error) {
    client.close()
    if (ssh) {
      try { ssh.end() } catch { /* ignore */ }
    }
    throw error
  }
}

/** "7.2.4" -> 70204，用于判断服务端是否支持 SCAN ... TYPE 等特性 */
function parseVersionNumber(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? '').trim())
  if (!match) return 0
  return Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3])
}

async function serverVersion(client, timeout) {
  try {
    const info = await client.command(['INFO', 'server'], timeout)
    const match = /redis_version:([^\r\n]+)/.exec(String(info || ''))
    if (match) {
      const text = match[1].trim()
      return { label: `Redis ${text}`, number: parseVersionNumber(text) }
    }
  } catch {
    /* INFO 被 ACL 禁用时退化为固定文案 */
  }
  return { label: 'Redis', number: 0 }
}

async function logicalDatabases(client, timeout) {
  let total = 16
  try {
    const reply = await client.command(['CONFIG', 'GET', 'databases'], timeout)
    if (Array.isArray(reply) && reply.length >= 2) {
      const value = Number(reply[1])
      if (Number.isInteger(value) && value > 0) total = Math.min(value, MAX_DATABASES)
    }
  } catch {
    /* CONFIG 被禁用时按默认 16 个库展示 */
  }
  return Array.from({ length: total }, (_, index) => `db${index}`)
}

function exclusive(entry, task) {
  const run = entry.chain.then(task, task)
  entry.chain = run.then(() => undefined, () => undefined)
  return run
}

async function selectDatabase(entry, index) {
  if (entry.db === index) return
  await entry.client.command(['SELECT', index], entry.timeout)
  entry.db = index
}

/**
 * 扫描一页键。type 非空时优先用 SCAN ... TYPE 让服务端过滤（Redis 6.0+），
 * 老版本没有该选项，返回 usedTypeFilter=false 由调用方按 TYPE 结果本地过滤。
 */
async function scanKeys(client, timeout, options = {}) {
  const start = String(options.cursor ?? '0').trim() || '0'
  const match = String(options.match ?? '').trim()
  const type = String(options.type ?? '').trim().toLowerCase()
  const count = Math.min(Math.max(Number(options.count) || SCAN_COUNT, 10), 5000)
  const pageSize = Math.min(Math.max(Number(options.limit) || KEY_PAGE_SIZE, 1), 1000)
  const supportsType = Boolean(type) && Number(options.version || 0) >= SCAN_TYPE_MIN_VERSION
  const keys = []
  let cursor = start
  let rounds = 0

  do {
    const args = ['SCAN', cursor, 'COUNT', String(count)]
    if (match) args.push('MATCH', match)
    if (supportsType) args.push('TYPE', type)
    const reply = await client.command(args, timeout)
    if (!Array.isArray(reply)) return { keys, cursor: '0', filtered: supportsType }
    cursor = String(reply[0] ?? '0')
    const batch = Array.isArray(reply[1]) ? reply[1] : []
    for (const key of batch) {
      if (keys.length >= pageSize) break
      keys.push(String(key))
    }
    rounds += 1
  } while (cursor !== '0' && keys.length < pageSize && rounds < SCAN_ROUNDS)

  return { keys, cursor, filtered: supportsType }
}

async function databaseSize(client, timeout) {
  try {
    const reply = await client.command(['DBSIZE'], timeout)
    return Number(reply) || 0
  } catch {
    return 0
  }
}

/* ------------------------------- 结果转换 ------------------------------- */

function cell(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function singleSet(value, type = 'text') {
  return { columns: [{ name: 'result', type }], rows: [[cell(value)]] }
}

function pairsToSet(list, left = 'field', right = 'value') {
  const rows = []
  for (let index = 0; index + 1 < list.length; index += 2) {
    rows.push([cell(list[index]), cell(list[index + 1])])
  }
  return { columns: [{ name: left, type: 'text' }, { name: right, type: 'text' }], rows }
}

function tableSet(list) {
  const width = list.reduce((max, item) => (Array.isArray(item) ? Math.max(max, item.length) : max), 0) || 1
  const columns = Array.from({ length: width }, (_, index) => ({ name: String(index + 1), type: 'text' }))
  const rows = list.map(item => {
    if (!Array.isArray(item)) return [cell(item)]
    const row = item.map(cell)
    while (row.length < width) row.push(null)
    return row
  })
  return { columns, rows }
}

/** 把命令回复转成结果面板可用的列 / 行结构 */
function replyToSet(reply, args) {
  const command = String((args && args[0]) || '').toUpperCase()
  const commandArgs = (args || []).map(value => String(value).toUpperCase())

  if (reply === null || reply === undefined) {
    return { columns: [{ name: 'result', type: 'text' }], rows: [[null]] }
  }

  if (!Array.isArray(reply)) {
    return singleSet(reply, typeof reply === 'number' ? 'number' : 'text')
  }

  if (reply.length === 0) {
    return { columns: [{ name: 'result', type: 'text' }], rows: [] }
  }

  if (command === 'SCAN' || command === 'SSCAN') {
    const cursor = String(reply[0] ?? '0')
    const items = Array.isArray(reply[1]) ? reply[1] : []
    return {
      columns: [{ name: 'cursor', type: 'text' }, { name: 'key', type: 'text' }],
      rows: [[cursor, ''], ...items.map(item => ['', cell(item)])],
    }
  }

  if (command === 'HSCAN' || command === 'ZSCAN') {
    const cursor = String(reply[0] ?? '0')
    const items = Array.isArray(reply[1]) ? reply[1] : []
    const label = command === 'HSCAN' ? 'field' : 'member'
    return {
      columns: [{ name: 'cursor', type: 'text' }, { name: label, type: 'text' }, { name: 'value', type: 'text' }],
      rows: [[cursor, '', ''], ...pairsToSet(items).rows.map(row => ['', row[0], row[1]])],
    }
  }

  if (command === 'HGETALL') {
    return pairsToSet(reply, 'field', 'value')
  }

  if (command === 'CONFIG' && commandArgs[1] === 'GET') {
    return pairsToSet(reply, 'name', 'value')
  }

  const withScores = commandArgs.includes('WITHSCORES')
  if (withScores && (command.startsWith('ZRANGE') || command.startsWith('ZREVRANGE') || command === 'ZUNION' || command === 'ZINTER')) {
    return pairsToSet(reply, 'member', 'score')
  }

  if (reply.every(item => Array.isArray(item))) return tableSet(reply)

  return {
    columns: [{ name: 'value', type: 'text' }],
    rows: [[cell(reply[0])], ...reply.slice(1).map(item => [cell(item)])],
  }
}

/* ------------------------------- 命令解析 ------------------------------- */

/** 解析一行命令，支持单/双引号与常见转义（与 redis-cli 的交互习惯保持一致） */
function parseCommandLine(line) {
  const args = []
  let current = ''
  let quote = ''
  let started = false

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote) {
      if (char === '\\' && index + 1 < line.length) {
        const next = line[index + 1]
        // 双引号内支持常见转义；单引号内只处理 \' 与 \\（与 redis-cli 保持一致）
        if (quote === '"' || next === "'" || next === '\\') {
          const map = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', "'": "'", '0': '\0' }
          current += map[next] ?? next
          index += 1
          continue
        }
      }
      if (char === quote) {
        quote = ''
        continue
      }
      current += char
      continue
    }

    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }

    if (/\s/.test(char)) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      continue
    }

    current += char
    started = true
  }

  if (quote) {
    const error = new Error('命令中的引号未闭合')
    error.code = 'EPARSE'
    throw error
  }
  if (started) args.push(current)
  return args
}

/** 以行为单位解析命令；空行与 # / -- 开头的注释会被跳过 */
function parseCommands(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const commands = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (!line || line.startsWith('#') || line.startsWith('--')) continue
    let args
    try {
      args = parseCommandLine(line)
    } catch (error) {
      return { commands: [], error: `第 ${index + 1} 行：${error.message}` }
    }
    if (!args.length) continue
    commands.push(args)
    if (commands.length >= MAX_COMMANDS) break
  }
  return { commands }
}

/** 命令展示文本：参数含空格时加引号，便于结果集标签阅读 */
function commandLabel(args) {
  return args.map(arg => {
    const text = String(arg)
    return /^[\w:.\-/@*?]+$/.test(text) ? text : JSON.stringify(text)
  }).join(' ')
}

/* ------------------------------- 对外能力 ------------------------------- */

async function test(profile, password, sshPassword, timeoutSeconds) {
  const started = Date.now()
  let opened
  try {
    opened = await openConnection(profile, password, sshPassword, timeoutSeconds)
    await opened.client.command(['PING'], opened.timeout)
    const version = await serverVersion(opened.client, opened.timeout)
    opened.client.close()
    if (opened.ssh) {
      try { opened.ssh.end() } catch { /* ignore */ }
    }
    return { ok: true, version: version.label, latency: Date.now() - started }
  } catch (error) {
    if (opened) {
      opened.client.close()
      if (opened.ssh) {
        try { opened.ssh.end() } catch { /* ignore */ }
      }
    }
    return fail(error)
  }
}

async function connect(id, profile, password, sshPassword, timeoutSeconds) {
  const started = Date.now()
  await disconnect(id)
  let opened
  try {
    opened = await openConnection(profile, password, sshPassword, timeoutSeconds)
    const version = await serverVersion(opened.client, opened.timeout)
    const databases = await logicalDatabases(opened.client, opened.timeout)
    entries.set(id, {
      client: opened.client,
      ssh: opened.ssh,
      profile: profile || {},
      password: password || '',
      sshPassword: sshPassword || '',
      db: opened.db,
      timeout: opened.timeout,
      version: version.number,
      chain: Promise.resolve(),
      active: null,
    })
    return {
      ok: true,
      version: version.label,
      database: `db${opened.db}`,
      charset: '',
      collation: '',
      objects: null,
      tables: [],
      databases,
      latency: Date.now() - started,
      tunnel: Boolean(opened.ssh),
    }
  } catch (error) {
    if (opened) {
      opened.client.close()
      if (opened.ssh) {
        try { opened.ssh.end() } catch { /* ignore */ }
      }
    }
    return fail(error)
  }
}

function has(id) {
  return entries.has(id)
}

async function disconnect(id) {
  const entry = entries.get(id)
  if (!entry) return { ok: true }
  entries.delete(id)
  try {
    entry.client.close()
  } catch {
    /* 忽略关闭失败 */
  }
  if (entry.ssh) {
    try { entry.ssh.end() } catch { /* ignore */ }
  }
  // 连接断开后，挂在它上面的实时流也一并关闭，避免残留只读连接
  for (const [streamId, stream] of streams) {
    if (stream.connectionId === id) void stopStream(streamId)
  }
  return { ok: true }
}

async function closeAll() {
  await Promise.all([...streams.keys()].map(id => stopStream(id)))
  await Promise.all([...entries.keys()].map(id => disconnect(id)))
}

async function listDatabases(connectionId) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  try {
    const databases = await logicalDatabases(entry.client, entry.timeout)
    return { ok: true, databases }
  } catch (error) {
    return fail(error)
  }
}

/**
 * 读取某个 DB 的一页键（SCAN 游标分页），并附带类型；完成后恢复原选中库。
 * options: { cursor, match, limit, type, withMemory }
 */
async function listObjects(connectionId, database, options = {}) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const target = parseDbIndex(database)
  if (!target.ok) return { ok: false, error: target.error }
  const typeFilter = String(options.type ?? '').trim().toLowerCase()
  const withMemory = Boolean(options.withMemory)

  try {
    const page = await exclusive(entry, async () => {
      const previous = entry.db
      await selectDatabase(entry, target.index)
      try {
        const scanned = await scanKeys(entry.client, entry.timeout, { ...options, version: entry.version })
        const types = await Promise.all(scanned.keys.map(name => (
          entry.client.command(['TYPE', name], entry.timeout).catch(() => '')
        )))
        // PTTL 与 TYPE 并行下发（流水线），用于键列表直接展示剩余过期时间
        const ttls = await Promise.all(scanned.keys.map(name => (
          entry.client.command(['PTTL', name], entry.timeout).catch(() => -2)
        )))
        // 大键标记按需计算：MEMORY USAGE 抽样，避免一次性全量遍历
        const memories = withMemory
          ? await Promise.all(scanned.keys.map(name => (
            entry.client.command(['MEMORY', 'USAGE', name, 'SAMPLES', String(MEMORY_SAMPLES)], entry.timeout)
              .then(value => Number(value) || 0)
              .catch(() => 0)
          )))
          : null
        const total = await databaseSize(entry.client, entry.timeout)
        let keys = scanned.keys.map((name, index) => {
          const item = {
            name,
            rows: String(types[index] || ''),
            ttl: Number(ttls[index]) || -2,
          }
          if (memories) item.memory = memories[index] ?? 0
          return item
        })
        // 老版本没有 SCAN ... TYPE，退化为按已取到的类型本地过滤
        if (typeFilter && !scanned.filtered) {
          keys = keys.filter(item => item.rows === typeFilter)
        }
        return { keys, cursor: scanned.cursor, total }
      } finally {
        await selectDatabase(entry, previous).catch(() => { /* 恢复失败时下次操作会重新 SELECT */ })
      }
    })

    return {
      ok: true,
      database: `db${target.index}`,
      objects: { ...emptyObjects(), keys: page.keys },
      cursor: page.cursor,
      done: page.cursor === '0',
      total: page.total,
    }
  } catch (error) {
    return fail(error)
  }
}

/* ------------------------------- 键详情 ------------------------------- */

function keyLengthCommand(type) {
  switch (type) {
    case 'string': return 'STRLEN'
    case 'list': return 'LLEN'
    case 'hash': return 'HLEN'
    case 'set': return 'SCARD'
    case 'zset': return 'ZCARD'
    case 'stream': return 'XLEN'
    default: return ''
  }
}

/** 取键的一段预览，返回结果面板可复用的列/行结构 */
async function keyPreview(client, timeout, key, type, length) {
  if (type === 'string') {
    const text = await client.command(['GETRANGE', key, '0', String(PREVIEW_STRING - 1)], timeout)
    return {
      type: 'string',
      text: text === null ? '' : String(text),
      truncated: length > PREVIEW_STRING,
    }
  }

  let set
  if (type === 'hash' || type === 'set' || type === 'zset') {
    const command = type === 'hash' ? 'HSCAN' : type === 'set' ? 'SSCAN' : 'ZSCAN'
    const reply = await client.command([command, key, '0', 'COUNT', String(PREVIEW_ITEMS)], timeout)
    const items = Array.isArray(reply) && Array.isArray(reply[1]) ? reply[1] : []
    if (type === 'hash') set = pairsToSet(items, 'field', 'value')
    else if (type === 'zset') set = pairsToSet(items, 'member', 'score')
    else set = { columns: [{ name: 'value', type: 'text' }], rows: items.map(item => [cell(item)]) }
  } else if (type === 'list') {
    const reply = await client.command(['LRANGE', key, '0', String(PREVIEW_ITEMS - 1)], timeout)
    const items = Array.isArray(reply) ? reply : []
    set = { columns: [{ name: 'index', type: 'number' }, { name: 'value', type: 'text' }], rows: items.map((item, index) => [index, cell(item)]) }
  } else if (type === 'stream') {
    const reply = await client.command(['XRANGE', key, '-', '+', 'COUNT', String(Math.min(PREVIEW_ITEMS, 20))], timeout)
    const items = Array.isArray(reply) ? reply : []
    set = tableSet(items)
  } else {
    set = { columns: [{ name: 'result', type: 'text' }], rows: [] }
  }

  return { type: 'table', columns: set.columns, rows: set.rows, truncated: length > set.rows.length }
}

/** 读取键的类型、TTL、编码、内存占用、长度与预览值 */
async function keyMeta(connectionId, database, key) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const target = parseDbIndex(database)
  if (!target.ok) return { ok: false, error: target.error }
  const name = String(key ?? '')
  if (!name) return { ok: false, error: '键名不能为空' }

  try {
    const meta = await exclusive(entry, async () => {
      const previous = entry.db
      await selectDatabase(entry, target.index)
      try {
        const typeReply = await entry.client.command(['TYPE', name], entry.timeout)
        const type = String(typeReply || 'none').toLowerCase()
        const ttl = Number(await entry.client.command(['PTTL', name], entry.timeout).catch(() => -2))
        const encoding = await entry.client.command(['OBJECT', 'ENCODING', name], entry.timeout).catch(() => '')
        const memory = Number(await entry.client.command(['MEMORY', 'USAGE', name], entry.timeout).catch(() => 0)) || 0
        const lengthCommand = keyLengthCommand(type)
        const length = lengthCommand
          ? Number(await entry.client.command([lengthCommand, name], entry.timeout).catch(() => 0)) || 0
          : 0
        const preview = await keyPreview(entry.client, entry.timeout, name, type, length)
        return {
          key: name,
          type,
          ttl: Number.isFinite(ttl) ? ttl : -2,
          encoding: encoding ? String(encoding) : '',
          memory,
          length,
          preview,
        }
      } finally {
        await selectDatabase(entry, previous).catch(() => { /* 恢复失败时下次操作会重新 SELECT */ })
      }
    })
    return { ok: true, meta }
  } catch (error) {
    return fail(error)
  }
}

/** 读取字符串键的完整值（超大值限制 20 万字符） */
async function keyValue(connectionId, database, key) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const target = parseDbIndex(database)
  if (!target.ok) return { ok: false, error: target.error }

  try {
    const value = await exclusive(entry, async () => {
      const previous = entry.db
      await selectDatabase(entry, target.index)
      try {
        return await entry.client.command(['GET', String(key)], entry.timeout)
      } finally {
        await selectDatabase(entry, previous).catch(() => { /* ignore */ })
      }
    })
    if (value === null) return { ok: true, value: '', missing: true, truncated: false }
    const text = String(value)
    const truncated = text.length > MAX_VALUE_CHARS
    return { ok: true, value: truncated ? text.slice(0, MAX_VALUE_CHARS) : text, truncated, missing: false }
  } catch (error) {
    return fail(error)
  }
}

/** 键的写操作：delete / rename / ttl / persist 以及按类型的值编辑 */
async function keyAction(connectionId, database, key, action, value) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const target = parseDbIndex(database)
  if (!target.ok) return { ok: false, error: target.error }
  const name = String(key ?? '')
  if (!name) return { ok: false, error: '键名不能为空' }

  const payload = (value && typeof value === 'object') ? value : {}
  const text = (field, fallback = '') => String(payload[field] ?? value ?? fallback)

  try {
    const affected = await exclusive(entry, async () => {
      const previous = entry.db
      await selectDatabase(entry, target.index)
      try {
        if (action === 'delete') return await entry.client.command(['DEL', name], entry.timeout)
        if (action === 'rename') {
          const next = text('name').trim()
          if (!next) throw new Error('新键名不能为空')
          await entry.client.command(['RENAME', name, next], entry.timeout)
          return 1
        }
        if (action === 'ttl') {
          const seconds = Number(value)
          if (!Number.isInteger(seconds) || seconds < 1) throw new Error('过期时间需要是大于 0 的整数秒')
          return await entry.client.command(['EXPIRE', name, seconds], entry.timeout)
        }
        if (action === 'persist') return await entry.client.command(['PERSIST', name], entry.timeout)

        if (action === 'set') {
          // 先读 TTL 再覆盖写，兼容不支持 SET ... KEEPTTL 的旧版本
          const ttl = Number(await entry.client.command(['PTTL', name], entry.timeout).catch(() => -1))
          await entry.client.command(['SET', name, text('value')], entry.timeout)
          if (ttl > 0) await entry.client.command(['PEXPIRE', name, ttl], entry.timeout)
          return 1
        }
        if (action === 'hset') {
          const field = text('field').trim()
          if (!field) throw new Error('字段名不能为空')
          return await entry.client.command(['HSET', name, field, text('value')], entry.timeout)
        }
        if (action === 'hdel') {
          const field = text('field').trim()
          if (!field) throw new Error('字段名不能为空')
          return await entry.client.command(['HDEL', name, field], entry.timeout)
        }
        if (action === 'sadd' || action === 'srem' || action === 'zrem' || action === 'rpush') {
          const member = text('member').trim()
          if (!member) throw new Error('成员不能为空')
          const command = { sadd: 'SADD', srem: 'SREM', zrem: 'ZREM', rpush: 'RPUSH' }[action]
          return await entry.client.command([command, name, member], entry.timeout)
        }
        if (action === 'zadd') {
          const member = text('member').trim()
          const score = Number(payload.score)
          if (!member) throw new Error('成员不能为空')
          if (!Number.isFinite(score)) throw new Error('分值需要是数字')
          return await entry.client.command(['ZADD', name, score, member], entry.timeout)
        }
        if (action === 'lrem') {
          const member = text('member').trim()
          if (!member) throw new Error('成员不能为空')
          return await entry.client.command(['LREM', name, '1', member], entry.timeout)
        }
        if (action === 'linsert') {
          /**
           * Redis 没有「按下标插入」命令，这里用 MULTI 保证原子：
           * 先把目标位置替换成随机标记，再 LINSERT BEFORE 标记插入新值，
           * 最后把标记位置还原成原值。下标越界则退化为头/尾插入。
           */
          const member = text('member')
          const index = Number(payload.index)
          if (!member.trim()) throw new Error('内容不能为空')
          if (!Number.isInteger(index) || index < 0) throw new Error('下标需要是大于等于 0 的整数')
          const length = Number(await entry.client.command(['LLEN', name], entry.timeout)) || 0
          if (length === 0 || index >= length) {
            return await entry.client.command(['RPUSH', name, member], entry.timeout)
          }
          if (index <= 0) return await entry.client.command(['LPUSH', name, member], entry.timeout)
          const current = await entry.client.command(['LINDEX', name, index], entry.timeout)
          if (current === null) return await entry.client.command(['RPUSH', name, member], entry.timeout)
          const marker = `__dataforge_insert_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}__`
          await entry.client.command(['MULTI'], entry.timeout)
          await entry.client.command(['LSET', name, index, marker], entry.timeout)
          await entry.client.command(['LINSERT', name, 'BEFORE', marker, member], entry.timeout)
          await entry.client.command(['LSET', name, index + 1, current], entry.timeout)
          const queued = await entry.client.command(['EXEC'], entry.timeout)
          return Array.isArray(queued) ? 1 : 0
        }
        throw new Error(`不支持的键操作：${action}`)
      } finally {
        await selectDatabase(entry, previous).catch(() => { /* ignore */ })
      }
    })
    return { ok: true, affected: Number(affected) || 0 }
  } catch (error) {
    return fail(error)
  }
}

/** 切换当前连接选中的 DB（状态栏快速切库） */
async function selectDatabaseById(connectionId, database) {
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const target = parseDbIndex(database)
  if (!target.ok) return { ok: false, error: target.error }
  try {
    await exclusive(entry, () => selectDatabase(entry, target.index))
    return { ok: true, database: `db${target.index}` }
  } catch (error) {
    return fail(error)
  }
}

async function startQuery(payload, sender) {
  const { connectionId, requestId, sql } = payload || {}
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  if (entry.active) return { ok: false, error: '该连接还有未完成的命令，请先取消' }

  const parsed = parseCommands(sql)
  if (parsed.error) return { ok: false, error: parsed.error, code: 'EPARSE', detail: parsed.error }
  if (!parsed.commands.length) return { ok: false, error: '没有可执行的 Redis 命令' }

  const started = Date.now()
  const state = { requestId, cancelled: false }
  entry.active = state

  const send = message => {
    try {
      sender.send('db:stream', { requestId, ...message })
    } catch {
      /* 窗口已关闭 */
    }
  }

  const sets = []
  let total = 0
  let truncated = false
  let failed = null
  try {
    await exclusive(entry, async () => {
      for (const command of parsed.commands) {
        if (state.cancelled) break
        const statement = commandLabel(command)
        let reply
        try {
          reply = await entry.client.command(command, entry.timeout)
        } catch (error) {
          const info = fail(error)
          failed = { statement, error: info.error, code: info.code, detail: info.detail }
          sets.push({
            columns: [{ name: 'error', type: 'text' }],
            rows: [[info.detail ? `${info.error}（${info.detail}）` : info.error]],
            statement,
            error: true,
          })
          break
        }
        if (String(command[0]).toUpperCase() === 'SELECT') {
          const next = parseDbIndex(command[1])
          if (next.ok) entry.db = next.index
        }
        const set = replyToSet(reply, command)
        sets.push({ ...set, statement })
        total += set.rows.length
        if (total >= MAX_ROWS) {
          truncated = true
          break
        }
      }
    })
    entry.active = null
    send({
      type: 'done',
      elapsed: Date.now() - started,
      total: Math.min(total, MAX_ROWS),
      sets,
      truncated,
      cancelled: state.cancelled,
      failed,
      // 执行过 SELECT 时同步前端显示的当前库
      database: `db${entry.db}`,
    })
    return { ok: true, streaming: false }
  } catch (error) {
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
  return { ok: false, error: '命令已结束' }
}

/* ---------------------------- 只读实时流 ---------------------------- */
/*
 * Pub/Sub 与 MONITOR 都是「服务端主动推送」的只读通道：
 * 渲染层只能选择模式与频道，命令由主进程拼装，永远不允许发写命令。
 * 使用独立的连接，订阅/监控期间不占用命令连接。
 */

function normalizeChannels(channels) {
  const raw = Array.isArray(channels) ? channels : String(channels ?? '').split(/[\s,]+/)
  const list = []
  for (const item of raw) {
    const text = String(item ?? '').trim()
    if (!text) continue
    if (text.length > MAX_CHANNEL_CHARS) return { error: `频道名过长（最多 ${MAX_CHANNEL_CHARS} 个字符）` }
    if (!list.includes(text)) list.push(text)
  }
  return { list }
}

/** 把推送回复转成渲染层事件；无法识别的内容直接丢弃 */
function streamEvent(kind, reply) {
  if (kind === 'monitor') {
    return typeof reply === 'string' ? { kind: 'log', text: reply } : null
  }
  if (!Array.isArray(reply)) return null
  const head = String(reply[0] ?? '').toLowerCase()
  if (head === 'message') {
    return { kind: 'message', channel: String(reply[1] ?? ''), payload: cell(reply[2]) }
  }
  if (head === 'pmessage') {
    return {
      kind: 'message',
      channel: String(reply[1] ?? ''),
      pattern: String(reply[2] ?? ''),
      payload: cell(reply[3]),
    }
  }
  if (head === 'subscribe' || head === 'psubscribe' || head === 'unsubscribe' || head === 'punsubscribe') {
    return { kind: 'status', text: `${head} ${cell(reply[1])} · 当前 ${cell(reply[2])} 个` }
  }
  return null
}

async function startStream(payload, sender) {
  const { connectionId, streamId, mode, channels } = payload || {}
  const entry = entries.get(connectionId)
  if (!entry) return { ok: false, error: '连接已断开，请重新连接' }
  const id = String(streamId ?? '').trim()
  if (!id) return { ok: false, error: '缺少流标识' }

  const kind = mode === 'monitor' ? 'monitor' : mode === 'psubscribe' ? 'psubscribe' : 'subscribe'
  let channelList = []
  if (kind !== 'monitor') {
    const normalized = normalizeChannels(channels)
    if (normalized.error) return { ok: false, error: normalized.error }
    channelList = normalized.list
    if (!channelList.length) return { ok: false, error: '请至少填写一个频道名' }
    if (channelList.length > MAX_STREAM_CHANNELS) {
      return { ok: false, error: `一次最多订阅 ${MAX_STREAM_CHANNELS} 个频道` }
    }
  }

  await stopStream(id)
  if (streams.size >= MAX_STREAMS) {
    return { ok: false, error: `同时最多开启 ${MAX_STREAMS} 个实时流，请先停止其它流` }
  }

  let opened
  try {
    // 独立连接：订阅后该连接不能执行普通命令，必须与工作区连接隔离
    opened = await openConnection(entry.profile, entry.password, entry.sshPassword, Math.round(entry.timeout / 1000))
  } catch (error) {
    return fail(error)
  }

  const state = { client: opened.client, ssh: opened.ssh, connectionId, queue: [], dropped: 0, closed: false, timer: null }
  const send = message => {
    try {
      sender.send('db:redis-stream', { streamId: id, ...message })
    } catch {
      /* 窗口已关闭 */
    }
  }

  state.timer = setInterval(() => {
    if (!state.queue.length && !state.dropped) return
    const events = state.queue.splice(0, state.queue.length)
    const dropped = state.dropped
    state.dropped = 0
    send({ type: 'events', events, dropped })
  }, STREAM_FLUSH_MS)

  opened.client.onPush = parsed => {
    const event = parsed && parsed.error
      ? { kind: 'error', text: errorMessage(parsed.error) }
      : streamEvent(kind, parsed && parsed.value)
    if (!event) return
    if (state.queue.length >= STREAM_BATCH_LIMIT) {
      state.dropped += 1
      return
    }
    state.queue.push(event)
  }

  opened.client.socket.on('close', () => {
    if (state.closed) return
    state.closed = true
    clearInterval(state.timer)
    streams.delete(id)
    send({ type: 'closed', reason: '服务端已关闭实时流连接' })
  })

  try {
    if (kind === 'monitor') {
      await opened.client.command(['MONITOR'], opened.timeout)
    } else {
      const command = kind === 'psubscribe' ? 'PSUBSCRIBE' : 'SUBSCRIBE'
      await opened.client.command([command, ...channelList], opened.timeout)
    }
  } catch (error) {
    state.closed = true
    clearInterval(state.timer)
    try { opened.client.close() } catch { /* ignore */ }
    if (opened.ssh) {
      try { opened.ssh.end() } catch { /* ignore */ }
    }
    return fail(error)
  }

  streams.set(id, state)
  return {
    ok: true,
    mode: kind,
    channels: channelList,
    message: kind === 'monitor' ? '已开始接收服务端命令（只读）' : `已订阅 ${channelList.length} 个频道（只读）`,
  }
}

async function stopStream(streamId) {
  const id = String(streamId ?? '')
  const state = streams.get(id)
  if (!state) return { ok: true }
  streams.delete(id)
  state.closed = true
  clearInterval(state.timer)
  try { state.client.close() } catch { /* ignore */ }
  if (state.ssh) {
    try { state.ssh.end() } catch { /* ignore */ }
  }
  return { ok: true }
}

module.exports = {
  test, connect, disconnect, closeAll, startQuery, cancelQuery,
  listObjects, listDatabases, keyMeta, keyValue, keyAction, selectDatabaseById, has,
  startStream, stopStream,
}

/** 单元测试专用：只暴露纯函数 */
module.exports.__testing = {
  readReply, encodeCommand, parseCommands, parseCommandLine, parseDbIndex, replyToSet, timeoutMs,
  parseVersionNumber, normalizeChannels, streamEvent,
}
