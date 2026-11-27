/**
 * 接口调试代理：在主进程发起 HTTP 请求，规避渲染进程的 CORS 限制。
 *
 * 这里刻意不用 net.fetch：它在跟随 302 时会自动跳转，且不给最终地址，
 * 无法阻止「先跳到元数据地址再读响应」。改用 net.request 的 manual 模式，
 * 逐跳校验目标后再手动 followRedirect，同时保留系统代理与自动解压能力。
 */
const fs = require('node:fs')
const path = require('node:path')
const { net } = require('electron')
const { checkTarget } = require('./net-policy.cjs')
const uploadGrants = require('./upload-grants.cjs')
const cookieJar = require('./api-cookies.cjs')

const REQUEST_TIMEOUT = 30000
const MIN_TIMEOUT = 1000
const MAX_TIMEOUT = 120000
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5

/** 进行中的请求：requestId -> AbortController，供渲染层取消 */
const pending = new Map()

const NET_ERRORS = {
  ENOTFOUND: '无法解析域名',
  ECONNREFUSED: '目标服务拒绝连接',
  ECONNRESET: '连接被重置',
  ETIMEDOUT: '连接超时',
  ERR_CONNECTION_TIMED_OUT: '连接超时',
  ERR_CONNECTION_REFUSED: '目标服务拒绝连接',
  ERR_NAME_NOT_RESOLVED: '无法解析域名',
  ERR_NETWORK_CHANGED: '网络已切换，请重试',
  ERR_TIMED_OUT: '连接超时',
  CERT_HAS_EXPIRED: '证书已过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: '证书为自签名证书',
}

function normalizeHeaders(headers) {
  const output = {}
  if (!headers || typeof headers !== 'object') return output
  for (const [key, value] of Object.entries(headers)) {
    const name = String(key || '').trim()
    if (!name || value === undefined || value === null) continue
    output[name] = String(value)
  }
  return output
}

/** net.request 的响应头是对象，值可能是数组（如 set-cookie），展开成列表 */
function toHeaderList(headers) {
  const list = []
  for (const [name, value] of Object.entries(headers || {})) {
    if (Array.isArray(value)) {
      for (const item of value) list.push({ name, value: String(item) })
    } else {
      list.push({ name, value: String(value) })
    }
  }
  return list
}

function decodeBody(buffer, contentType) {
  if (!buffer.byteLength) return ''
  if (!/json|text|xml|javascript|form|urlencoded|html|event-stream/i.test(contentType)) return ''
  try {
    return new TextDecoder('utf-8').decode(buffer)
  } catch {
    return ''
  }
}

function describeError(error, timedOut, timeout) {
  if (timedOut) return `请求超时（${Math.round(timeout / 1000)} 秒）`
  const message = (error && error.message) || '请求失败'
  for (const [code, text] of Object.entries(NET_ERRORS)) {
    if (message.includes(code)) return text
  }
  return message
}

/** 超时毫秒数：非法或越界一律回落默认 30 秒 */
function resolveTimeout(value) {
  const timeout = Number(value)
  if (!Number.isFinite(timeout) || timeout < MIN_TIMEOUT || timeout > MAX_TIMEOUT) return REQUEST_TIMEOUT
  return Math.round(timeout)
}

/** multipart 字段名里不能出现裸引号与换行 */
function escapeName(name) {
  return String(name || '').replace(/["\r\n]/g, '')
}

/**
 * 组装 multipart/form-data：
 * 文本字段来自 formFields，文件字段用令牌从主进程授权的路径读取。
 * 返回 { boundary, body: Buffer }，由调用方写入 Content-Type / Content-Length。
 */
function buildMultipart(data) {
  const boundary = `----DataForge${Math.random().toString(16).slice(2, 12)}`
  const parts = []
  for (const field of Array.isArray(data.formFields) ? data.formFields : []) {
    const name = escapeName(field && field.key)
    if (!name) continue
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(field.value ?? '')}\r\n`,
    ))
  }
  let total = 0
  for (const file of Array.isArray(data.files) ? data.files : []) {
    const field = escapeName(file && file.field)
    if (!field) continue
    const filePath = uploadGrants.resolveToken(file.token)
    const stat = fs.statSync(filePath)
    total += stat.size
    if (total > uploadGrants.MAX_FILE_BYTES) {
      throw new Error(`上传内容超过 ${uploadGrants.MAX_FILE_BYTES / 1024 / 1024} MB 上限`)
    }
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${escapeName(path.basename(filePath))}"\r\n`
      + 'Content-Type: application/octet-stream\r\n\r\n',
    ))
    parts.push(fs.readFileSync(filePath))
    parts.push(Buffer.from('\r\n'))
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { boundary, body: Buffer.concat(parts) }
}

function abortError() {
  const error = new Error('请求已取消')
  error.cancelled = true
  return error
}

/**
 * 发送一次请求（不跟随跳转），由调用方决定是否跳到下一个地址。
 * 返回 { status, statusText, headers, buffer, truncated, stopped }
 */
function sendOnce(target, options) {
  const { method, headers, body, signal, limit } = options

  return new Promise((resolve, reject) => {
    let client
    try {
      client = net.request({ method, url: target.toString(), redirect: 'manual' })
    } catch (error) {
      reject(error)
      return
    }

    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }

    const onAbort = () => {
      try {
        client.abort()
      } catch {
        /* 已经结束 */
      }
      finish(reject, abortError())
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    for (const [name, value] of Object.entries(headers)) {
      try {
        client.setHeader(name, value)
      } catch {
        /* 非法头直接跳过，避免整条请求失败 */
      }
    }

    client.on('redirect', (statusCode, redirectMethod, redirectUrl, responseHeaders) => {
      finish(resolve, { stopped: 'redirect', statusCode, redirectUrl, headers: responseHeaders || {} })
      try {
        client.abort()
      } catch {
        /* 忽略 */
      }
    })

    client.on('response', response => {
      const chunks = []
      let size = 0

      response.on('data', chunk => {
        size += chunk.length
        if (size > limit) {
          const keep = limit - (size - chunk.length)
          if (keep > 0) chunks.push(Buffer.from(chunk.subarray(0, keep)))
          finish(resolve, {
            status: response.statusCode || 0,
            statusText: response.statusMessage || '',
            headers: response.headers || {},
            buffer: Buffer.concat(chunks),
            size,
            truncated: true,
          })
          try {
            response.destroy()
          } catch {
            /* 忽略 */
          }
          return
        }
        chunks.push(Buffer.from(chunk))
      })

      response.on('end', () => {
        finish(resolve, {
          status: response.statusCode || 0,
          statusText: response.statusMessage || '',
          headers: response.headers || {},
          buffer: Buffer.concat(chunks),
          size,
          truncated: false,
        })
      })

      response.on('error', error => finish(reject, error))
    })

    client.on('error', error => finish(reject, error))
    client.on('abort', () => finish(reject, abortError()))

    if (body !== undefined && method !== 'GET' && method !== 'HEAD') client.write(body)
    client.end()
  })
}

async function request(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const method = String(data.method || 'GET').toUpperCase()
  const checked = checkTarget(data.url)
  if (!checked.ok) return checked

  const headers = normalizeHeaders(data.headers)
  let body = typeof data.body === 'string' && data.body.length ? data.body : undefined
  // multipart：文件与文本字段在这里拼成原始请求体，Content-Type 由我们接管
  if (method !== 'GET' && method !== 'HEAD' && Array.isArray(data.files) && data.files.length) {
    try {
      const multipart = buildMultipart(data)
      body = multipart.body
      // Content-Length 交给 Chromium 按实际写入的 Buffer 计算，手动设置会被拒绝
      headers['Content-Type'] = `multipart/form-data; boundary=${multipart.boundary}`
    } catch (error) {
      return { ok: false, error: error.message }
    }
  }
  // Cookie 罐：手写 Cookie 优先；按每一跳的目标地址单独匹配，避免跨域跳转时串 Cookie
  const useCookies = data.useCookies !== false
  const hasCookieHeader = Object.keys(headers).some(name => name.toLowerCase() === 'cookie')
  const cookieFor = url => {
    if (!useCookies || hasCookieHeader) return ''
    try {
      return cookieJar.headerValue(url.toString())
    } catch {
      return ''
    }
  }

  const timeout = resolveTimeout(data.timeout)
  const requestId = String(data.id || '')
  const controller = new AbortController()
  if (requestId) pending.set(requestId, controller)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeout)
  const started = Date.now()

  try {
    let current = checked.url
    // 最后一跳实际带上的 Cookie，回传给渲染层在「请求头」标签里展示
    let attachedCookie = ''
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const hopHeaders = { ...headers }
      const cookieHeader = cookieFor(current)
      attachedCookie = cookieHeader
      if (cookieHeader) hopHeaders.Cookie = cookieHeader
      const result = await sendOnce(current, {
        method,
        headers: hopHeaders,
        body,
        signal: controller.signal,
        limit: MAX_BODY_BYTES,
      })

      if (result.stopped !== 'redirect') {
        const contentType = String(result.headers['content-type'] || '')
        const headerList = toHeaderList(result.headers)
        // 记录响应设置的 Cookie（HttpOnly 之类也能在后续请求里复用）
        try {
          cookieJar.capture(headerList, current.toString())
        } catch {
          /* Cookie 写入失败不影响本次响应 */
        }
        return {
          ok: true,
          status: result.status,
          statusText: result.statusText,
          headers: headerList,
          // 本次请求显式设置的请求头，供渲染层「请求头」标签展示
          requestHeaders: toHeaderList(headers),
          // 自动携带的 Cookie：单独回传，渲染层标记为「自动」
          cookieHeader: attachedCookie,
          body: decodeBody(result.buffer, contentType),
          contentType,
          size: result.size,
          truncated: result.truncated,
          elapsed: Date.now() - started,
        }
      }

      // 跳转响应上的 Set-Cookie 也要收下（登录 302 很常见）
      if (result.headers) {
        try {
          cookieJar.capture(toHeaderList(result.headers), current.toString())
        } catch {
          /* 忽略 */
        }
      }

      if (hop === MAX_REDIRECTS) {
        return { ok: false, error: `重定向次数超过 ${MAX_REDIRECTS} 次，已停止` }
      }

      let next
      try {
        next = new URL(result.redirectUrl, current)
      } catch {
        return { ok: false, error: '重定向地址无效' }
      }
      const allowed = checkTarget(next.toString())
      if (!allowed.ok) {
        return { ok: false, error: `重定向目标被拒绝：${allowed.error}` }
      }
      current = next
    }

    return { ok: false, error: '重定向处理失败' }
  } catch (error) {
    if (timedOut) return { ok: false, error: `请求超时（${Math.round(timeout / 1000)} 秒）` }
    if (error && error.cancelled) return { ok: false, error: '请求已取消' }
    return { ok: false, error: describeError(error, false, timeout) }
  } finally {
    clearTimeout(timer)
    if (requestId) pending.delete(requestId)
  }
}

/** 取消进行中的请求；请求已结束时返回提示 */
function cancel(id) {
  const key = String(id || '')
  const controller = pending.get(key)
  if (!controller) return { ok: false, error: '请求已结束' }
  try {
    controller.abort()
  } catch {
    /* 已中止 */
  }
  pending.delete(key)
  return { ok: true }
}

module.exports = { request, cancel }
