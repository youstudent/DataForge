/** 接口调试的渲染层桥接：请求交给主进程转发，规避渲染进程 CORS 限制 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export interface KeyValueRow {
  id: number
  enabled: boolean
  key: string
  value: string
  desc: string
}

export type BodyMode = 'none' | 'json' | 'form' | 'raw' | 'multipart'

export type AuthMode = 'none' | 'bearer' | 'basic'

/** 请求头的一行；auto 表示由运行时/推导补上的，不是用户显式设置的 */
export interface RequestHeaderRow {
  name: string
  value: string
  auto?: boolean
}

export interface ApiResponse {
  status: number
  statusText: string
  headers: { name: string; value: string }[]
  /** 本次实际发出的请求头（含自动补的 Authorization / Content-Type 与运行时默认头） */
  requestHeaders: RequestHeaderRow[]
  body: string
  contentType: string
  size: number
  truncated: boolean
  elapsed: number
}

export interface ApiResult extends Partial<ApiResponse> {
  ok: boolean
  error?: string
  /** 主进程自动携带的 Cookie 头内容（手写 Cookie 时为空） */
  cookieHeader?: string
}

export interface ApiRequestPayload {
  url: string
  method: string
  headers: Record<string, string>
  body: string
  /** 本次请求标识：发送后可用它取消进行中的请求 */
  id?: string
  /** 超时毫秒数；不传时主进程用默认 30 秒 */
  timeout?: number
  /** multipart 的文本字段 */
  formFields?: { key: string; value: string }[]
  /** multipart 的文件字段：token 由主进程的文件对话框发放 */
  files?: { field: string; token: string; fileName: string }[]
  /** 是否自动携带 Cookie 罐（默认 true；请求头里手写 Cookie 时以手写为准） */
  useCookies?: boolean
}

/** 可持久化的请求配置：接口列表保存的就是这份结构 */
export interface RowData {
  enabled: boolean
  key: string
  value: string
  /** 备注：只用于界面提示，不参与请求 */
  desc?: string
}

/** 断言来源：状态码 / 响应体 / JSON 路径 / 耗时 */
export type AssertionSource = 'status' | 'body' | 'path' | 'elapsed'
/** 断言比较方式 */
export type AssertionOperator = 'eq' | 'neq' | 'contains' | 'lt' | 'gt'

export interface AssertionData {
  enabled: boolean
  source: AssertionSource
  /** 仅 source = path 时使用，如 data.code */
  path: string
  operator: AssertionOperator
  expected: string
}

/** multipart 文件字段：token 由主进程的文件对话框发放，渲染层拿不到真实路径 */
export interface FileData {
  enabled: boolean
  /** 表单字段名 */
  key: string
  token: string
  fileName: string
  desc?: string
}

export interface RequestConfig {
  name: string
  method: string
  url: string
  params: RowData[]
  headers: RowData[]
  bodyMode: BodyMode
  bodyText: string
  formFields: RowData[]
  /** 原始请求体模式下手动指定的 Content-Type，空字符串表示不设置 */
  rawType: string
  authMode: AuthMode
  authToken: string
  authUser: string
  authPassword: string
  /** 发送后自动校验的断言 */
  assertions?: AssertionData[]
  /** multipart 上传的文件字段 */
  files?: FileData[]
}

export interface SavedApiRequest extends RequestConfig {
  id: string
  /** 所属目录 ID，null 表示在根目录 */
  folderId: string | null
  createdAt: number
  updatedAt: number
}

interface DesktopBridge {
  http?: {
    request?: (payload: ApiRequestPayload) => Promise<ApiResult>
    cancel?: (id: string) => Promise<{ ok: boolean; error?: string }>
  }
}

export const hasDesktopHttp = Boolean((window as unknown as { desktop?: DesktopBridge }).desktop?.http?.request)

/** 桌面端走主进程代理，浏览器预览模式退回原生 fetch */
export async function sendApiRequest(payload: ApiRequestPayload): Promise<ApiResult> {
  const bridge = (window as unknown as { desktop?: DesktopBridge }).desktop
  if (bridge?.http?.request) {
    try {
      return await bridge.http.request(payload)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '请求发送失败' }
    }
  }
  return browserRequest(payload)
}

export interface UploadPickResult {
  ok: boolean
  canceled?: boolean
  token?: string
  name?: string
  size?: number
  error?: string
}

interface DesktopUploadBridge {
  pickUpload?: () => Promise<UploadPickResult>
  releaseUpload?: (token: string) => Promise<{ ok: boolean }>
}

function uploadBridge(): DesktopUploadBridge | undefined {
  return (window as unknown as { desktop?: { files?: DesktopUploadBridge } }).desktop?.files
}

/** 选择要上传的文件：只拿到令牌与文件名，真实路径留在主进程 */
export async function pickUploadFile(): Promise<UploadPickResult> {
  const api = uploadBridge()
  if (!api?.pickUpload) return { ok: false, error: '文件上传需在桌面端应用中使用' }
  try {
    return await api.pickUpload()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '选择文件失败' }
  }
}

export async function releaseUploadFile(token: string): Promise<void> {
  const api = uploadBridge()
  if (!api?.releaseUpload || !token) return
  try {
    await api.releaseUpload(token)
  } catch {
    /* 释放失败不影响后续操作 */
  }
}

/** 取消进行中的请求：只有桌面端主进程代理支持 */
export async function cancelApiRequest(id: string): Promise<boolean> {
  const bridge = (window as unknown as { desktop?: DesktopBridge }).desktop
  if (!bridge?.http?.cancel || !id) return false
  try {
    const result = await bridge.http.cancel(id)
    return Boolean(result && result.ok)
  } catch {
    return false
  }
}

/** 把请求头对象展开成界面上逐行展示的列表 */
export function headerListOf(headers: Record<string, string> | undefined): { name: string; value: string }[] {
  if (!headers || typeof headers !== 'object') return []
  return Object.entries(headers)
    .filter(([name]) => Boolean(name))
    .map(([name, value]) => ({ name, value: String(value ?? '') }))
}

/**
 * 组装「请求头」标签要展示的完整信息：
 * Host（带协议前缀，如 https://api.example.com）+ 本次显式设置的头 + 运行时自动附加的默认头。
 *
 * 默认头按 Electron `net.request` 的实测结果补齐（不含 Accept、Sec-Ch-Ua 之类
 * 只有页面导航与 XHR 才会带上的头），这样和抓包 / 服务端日志看到的是一致的。
 */
export function describeRequestHeaders(
  payload: ApiRequestPayload,
  explicit: { name: string; value: string }[],
): RequestHeaderRow[] {
  const rows: RequestHeaderRow[] = []
  const seen = new Set<string>()

  let host = ''
  let origin = ''
  try {
    const target = new URL(payload.url)
    host = target.host
    // Host 带上协议，界面上能直接看出发往哪个环境（https / http），也便于整行复制
    origin = `${target.protocol}//${target.host}`
  } catch {
    host = ''
    origin = ''
  }
  const hasHost = explicit.some(header => header.name.trim().toLowerCase() === 'host')
  if (host && !hasHost) {
    seen.add('host')
    rows.push({ name: 'Host', value: origin, auto: true })
  }

  for (const header of explicit) {
    const name = header.name.trim()
    if (!name) continue
    seen.add(name.toLowerCase())
    rows.push({ name, value: header.value })
  }

  const addAuto = (name: string, value: string) => {
    if (!value || seen.has(name.toLowerCase())) return
    seen.add(name.toLowerCase())
    rows.push({ name, value, auto: true })
  }

  const method = String(payload.method || 'GET').toUpperCase()
  if (payload.body && method !== 'GET' && method !== 'HEAD') {
    addAuto('Content-Length', String(new TextEncoder().encode(payload.body).byteLength))
  }
  addAuto('Accept-Encoding', 'gzip, deflate, br, zstd')
  addAuto('Sec-Fetch-Site', 'none')
  addAuto('Sec-Fetch-Mode', 'no-cors')
  addAuto('Sec-Fetch-Dest', 'empty')
  addAuto('User-Agent', navigator.userAgent)
  addAuto('Accept-Language', navigator.language)
  addAuto('Connection', 'keep-alive')
  return rows
}

async function browserRequest(payload: ApiRequestPayload): Promise<ApiResult> {
  const started = performance.now()
  try {
    const response = await fetch(payload.url, {
      method: payload.method,
      headers: payload.headers,
      body: payload.method === 'GET' || payload.method === 'HEAD' ? undefined : payload.body || undefined,
    })
    const text = await response.text()
    const headers: { name: string; value: string }[] = []
    response.headers.forEach((value, key) => headers.push({ name: key, value }))
    return {
      ok: true,
      status: response.status,
      statusText: response.statusText,
      headers,
      requestHeaders: describeRequestHeaders(payload, headerListOf(payload.headers)),
      body: text,
      contentType: response.headers.get('content-type') || '',
      size: new TextEncoder().encode(text).byteLength,
      truncated: false,
      elapsed: Math.round(performance.now() - started),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '请求失败'
    return { ok: false, error: `${message}（网页预览受跨域 / CSP 限制，请在桌面端应用中发送）` }
  }
}

export interface CurlDraft {
  method: string
  url: string
  headers: { name: string; value: string }[]
  body: string
}

const FLAGS_WITH_VALUE = new Set([
  '-X', '--request', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary',
  '--data-ascii', '--data-urlencode', '--json', '-u', '--user', '--url', '-b', '--cookie',
  '-A', '--user-agent', '-e', '--referer', '-m', '--max-time', '--connect-timeout',
  '-x', '--proxy', '-F', '--form', '-T', '--upload-file', '-o', '--output',
])

function tokenize(command: string): string[] {
  const text = command.replace(/\\\r?\n/g, ' ')
  const tokens: string[] = []
  let current = ''
  let quote = ''
  let started = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) {
        quote = ''
        continue
      }
      if (char === '\\' && quote === '"' && index + 1 < text.length) {
        current += text[index + 1]
        index += 1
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
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  bytes.forEach(byte => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary)
}

/** 解析从浏览器开发者工具复制的 cURL 命令 */
export function parseCurl(input: string): CurlDraft | null {
  if (!/^\s*curl(\.exe)?\s/i.test(input)) return null
  const tokens = tokenize(input.trim())
  const start = /^curl(\.exe)?$/i.test(tokens[0] ?? '') ? 1 : 0
  let method = ''
  let url = ''
  let body = ''
  let auth = ''
  const headers: CurlDraft['headers'] = []

  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token.startsWith('-')) {
      if (!url) url = token
      continue
    }

    let flag = token
    let inline: string | undefined
    const equals = token.indexOf('=')
    if (token.startsWith('--') && equals > 0) {
      flag = token.slice(0, equals)
      inline = token.slice(equals + 1)
    } else if (!token.startsWith('--') && token.length > 2) {
      flag = token.slice(0, 2)
      inline = token.slice(2)
    }
    const takeValue = () => {
      if (inline !== undefined) return inline
      index += 1
      return tokens[index] ?? ''
    }

    if (flag === '-X' || flag === '--request') {
      method = takeValue().toUpperCase()
      continue
    }
    if (flag === '-H' || flag === '--header') {
      const line = takeValue()
      const colon = line.indexOf(':')
      if (colon > 0) headers.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() })
      continue
    }
    if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json'].includes(flag)) {
      body = takeValue()
      continue
    }
    if (flag === '-u' || flag === '--user') {
      auth = takeValue()
      continue
    }
    if (flag === '--url') {
      url = takeValue()
      continue
    }
    if (FLAGS_WITH_VALUE.has(flag)) takeValue()
  }

  if (!url) return null
  if (auth) headers.push({ name: 'Authorization', value: `Basic ${base64(auth)}` })
  return { method: method || (body ? 'POST' : 'GET'), url, headers, body }
}

export function buildCurl(payload: ApiRequestPayload): string {
  const lines = [`curl -X ${payload.method} '${payload.url}'`]
  for (const [name, value] of Object.entries(payload.headers)) {
    lines.push(`-H '${name}: ${value}'`)
  }
  if (payload.body) {
    lines.push(`--data-raw '${payload.body.replace(/'/g, "'\\''")}'`)
  }
  return lines.join(' \\\n  ')
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function statusTone(status: number): 'success' | 'warning' | 'error' {
  if (status >= 500) return 'error'
  if (status >= 400) return 'warning'
  if (status >= 300) return 'warning'
  return 'success'
}