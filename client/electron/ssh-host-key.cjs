/**
 * SSH 主机指纹校验：读取 ~/.ssh/known_hosts（含 hashed 条目），
 * 首次连接由用户在原生对话框里确认指纹后写入 known_hosts。
 */
const { dialog } = require('electron')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

/** 本次运行内已验证通过的主机，避免每次连接都重新探测 */
const verified = new Map()

function knownHostsFile() {
  return path.join(os.homedir(), '.ssh', 'known_hosts')
}

/** 从 SSH 公钥 blob 的第 4 字节起读取密钥类型，如 ssh-ed25519 */
function keyTypeOf(buffer) {
  if (!buffer || buffer.length < 4) return ''
  const length = buffer.readUInt32BE(0)
  if (length <= 0 || length > 64 || 4 + length > buffer.length) return ''
  return buffer.subarray(4, 4 + length).toString('ascii')
}

/** OpenSSH 风格的 SHA256 指纹，便于用户与 ssh-keygen -lf 的输出对照 */
function fingerprintOf(buffer) {
  const digest = crypto.createHash('sha256').update(buffer).digest('base64').replace(/=+$/, '')
  return 'SHA256:' + digest
}

/** 连接可能使用的 known_hosts 主机名写法 */
function hostNames(host, port) {
  const name = String(host || '').trim()
  const numeric = Number(port) || 22
  return numeric === 22 ? [name] : [name, `[${name}]:${numeric}`]
}

function wildcardMatch(pattern, value) {
  if (!/[*?]/.test(pattern)) return pattern === value
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp('^' + escaped + '$').test(value)
}

/** 解析 |1|salt|hash 形式的 hashed known_hosts 条目 */
function hashedMatch(field, names) {
  const parts = field.split('|')
  if (parts.length !== 4 || parts[1] !== '1') return false
  let salt = null
  let target = null
  try {
    salt = Buffer.from(parts[2], 'base64')
    target = Buffer.from(parts[3], 'base64')
  } catch {
    return false
  }
  return names.some(name => {
    const digest = crypto.createHmac('sha1', salt).update(name).digest()
    return digest.length === target.length && crypto.timingSafeEqual(digest, target)
  })
}

/**
 * 判断 known_hosts 第一列的主机字段是否匹配目标主机。
 * 支持 hashed（|1|salt|hash）、通配符、逗号列表与 `!host` 否定项。
 */
function fieldMatches(field, names) {
  if (!field) return false
  if (field.startsWith('|1|')) return hashedMatch(field, names)
  const patterns = field.split(',')
  const negatives = patterns.filter(item => item.startsWith('!')).map(item => item.slice(1))
  const positives = patterns.filter(item => !item.startsWith('!'))
  // OpenSSH 支持 `!host` 否定：命中否定项时整行都不生效
  if (negatives.some(pattern => names.some(name => wildcardMatch(pattern, name)))) return false
  return positives.some(pattern => names.some(name => wildcardMatch(pattern, name)))
}

/** 拆出 known_hosts 行的标记、主机字段、类型与公钥；格式不对返回 null */
function splitLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  const parts = trimmed.split(/\s+/)
  if (parts.length < 3) return null
  let field = parts[0]
  let marker = ''
  if (field.startsWith('@')) {
    marker = field.toLowerCase()
    // 只认识 @cert-authority 与 @revoked，其余标记无法安全套用
    if (marker !== '@cert-authority' && marker !== '@revoked') return null
    if (parts.length < 4) return null
    field = parts[1]
  }
  return {
    field,
    marker,
    type: parts[parts.length - 2],
    data: parts[parts.length - 1],
  }
}

/**
 * 纯函数：从 known_hosts 文本里取出与该主机匹配的公钥（base64）。
 * 单独拆出来是为了能在不读用户 ~/.ssh 的情况下做单元测试。
 */
function parseKnownHosts(content, host, port) {
  const names = hostNames(host, port)
  const keys = new Set()
  for (const line of String(content || '').split('\n')) {
    const parsed = splitLine(line)
    if (!parsed) continue
    // @revoked 表示该公钥已被吊销，绝不能当作可信记录
    if (parsed.marker === '@revoked') continue
    if (!fieldMatches(parsed.field, names)) continue
    keys.add(parsed.data)
  }
  return keys
}

/** 列出该主机在 known_hosts 中的记录，供指纹管理面板展示 */
function listKnown(host, port) {
  const names = hostNames(host, port)
  let content = ''
  try {
    content = fs.readFileSync(knownHostsFile(), 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of content.split('\n')) {
    const parsed = splitLine(line)
    if (!parsed) continue
    if (!fieldMatches(parsed.field, names)) continue
    let fingerprint = ''
    try {
      fingerprint = fingerprintOf(Buffer.from(parsed.data, 'base64'))
    } catch {
      /* 非法 base64 直接跳过指纹 */
    }
    rows.push({ fingerprint, type: parsed.type, revoked: parsed.marker === '@revoked' })
  }
  return rows
}

/** 删除该主机在 known_hosts 中的所有记录，返回删除条数 */
function removeKnown(host, port) {
  const names = hostNames(host, port)
  const file = knownHostsFile()
  let content = ''
  try {
    content = fs.readFileSync(file, 'utf8')
  } catch {
    forget(host, port)
    return { ok: true, removed: 0 }
  }
  const kept = []
  let removed = 0
  for (const line of content.split('\n')) {
    const parsed = splitLine(line)
    if (parsed && fieldMatches(parsed.field, names)) {
      removed += 1
      continue
    }
    kept.push(line)
  }
  if (removed) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // 先写临时文件再替换，避免中途失败把 known_hosts 写坏
      const temp = file + '.tmp'
      fs.writeFileSync(temp, kept.join('\n'), 'utf8')
      fs.renameSync(temp, file)
    } catch (error) {
      return { ok: false, error: `写入 known_hosts 失败：${error.message}` }
    }
  }
  forget(host, port)
  return { ok: true, removed }
}

/** 读取所有与该主机相关的 known_hosts 公钥（base64） */
function knownKeys(host, port) {
  let content = ''
  try {
    content = fs.readFileSync(knownHostsFile(), 'utf8')
  } catch {
    return new Set()
  }
  return parseKnownHosts(content, host, port)
}

/** match：已信任；mismatch：记录不一致（疑似中间人）；unknown：首次连接 */
function check(host, port, rawKey) {
  const base64 = Buffer.from(rawKey).toString('base64')
  const keys = knownKeys(host, port)
  if (!keys.size) return 'unknown'
  return keys.has(base64) ? 'match' : 'mismatch'
}

/** 把确认过的公钥追加写入 known_hosts，保留原有内容 */
function trust(host, port, rawKey) {
  const base64 = Buffer.from(rawKey).toString('base64')
  const type = keyTypeOf(Buffer.from(rawKey)) || 'ssh-rsa'
  const numeric = Number(port) || 22
  const name = numeric === 22 ? String(host) : `[${host}]:${numeric}`
  const file = knownHostsFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const line = `${name} ${type} ${base64}\n`
  const exists = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const prefix = exists && !exists.endsWith('\n') ? '\n' : ''
  fs.appendFileSync(file, prefix + line, 'utf8')
  return { ok: true, name, type }
}

/** 只做一次握手拿到主机公钥，随后立即断开；不进行身份认证 */
function probe(host, port, timeoutMs) {
  const { Client } = require('ssh2')
  return new Promise(resolve => {
    const client = new Client()
    let raw = null
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        client.end()
      } catch {
        /* ignore */
      }
      resolve(result)
    }
    const timer = setTimeout(() => {
      finish(raw ? { ok: true, raw } : { ok: false, error: 'SSH 握手超时，无法获取主机指纹' })
    }, Math.min(Number(timeoutMs) || 15000, 15000) + 2000)

    client.on('error', () => {
      finish(raw ? { ok: true, raw } : { ok: false, error: '无法获取 SSH 主机指纹' })
    })
    client.on('ready', () => {
      finish(raw ? { ok: true, raw } : { ok: false, error: '无法获取 SSH 主机指纹' })
    })
    try {
      client.connect({
        host: String(host),
        port: Number(port) || 22,
        username: 'dataforge-probe',
        password: '',
        readyTimeout: Number(timeoutMs) || 15000,
        hostVerifier: (key, callback) => {
          raw = Buffer.from(key)
          callback(false)
        },
      })
    } catch (error) {
      finish({ ok: false, error: error.message })
    }
  })
}

/**
 * 连接前确保主机指纹可信：
 * 已有记录 → 交给 hostVerifier 严格比对（无需额外握手）；
 * 无记录 → 探测公钥，用原生对话框确认指纹后写入 known_hosts。
 */
async function ensureTrusted(host, port, options = {}) {
  const cacheKey = `${host}:${Number(port) || 22}`
  if (verified.has(cacheKey)) return { ok: true, fingerprint: verified.get(cacheKey) }

  if (knownKeys(host, port).size) {
    // 已有记录：直接连接，hostVerifier 会在指纹不一致时拒绝并报错
    verified.set(cacheKey, '')
    return { ok: true, recorded: true }
  }

  const result = await probe(host, port, options.timeoutMs)
  if (!result.ok) return { ok: false, error: result.error }

  const fingerprint = fingerprintOf(result.raw)
  const type = keyTypeOf(result.raw) || '未知类型'
  const detail = [
    `主机：${host}:${Number(port) || 22}`,
    `密钥类型：${type}`,
    `指纹：${fingerprint}`,
    '',
    '首次连接无法自动验证该主机身份，请与服务器管理员核对指纹后再决定是否信任。',
    '信任后会把该指纹写入 ~/.ssh/known_hosts，之后连接将自动校验。',
  ].join('\n')

  const owner = options.parent || null
  const boxOptions = {
    type: 'warning',
    buttons: ['取消连接', '信任并继续'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: '确认 SSH 主机指纹',
    message: '这是一个尚未记录指纹的 SSH 主机',
    detail,
  }
  const choice = owner
    ? await dialog.showMessageBox(owner, boxOptions)
    : await dialog.showMessageBox(boxOptions)

  if (choice.response !== 1) {
    return { ok: false, canceled: true, fingerprint, error: '已取消：未信任该主机指纹' }
  }

  try {
    trust(host, port, result.raw)
  } catch (error) {
    return { ok: false, fingerprint, error: `写入 known_hosts 失败：${error.message}` }
  }
  verified.set(cacheKey, fingerprint)
  return { ok: true, fingerprint, trusted: true }
}

/** 供 hostVerifier 使用：只接受 known_hosts 中已记录的指纹（失败即关闭） */
function verifier(host, port) {
  return key => check(host, port, Buffer.from(key)) === 'match'
}

function forget(host, port) {
  verified.delete(`${host}:${Number(port) || 22}`)
}

/**
 * 主动探测服务器公钥并与本地记录比对（绕过运行时缓存），
 * 供「主机指纹」面板使用：connect 前的 ensureTrusted 命中缓存后不会重新比对。
 */
async function inspect(host, port, options = {}) {
  const recorded = listKnown(host, port)
  const result = await probe(host, port, options.timeoutMs)
  if (!result.ok) return { ok: false, error: result.error, recorded }
  const fingerprint = fingerprintOf(result.raw)
  const type = keyTypeOf(result.raw) || '未知类型'
  let status = 'unknown'
  if (recorded.length) {
    status = recorded.some(item => item.fingerprint === fingerprint) ? 'match' : 'mismatch'
  }
  return { ok: true, fingerprint, type, status, recorded }
}

/**
 * 用服务器当前公钥覆盖本地记录（服务器合法换钥时使用）。
 * 属于高风险操作：由主进程原生弹窗确认，渲染层无法静默改写 known_hosts。
 */
async function trustCurrent(host, port, options = {}) {
  const result = await probe(host, port, options.timeoutMs)
  if (!result.ok) return { ok: false, error: result.error }

  const fingerprint = fingerprintOf(result.raw)
  const type = keyTypeOf(result.raw) || '未知类型'
  const previous = listKnown(host, port)
  const detail = [
    `主机：${host}:${Number(port) || 22}`,
    `密钥类型：${type}`,
    `服务器指纹：${fingerprint}`,
    previous.length ? `本地已记录：\n${previous.map(item => item.fingerprint).join('\n')}` : '本地尚无记录',
    '',
    '仅当确认服务器确实更换过密钥时才继续。指纹意外变化可能是中间人攻击。',
  ].join('\n')

  const owner = options.parent || null
  const boxOptions = {
    type: 'warning',
    buttons: ['取消', '覆盖并信任'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: '覆盖 SSH 主机指纹',
    message: '将用服务器当前公钥替换本地 known_hosts 记录',
    detail,
  }
  const choice = owner
    ? await dialog.showMessageBox(owner, boxOptions)
    : await dialog.showMessageBox(boxOptions)
  if (choice.response !== 1) return { ok: false, canceled: true, error: '已取消：未修改主机指纹记录' }

  const removed = removeKnown(host, port)
  if (!removed.ok) return { ok: false, error: removed.error }
  try {
    trust(host, port, result.raw)
  } catch (error) {
    return { ok: false, fingerprint, error: `写入 known_hosts 失败：${error.message}` }
  }
  verified.set(`${host}:${Number(port) || 22}`, fingerprint)
  return { ok: true, fingerprint, type, replaced: removed.removed }
}

module.exports = {
  knownHostsFile,
  knownKeys,
  check,
  trust,
  ensureTrusted,
  verifier,
  fingerprintOf,
  keyTypeOf,
  forget,
  listKnown,
  removeKnown,
  inspect,
  trustCurrent,
}

/** 单元测试专用出口：known_hosts 解析与指纹计算都是纯函数 */
module.exports.__testing = {
  parseKnownHosts,
  hashedMatch,
  wildcardMatch,
  hostNames,
  keyTypeOf,
  fingerprintOf,
  fieldMatches,
  splitLine,
}
