/** 抓包调试的本地 HTTP 正向代理：手动把设备代理指向本机端口即可抓取请求 */
const http = require('node:http')
const https = require('node:https')
const zlib = require('node:zlib')
const systemProxy = require('./system-proxy.cjs')
const mitm = require('./mitm.cjs')

const DEFAULT_PORT = 9000
const MAX_RECORDS = 500
/** 单侧（请求/响应）报文最大采集字节数 */
const MAX_BODY_BYTES = 64 * 1024
/** 监听与展示均使用本机回环地址，仅本机可连接代理 */
const LISTEN_HOST = '127.0.0.1'
/**
 * 是否校验上游证书：默认开启。
 * 关闭后可以抓自签名/过期证书的测试环境，但无法发现真正的中间人。
 */
let verifyUpstream = true

function isTextualType(contentType) {
  const type = String(contentType || '').toLowerCase()
  if (!type || type.startsWith('text/')) return true
  return /json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|html|css|csv/.test(type)
}

/** 采集报文体：只保留前 MAX_BODY_BYTES 字节，其余仅统计大小 */
function createBodyCollector() {
  const chunks = []
  let size = 0
  return {
    push(chunk) {
      const previous = size
      size += chunk.length
      if (previous >= MAX_BODY_BYTES) return
      const keep = Math.min(chunk.length, MAX_BODY_BYTES - previous)
      chunks.push(chunk.subarray(0, keep))
    },
    get size() {
      return size
    },
    buffer() {
      return Buffer.concat(chunks)
    },
  }
}

function decodeText(buffer, contentType) {
  try {
    if (/charset=(gbk|gb2312|gb18030)/i.test(contentType)) {
      return new TextDecoder('gbk').decode(buffer)
    }
  } catch {
    /* 回退 utf8 */
  }
  return buffer.toString('utf8')
}

/** 把采集到的字节转成展示用报文：解压 gzip/deflate/br，文本直出，二进制仅标注 */
function describeBody(collector, headers) {
  const size = collector.size
  if (!size) return { text: '', size: 0, truncated: false, binary: false }
  const buffer = collector.buffer()
  const truncated = size > buffer.length
  const contentType = String(headers['content-type'] || '')
  const encoding = String(headers['content-encoding'] || '').toLowerCase()
  let raw = buffer
  try {
    if (/gzip/.test(encoding)) raw = zlib.gunzipSync(buffer)
    else if (/deflate/.test(encoding)) {
      try {
        raw = zlib.inflateSync(buffer)
      } catch {
        raw = zlib.inflateRawSync(buffer)
      }
    } else if (/br|brotli/.test(encoding)) raw = zlib.brotliDecompressSync(buffer)
  } catch {
    /* 解压失败按原始字节展示 */
  }
  if (!isTextualType(contentType)) return { text: '', size, truncated, binary: true }
  return { text: decodeText(raw, contentType), size, truncated, binary: false }
}

function describeHeaders(headers) {
  const result = {}
  for (const [key, value] of Object.entries(headers || {})) {
    result[key] = Array.isArray(value) ? value.join(', ') : String(value ?? '')
  }
  return result
}

let server = null
let port = DEFAULT_PORT
let sender = null
let sequence = 0
let records = []
const sockets = new Set()

function appName(userAgent = '') {
  const ua = String(userAgent || '')
  if (!ua) return '未知应用'
  if (/PostmanRuntime/i.test(ua)) return 'Postman'
  if (/curl\//i.test(ua)) return 'curl'
  if (/Edg\//i.test(ua)) return 'Edge'
  if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) return 'Chrome'
  if (/Firefox\//i.test(ua)) return 'Firefox'
  if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) return 'Safari'
  if (/node/i.test(ua)) return 'Node.js'
  if (/python/i.test(ua)) return 'Python'
  if (/okhttp/i.test(ua)) return 'OkHttp'
  return ua.slice(0, 24)
}

function bodyType(contentType = '', pathname = '') {
  const type = String(contentType || '').toLowerCase()
  if (/json/.test(type)) return 'json'
  if (/xml/.test(type)) return 'xml'
  if (/html/.test(type)) return 'html'
  if (/javascript|ecmascript/.test(type)) return 'js'
  if (/image\//.test(type)) return 'image'
  if (/audio\/|video\//.test(type)) return 'media'
  if (/^text\//.test(type)) return 'text'
  if (type) return 'binary'
  const path = String(pathname || '').toLowerCase()
  if (/\.json$/.test(path)) return 'json'
  if (/\.html?$/.test(path)) return 'html'
  if (/\.xml$/.test(path)) return 'xml'
  if (/\.m?js$/.test(path)) return 'js'
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(path)) return 'image'
  if (/\.(mp4|mp3|webm|wav|ogg)$/.test(path)) return 'media'
  if (/\.(txt|md|csv|css)$/.test(path)) return 'text'
  return 'other'
}

function push(item) {
  sequence += 1
  const record = { id: sequence, at: Date.now(), ...item }
  records.push(record)
  if (records.length > MAX_RECORDS) records.shift()
  if (sender && !sender.isDestroyed()) {
    try {
      sender.send('capture:event', { type: 'record', record })
    } catch {
      /* 窗口已销毁时忽略推送 */
    }
  }
  return record
}

function parseTarget(req) {
  const raw = String(req.url || '')
  if (/^https?:\/\//i.test(raw)) return new URL(raw)
  const host = req.headers.host || 'localhost'
  return new URL(`http://${host}${raw.startsWith('/') ? raw : '/' + raw}`)
}

function handleRequest(req, res) {
  const started = Date.now()
  let target
  try {
    target = parseTarget(req)
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('代理请求地址无效')
    return
  }
  if (target.protocol !== 'http:') {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('代理仅支持 http 转发')
    return
  }

  const headers = { ...req.headers }
  delete headers['proxy-connection']
  delete headers['proxy-authorization']

  const requestBody = createBodyCollector()
  req.on('data', chunk => requestBody.push(chunk))

  const describe = status => ({
    method: req.method || 'GET',
    url: target.toString(),
    host: target.host,
    app: appName(req.headers['user-agent']),
    status,
    scheme: 'http',
    protocol: 'HTTP/1.1',
    type: bodyType('', target.pathname),
    elapsed: Date.now() - started,
  })

  const upstream = http.request(
    {
      hostname: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method: req.method,
      headers,
    },
    upstreamRes => {
      const status = upstreamRes.statusCode || 502
      res.writeHead(status, upstreamRes.headers)
      const responseBody = createBodyCollector()
      upstreamRes.on('data', chunk => responseBody.push(chunk))
      upstreamRes.on('end', () => {
        const record = describe(status)
        record.type = bodyType(upstreamRes.headers['content-type'], target.pathname)
        record.request = { headers: describeHeaders(headers), ...describeBody(requestBody, headers) }
        record.response = {
          headers: describeHeaders(upstreamRes.headers),
          ...describeBody(responseBody, upstreamRes.headers),
        }
        push(record)
      })
      upstreamRes.pipe(res)
    },
  )

  upstream.on('error', error => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`代理转发失败：${error.message}`)
    } else {
      res.destroy()
    }
    const record = describe(502)
    record.request = { headers: describeHeaders(headers), ...describeBody(requestBody, headers) }
    push(record)
  })

  req.pipe(upstream)
}

let mitmServer = null

/** HTTPS 解密代理：CONNECT 后通过动态签发证书完成 TLS 握手，再按 HTTP 请求记录并转发 */
function ensureMitmServer() {
  if (mitmServer) return mitmServer
  const fallback = mitm.defaultCertificate()
  mitmServer = https.createServer(
    {
      key: fallback.keyPem,
      cert: fallback.certPem,
      SNICallback: (servername, callback) => {
        try {
          callback(null, mitm.getSecureContext(servername))
        } catch (error) {
          callback(error)
        }
      },
    },
    handleMitmRequest,
  )
  // 客户端未信任根证书时握手失败属于预期情况，避免异常冒泡导致进程崩溃
  mitmServer.on('tlsClientError', () => {})
  mitmServer.on('clientError', (_error, socket) => {
    try {
      socket.destroy()
    } catch {
      /* 忽略 */
    }
  })
  return mitmServer
}

function handleMitmRequest(req, res) {
  const started = Date.now()
  const hostHeader = String(req.headers.host || 'localhost')
  const rawPath = String(req.url || '/')
  let target
  try {
    target = new URL(`https://${hostHeader}${rawPath.startsWith('/') ? rawPath : '/' + rawPath}`)
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('HTTPS 请求地址无效')
    return
  }

  const headers = { ...req.headers }
  delete headers['proxy-connection']
  delete headers['proxy-authorization']

  const requestBody = createBodyCollector()
  req.on('data', chunk => requestBody.push(chunk))

  const describe = status => ({
    method: req.method || 'GET',
    url: target.toString(),
    host: target.host,
    app: appName(req.headers['user-agent']),
    status,
    scheme: 'https',
    protocol: 'HTTP/' + (req.httpVersion || '1.1'),
    type: bodyType('', target.pathname),
    elapsed: Date.now() - started,
  })

  const upstream = https.request(
    {
      hostname: target.hostname,
      port: target.port || 443,
      path: target.pathname + target.search,
      method: req.method,
      headers,
      rejectUnauthorized: verifyUpstream,
    },
    upstreamRes => {
      const status = upstreamRes.statusCode || 502
      res.writeHead(status, upstreamRes.headers)
      const responseBody = createBodyCollector()
      upstreamRes.on('data', chunk => responseBody.push(chunk))
      upstreamRes.on('end', () => {
        const record = describe(status)
        record.type = bodyType(upstreamRes.headers['content-type'], target.pathname)
        record.request = { headers: describeHeaders(headers), ...describeBody(requestBody, headers) }
        record.response = {
          headers: describeHeaders(upstreamRes.headers),
          ...describeBody(responseBody, upstreamRes.headers),
        }
        push(record)
      })
      upstreamRes.pipe(res)
    },
  )

  upstream.on('error', error => {
    const certIssue = /certificate|CERT_|self[- ]signed|unable to verify/i.test(String(error && error.message))
    const hint = certIssue && verifyUpstream
      ? '上游证书校验失败：可能是自签名或已过期证书。确认目标可信后，可在抓包页关闭「校验上游证书」再试。'
      : `代理转发失败：${error.message}`
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(hint)
    } else {
      res.destroy()
    }
    const record = describe(502)
    record.request = { headers: describeHeaders(headers), ...describeBody(requestBody, headers) }
    push(record)
  })

  req.pipe(upstream)
}

function handleConnect(req, socket, head) {
  socket.on('error', () => {})
  socket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: DataForge\r\n\r\n')
  if (head && head.length) socket.unshift(head)
  try {
    ensureMitmServer().emit('connection', socket)
  } catch {
    socket.destroy()
  }
}

function info() {
  return {
    address: LISTEN_HOST,
    port,
    running: Boolean(server),
    count: records.length,
    systemProxy: systemProxy.isApplied(),
    verifyUpstream,
  }
}

async function start(senderWebContents, payload) {
  sender = senderWebContents
  verifyUpstream = !(payload && payload.verifyUpstream === false)
  if (server) return { ok: true, ...info() }

  // 根证书私钥是异步解密的：先加载好，后面同步的 TLS 回调才能直接签发站点证书
  try {
    await mitm.ensureCA()
  } catch (error) {
    return { ok: false, error: `根证书初始化失败：${(error && error.message) || '未知错误'}` }
  }

  const requested = Number(payload && payload.port)
  const nextPort = Number.isInteger(requested) && requested >= 1024 && requested <= 65535
    ? requested
    : DEFAULT_PORT

  return new Promise(resolve => {
    const next = http.createServer(handleRequest)
    next.on('connect', handleConnect)
    next.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })

    const fail = error => {
      try {
        next.close()
      } catch {
        /* 启动失败时无需处理 */
      }
      const reason = error && error.code === 'EADDRINUSE'
        ? `端口 ${nextPort} 已被占用，请更换端口后重试`
        : `抓包代理启动失败：${(error && error.message) || '未知错误'}`
      resolve({ ok: false, error: reason })
    }

    next.once('error', fail)
    next.listen(nextPort, LISTEN_HOST, async () => {
      next.removeListener('error', fail)
      next.on('error', () => {})
      server = next
      port = nextPort
      // 启动成功后自动设置系统代理，失败不影响抓包本身
      const proxy = await systemProxy.enable(LISTEN_HOST, nextPort)
      resolve({ ok: true, ...info(), systemProxy: proxy })
    })
  })
}

async function stop() {
  if (!server) {
    await systemProxy.disable()
    return { ok: true, running: false, port, systemProxy: systemProxy.isApplied() }
  }
  const current = server
  server = null
  try {
    current.close()
  } catch {
    /* 已关闭 */
  }
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  await systemProxy.disable()
  return { ok: true, running: false, port, systemProxy: systemProxy.isApplied() }
}

function list() {
  return records.slice()
}

function clear() {
  records = []
  return { ok: true }
}

module.exports = { info, start, stop, list, clear }