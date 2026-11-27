/**
 * 接口调试的 Cookie 罐：保存响应 Set-Cookie，并在后续请求里按域名/路径自动携带。
 * 数据落在 userData/api-cookies.json，与接口数据分开，不参与「导出全部接口」。
 */
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const MAX_BYTES = 1024 * 1024
const MAX_ENTRIES = 300
const MAX_VALUE = 4000

let cache = null

function filePath() {
  return path.join(app.getPath('userData'), 'api-cookies.json')
}

function text(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function cookieId(domain, pathValue, name) {
  return `${domain}|${pathValue}|${name}`
}

function normalizeCookie(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const name = text(raw.name, 200).trim()
  const domain = text(raw.domain, 260).trim().toLowerCase()
  if (!name || !domain) return null
  const pathValue = text(raw.path, 400).trim() || '/'
  const expires = Number(raw.expires)
  return {
    id: cookieId(domain, pathValue, name),
    name,
    value: text(raw.value, MAX_VALUE),
    domain,
    path: pathValue,
    expires: Number.isFinite(expires) && expires > 0 ? expires : null,
    httpOnly: raw.httpOnly === true,
    secure: raw.secure === true,
    hostOnly: raw.hostOnly !== false,
    createdAt: Number(raw.createdAt) || Date.now(),
  }
}

function readFile() {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8')
    const parsed = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : []
    const cookies = []
    for (const item of list) {
      const cookie = normalizeCookie(item)
      if (cookie) cookies.push(cookie)
      if (cookies.length >= MAX_ENTRIES) break
    }
    return cookies
  } catch {
    return []
  }
}

function load() {
  if (!cache) cache = readFile()
  return cache
}

function persist() {
  let temp = ''
  try {
    const file = filePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const payload = JSON.stringify(load(), null, 2)
    if (Buffer.byteLength(payload) > MAX_BYTES) return
    temp = file + '.tmp'
    fs.writeFileSync(temp, payload, 'utf8')
    fs.renameSync(temp, file)
  } catch {
    if (temp) {
      try {
        fs.unlinkSync(temp)
      } catch {
        /* 清理失败可忽略 */
      }
    }
  }
}

/** 去掉过期项，返回是否发生了变化 */
function prune() {
  const now = Date.now()
  const list = load()
  const alive = list.filter(cookie => !cookie.expires || cookie.expires > now)
  if (alive.length !== list.length) {
    cache = alive
    persist()
  }
  return alive
}

function list() {
  return prune().slice().sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name))
}

/** Set-Cookie 的默认路径：取请求路径的上一级目录 */
function defaultPath(pathname) {
  if (!pathname || pathname[0] !== '/') return '/'
  const index = pathname.lastIndexOf('/')
  if (index <= 0) return '/'
  return pathname.slice(0, index)
}

function parseSetCookie(line, requestUrl) {
  const pair = String(line || '').split(';')[0]
  const eq = pair.indexOf('=')
  if (eq <= 0) return null
  const name = pair.slice(0, eq).trim()
  const value = pair.slice(eq + 1).trim()
  if (!name) return null

  let url
  try {
    url = new URL(requestUrl)
  } catch {
    return null
  }

  let domain = ''
  let pathValue = defaultPath(url.pathname || '/')
  let expires = null
  let httpOnly = false
  let secure = false
  let hostOnly = true

  for (const attr of String(line).split(';').slice(1)) {
    const index = attr.indexOf('=')
    const key = (index >= 0 ? attr.slice(0, index) : attr).trim().toLowerCase()
    const val = index >= 0 ? attr.slice(index + 1).trim() : ''
    if (key === 'domain' && val) {
      domain = val.replace(/^\./, '').toLowerCase()
      hostOnly = false
    } else if (key === 'path' && val.startsWith('/')) {
      pathValue = val
    } else if (key === 'expires') {
      const time = Date.parse(val)
      if (Number.isFinite(time)) expires = time
    } else if (key === 'max-age') {
      const seconds = Number(val)
      if (Number.isFinite(seconds)) expires = Date.now() + seconds * 1000
    } else if (key === 'httponly') {
      httpOnly = true
    } else if (key === 'secure') {
      secure = true
    }
  }

  const host = domain || url.hostname.toLowerCase()
  if (expires !== null && expires <= Date.now()) {
    return { removeId: cookieId(host, pathValue, name) }
  }
  return {
    cookie: {
      id: cookieId(host, pathValue, name),
      name,
      value,
      domain: host,
      path: pathValue,
      expires,
      httpOnly,
      secure,
      hostOnly,
      createdAt: Date.now(),
    },
  }
}

/** 记录一批响应头里的 Set-Cookie */
function capture(headerList, requestUrl) {
  const map = new Map(prune().map(cookie => [cookie.id, cookie]))
  let changed = false
  for (const header of headerList || []) {
    if (String(header && header.name).toLowerCase() !== 'set-cookie') continue
    const parsed = parseSetCookie(header.value, requestUrl)
    if (!parsed) continue
    if (parsed.removeId) {
      if (map.delete(parsed.removeId)) changed = true
      continue
    }
    map.set(parsed.cookie.id, parsed.cookie)
    changed = true
  }
  if (!changed) return false
  cache = [...map.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-MAX_ENTRIES)
  persist()
  return true
}

function domainMatches(host, cookie) {
  if (cookie.hostOnly) return host === cookie.domain
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`)
}

function pathMatches(requestPath, cookiePath) {
  if (!cookiePath || cookiePath === '/') return true
  if (requestPath === cookiePath) return true
  if (!requestPath.startsWith(cookiePath)) return false
  return cookiePath.endsWith('/') || requestPath.charAt(cookiePath.length) === '/'
}

/** 该 URL 应该携带的 Cookie 头内容；没有匹配返回空串 */
function headerValue(urlString) {
  let url
  try {
    url = new URL(urlString)
  } catch {
    return ''
  }
  const host = url.hostname.toLowerCase()
  const requestPath = url.pathname || '/'
  const matched = prune().filter(cookie => {
    if (cookie.secure && url.protocol !== 'https:') return false
    return domainMatches(host, cookie) && pathMatches(requestPath, cookie.path)
  })
  // 路径更具体的排前面，同名时后者覆盖前者的语义交给服务端，这里保持稳定顺序
  matched.sort((a, b) => b.path.length - a.path.length || a.name.localeCompare(b.name))
  return matched.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
}

function remove(id) {
  const key = String(id || '')
  const list = prune()
  const next = list.filter(cookie => cookie.id !== key)
  if (next.length === list.length) return { ok: false, error: 'Cookie 不存在' }
  cache = next
  persist()
  return { ok: true }
}

function clear(domain) {
  const target = String(domain || '').trim().toLowerCase()
  if (!target) {
    cache = []
    persist()
    return { ok: true, removed: 'all' }
  }
  const list = prune()
  const next = list.filter(cookie => cookie.domain !== target)
  cache = next
  persist()
  return { ok: true, removed: list.length - next.length }
}

/** 测试与自检用：直接重置内存缓存，强制下次从磁盘读 */
function resetCache() {
  cache = null
}

module.exports = { list, capture, headerValue, remove, clear, resetCache, filePath }
