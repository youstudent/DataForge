/** API 请求草稿的共享状态：API 请求页与压测台共用同一份请求列表 */
import { computed, ref } from 'vue'
import type {
  ApiRequestPayload, ApiResponse, AssertionData, AssertionOperator, AssertionSource, AuthMode,
  BodyMode, FileData, KeyValueRow, RequestConfig, RowData,
} from './request'

export type { KeyValueRow } from './request'

/** 断言的一行（带界面用的行 id） */
export interface AssertionRow extends AssertionData {
  id: number
}

/** multipart 文件字段的一行（带界面用的行 id） */
export interface FileRow extends FileData {
  id: number
}

export interface RequestDraft {
  id: number
  /** 关联到接口列表的 ID；空字符串表示尚未保存 */
  savedId: string
  /** 草稿归属的目录 ID；空字符串表示根目录 */
  folderId: string
  /** 保存时的配置签名，用于判断是否有未保存修改 */
  baseline: string
  method: string
  name: string
  url: string
  params: KeyValueRow[]
  headers: KeyValueRow[]
  bodyMode: BodyMode
  bodyText: string
  /** 表单模式（application/x-www-form-urlencoded）的字段列表 */
  formFields: KeyValueRow[]
  /** 原始模式手动指定的 Content-Type，空表示不设置 */
  rawType: string
  authMode: AuthMode
  authToken: string
  authUser: string
  authPassword: string
  /** 发送后自动校验的断言 */
  assertions: AssertionRow[]
  /** multipart 上传文件 */
  files: FileRow[]
  response: ApiResponse | null
  error: string
  sending: boolean
  /** 发送中的请求标识，用于取消 */
  requestId: string
}

let draftSeq = 0
let rowSeq = 0
let assertionSeq = 0

export function blankRow(): KeyValueRow {
  rowSeq += 1
  return { id: rowSeq, enabled: true, key: '', value: '', desc: '' }
}

export function blankAssertion(): AssertionRow {
  assertionSeq += 1
  return { id: assertionSeq, enabled: true, source: 'status', path: '', operator: 'eq', expected: '' }
}

let fileSeq = 0

export function blankFile(): FileRow {
  fileSeq += 1
  return { id: fileSeq, enabled: true, key: '', token: '', fileName: '', desc: '' }
}

export function createDraft(method = 'GET'): RequestDraft {
  draftSeq += 1
  return {
    id: draftSeq,
    savedId: '',
    folderId: '',
    baseline: '',
    method,
    name: '未命名',
    url: '',
    params: [blankRow(), blankRow()],
    headers: [blankRow(), blankRow()],
    bodyMode: 'none',
    bodyText: '',
    formFields: [blankRow(), blankRow()],
    rawType: '',
    authMode: 'none',
    authToken: '',
    authUser: '',
    authPassword: '',
    assertions: [blankAssertion()],
    files: [],
    response: null,
    error: '',
    sending: false,
    requestId: '',
  }
}

export const drafts = ref<RequestDraft[]>([createDraft()])
export const activeId = ref(drafts.value[0].id)
const draft = computed<RequestDraft>(
  () => drafts.value.find(item => item.id === activeId.value) ?? drafts.value[0],
)

export function useApiRequests() {
  return { drafts, activeId, draft }
}

/** 新建请求并切换为当前草稿，返回新草稿 */
export function addDraft(): RequestDraft {
  const next = createDraft()
  drafts.value.push(next)
  activeId.value = next.id
  return next
}

export function closeDraft(id: number) {
  if (drafts.value.length === 1) {
    const fresh = createDraft()
    drafts.value = [fresh]
    activeId.value = fresh.id
    return
  }
  const index = drafts.value.findIndex(item => item.id === id)
  drafts.value = drafts.value.filter(item => item.id !== id)
  if (activeId.value === id) {
    const next = drafts.value[Math.max(0, index - 1)] ?? drafts.value[0]
    activeId.value = next.id
  }
}

export function resetDraft(target: RequestDraft) {
  target.savedId = ''
  target.folderId = ''
  target.baseline = ''
  target.method = 'GET'
  target.name = '未命名'
  target.url = ''
  target.params = [blankRow(), blankRow()]
  target.headers = [blankRow(), blankRow()]
  target.bodyMode = 'none'
  target.bodyText = ''
  target.formFields = [blankRow(), blankRow()]
  target.rawType = ''
  target.authMode = 'none'
  target.authToken = ''
  target.authUser = ''
  target.authPassword = ''
  target.assertions = [blankAssertion()]
  target.files = []
  target.response = null
  target.error = ''
  target.sending = false
  target.requestId = ''
}

function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  bytes.forEach(byte => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary)
}

/**
 * 拆出 URL 里的查询串：返回去掉 query 的基础地址与参数对。
 * 粘贴带 ?a=1 的地址时用它把参数落到「参数」表。
 */
export function splitUrlQuery(raw: string): { url: string; pairs: { key: string; value: string }[] } {
  const base = raw.trim()
  const hashIndex = base.indexOf('#')
  const hash = hashIndex >= 0 ? base.slice(hashIndex) : ''
  const plain = hashIndex >= 0 ? base.slice(0, hashIndex) : base
  const queryIndex = plain.indexOf('?')
  if (queryIndex < 0) return { url: raw, pairs: [] }
  const search = plain.slice(queryIndex + 1)
  if (!search) return { url: plain.slice(0, queryIndex) + hash, pairs: [] }
  const pairs: { key: string; value: string }[] = []
  for (const [key, value] of new URLSearchParams(search)) pairs.push({ key, value })
  return { url: plain.slice(0, queryIndex) + hash, pairs }
}

export function buildUrl(target: RequestDraft): string {
  const base = target.url.trim()
  const pairs = target.params.filter(row => row.enabled && row.key.trim())
  if (!pairs.length) return base
  const hashIndex = base.indexOf('#')
  const hash = hashIndex >= 0 ? base.slice(hashIndex) : ''
  const plain = hashIndex >= 0 ? base.slice(0, hashIndex) : base
  const queryIndex = plain.indexOf('?')
  const rawQuery = queryIndex >= 0 ? plain.slice(queryIndex + 1) : ''
  const query = pairs
    .map(row => `${encodeURIComponent(row.key.trim())}=${encodeURIComponent(row.value)}`)
    .join('&')

  const urlKeys = new Set<string>()
  if (rawQuery) {
    for (const key of new URLSearchParams(rawQuery).keys()) urlKeys.add(key)
  }

  // URL 里没有同名参数：保持原文拼接，避免重编码改动签名类参数的原始形式
  if (!pairs.some(row => urlKeys.has(row.key.trim()))) {
    const joiner = queryIndex >= 0 ? (plain.endsWith('?') || plain.endsWith('&') ? '' : '&') : '?'
    return plain + joiner + query + hash
  }

  // 有同名参数时以「参数」表为准：丢掉 URL 里的那份后重建查询串
  const kept: string[] = []
  for (const [key, value] of new URLSearchParams(rawQuery)) {
    if (pairs.some(row => row.key.trim() === key)) continue
    kept.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
  }
  const merged = [...kept, query].filter(Boolean).join('&')
  return `${plain.slice(0, queryIndex)}?${merged}${hash}`
}

export function buildHeaders(target: RequestDraft): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const row of target.headers) {
    if (!row.enabled || !row.key.trim()) continue
    headers[row.key.trim()] = row.value
  }
  const exists = (name: string) => Object.keys(headers).some(key => key.toLowerCase() === name)
  if (!exists('authorization')) {
    if (target.authMode === 'bearer' && target.authToken.trim()) {
      headers.Authorization = `Bearer ${target.authToken.trim()}`
    }
    if (target.authMode === 'basic' && (target.authUser || target.authPassword)) {
      headers.Authorization = `Basic ${encodeBase64(`${target.authUser}:${target.authPassword}`)}`
    }
  }
  if (!exists('content-type')) {
    if (target.bodyMode === 'json') headers['Content-Type'] = 'application/json'
    if (target.bodyMode === 'form') headers['Content-Type'] = 'application/x-www-form-urlencoded'
    if (target.bodyMode === 'raw' && target.rawType) headers['Content-Type'] = target.rawType
  }
  return headers
}

/** 请求体文本：表单模式按 urlencoded 编码，multipart 由主进程拼装 */
export function bodyOf(target: RequestDraft): string {
  if (target.bodyMode === 'none' || target.bodyMode === 'multipart') return ''
  if (target.bodyMode === 'form') {
    const search = new URLSearchParams()
    for (const row of target.formFields) {
      if (!row.enabled || !row.key.trim()) continue
      search.append(row.key.trim(), row.value)
    }
    return search.toString()
  }
  return target.bodyText
}

export interface AutoHeader {
  name: string
  value: string
}

/** 根据授权与请求体模式推导会自动附加的请求头（用于界面上提示） */
export function autoHeaders(target: RequestDraft): AutoHeader[] {
  const list: AutoHeader[] = []
  const token = target.authToken.trim()
  if (target.authMode === 'bearer' && token) {
    list.push({ name: 'Authorization', value: `Bearer ${'•'.repeat(Math.min(12, token.length))}` })
  }
  if (target.authMode === 'basic' && (target.authUser || target.authPassword)) {
    list.push({ name: 'Authorization', value: 'Basic ••••••' })
  }
  if (target.bodyMode === 'json') {
    list.push({ name: 'Content-Type', value: 'application/json' })
  }
  if (target.bodyMode === 'form') {
    list.push({ name: 'Content-Type', value: 'application/x-www-form-urlencoded' })
  }
  if (target.bodyMode === 'raw' && target.rawType) {
    list.push({ name: 'Content-Type', value: target.rawType })
  }
  return list
}

/** 常用 HTTP 请求头名称：请求头的「头名称」下拉候选 */
export const COMMON_HEADER_NAMES = [
  'Accept',
  'Accept-Encoding',
  'Accept-Language',
  'Authorization',
  'Cache-Control',
  'Connection',
  'Content-Encoding',
  'Content-Length',
  'Content-Type',
  'Cookie',
  'Date',
  'ETag',
  'Host',
  'If-Modified-Since',
  'If-None-Match',
  'Origin',
  'Pragma',
  'Range',
  'Referer',
  'Token',
  'User-Agent',
  'X-Api-Key',
  'X-Auth-Token',
  'X-Forwarded-For',
  'X-Request-Id',
  'X-Requested-With',
  'X-Token',
]

/* ── 批量编辑：请求头/参数与多行文本互转 ─────────────────────────── */
export function rowsToBulkText(rows: KeyValueRow[]): string {
  return rows
    .filter(row => row.key.trim() || row.value.trim())
    .map(row => `${row.key.trim()}: ${row.value}`)
    .join('\n')
}

/** 支持 `Key: Value` 与 `Key=Value` 两种写法，无分隔符的行只填键名 */
export function bulkTextToRows(raw: string): KeyValueRow[] {
  const rows: KeyValueRow[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    const equals = trimmed.indexOf('=')
    const sep = colon >= 0 && (equals < 0 || colon < equals) ? colon : equals
    const row = blankRow()
    if (sep > 0) {
      row.key = trimmed.slice(0, sep).trim()
      row.value = trimmed.slice(sep + 1).trim()
    } else {
      row.key = trimmed
    }
    if (row.key) rows.push(row)
  }
  if (!rows.length) rows.push(blankRow(), blankRow())
  else rows.push(blankRow())
  return rows
}

export function payloadOf(target: RequestDraft): ApiRequestPayload {
  const payload: ApiRequestPayload = {
    url: buildUrl(target),
    method: target.method,
    headers: buildHeaders(target),
    body: bodyOf(target),
  }
  // multipart：文本字段与文件分开交给主进程拼装
  if (target.bodyMode === 'multipart') {
    payload.formFields = target.formFields
      .filter(row => row.enabled && row.key.trim())
      .map(row => ({ key: row.key.trim(), value: row.value }))
    payload.files = target.files
      .filter(row => row.enabled && row.key.trim() && row.token)
      .map(row => ({ field: row.key.trim(), token: row.token, fileName: row.fileName }))
  }
  return payload
}

export function summarizeDraft(target: RequestDraft) {
  const params = target.params.filter(row => row.enabled && row.key.trim()).length
  const headers = target.headers.filter(row => row.enabled && row.key.trim()).length
  const body = target.bodyMode === 'none'
    ? '无 Body'
    : target.bodyMode === 'json'
      ? 'JSON Body'
      : target.bodyMode === 'form'
        ? '表单 Body'
        : target.bodyMode === 'multipart' ? `${target.files.filter(row => row.token).length} 个文件` : '原始 Body'
  return { params, headers, body }
}

/* ── 保存到接口列表 ─────────────────────────────────────────────── */

const MAX_ROW_DESC = 200

/** 丢掉表格里用于快捷录入的空行，避免配置和签名被空行撑大 */
function compactRows(rows: KeyValueRow[]): RowData[] {
  return rows
    .filter(row => row.key.trim() || row.value.trim())
    .map(row => ({
      enabled: row.enabled,
      key: row.key.trim(),
      value: row.value,
      desc: row.desc.trim().slice(0, MAX_ROW_DESC),
    }))
}

export function configOf(target: RequestDraft): RequestConfig {
  return {
    name: target.name.trim() || '未命名',
    method: target.method.toUpperCase(),
    url: target.url.trim(),
    params: compactRows(target.params),
    headers: compactRows(target.headers),
    bodyMode: target.bodyMode,
    bodyText: target.bodyText,
    formFields: compactRows(target.formFields),
    rawType: target.rawType,
    authMode: target.authMode,
    authToken: target.authToken,
    authUser: target.authUser,
    authPassword: target.authPassword,
    // 期望值为空的行是界面占位行，不入库
    assertions: target.assertions
      .filter(row => row.expected.trim())
      .slice(0, 30)
      .map(row => ({
        enabled: row.enabled,
        source: row.source,
        path: row.source === 'path' ? row.path.trim() : '',
        operator: row.operator,
        expected: row.expected.trim(),
      })),
    files: target.files
      .filter(row => row.key.trim() && row.token)
      .slice(0, 20)
      .map(row => ({
        enabled: row.enabled,
        key: row.key.trim(),
        token: row.token,
        fileName: row.fileName,
        desc: (row.desc ?? '').trim().slice(0, MAX_ROW_DESC),
      })),
  }
}

export function configSignature(config: RequestConfig): string {
  return JSON.stringify(config)
}

export function signatureOf(target: RequestDraft): string {
  return configSignature(configOf(target))
}

export function isDirty(target: RequestDraft): boolean {
  return Boolean(target.savedId) && signatureOf(target) !== target.baseline
}

function rowsFromData(data: RowData[] | undefined): KeyValueRow[] {
  const rows = (data ?? [])
    .filter(item => item && (String(item.key ?? '').trim() || String(item.value ?? '').trim()))
    .map(item => {
      const row = blankRow()
      row.enabled = item.enabled !== false
      row.key = String(item.key ?? '')
      row.value = String(item.value ?? '')
      row.desc = String(item.desc ?? '')
      return row
    })
  rows.push(blankRow())
  if (rows.length === 1) rows.push(blankRow())
  return rows
}

function filesFromData(data: FileData[] | undefined): FileRow[] {
  return (data ?? []).map(item => {
    const row = blankFile()
    row.enabled = item.enabled !== false
    row.key = item.key ?? ''
    row.token = item.token ?? ''
    row.fileName = item.fileName ?? ''
    row.desc = item.desc ?? ''
    return row
  })
}

function assertionsFromData(data: AssertionData[] | undefined): AssertionRow[] {
  const rows = (data ?? []).map(item => {
    const row = blankAssertion()
    row.enabled = item.enabled !== false
    row.source = item.source
    row.path = item.path ?? ''
    row.operator = item.operator
    row.expected = item.expected ?? ''
    return row
  })
  rows.push(blankAssertion())
  return rows
}

/** 用已保存的配置填充草稿，并重置响应与脏状态 */
export function applyConfig(target: RequestDraft, config: RequestConfig, savedId = '') {
  target.method = (config.method || 'GET').toUpperCase()
  target.name = config.name || '未命名'
  target.url = config.url || ''
  target.params = rowsFromData(config.params)
  target.headers = rowsFromData(config.headers)
  target.bodyMode = config.bodyMode ?? 'none'
  target.bodyText = config.bodyText ?? ''
  target.formFields = rowsFromData(config.formFields)
  target.rawType = config.rawType ?? ''
  target.authMode = config.authMode ?? 'none'
  target.authToken = config.authToken ?? ''
  target.authUser = config.authUser ?? ''
  target.authPassword = config.authPassword ?? ''
  target.assertions = assertionsFromData(config.assertions)
  target.files = filesFromData(config.files)
  target.response = null
  target.error = ''
  target.sending = false
  target.savedId = savedId
  target.baseline = savedId ? signatureOf(target) : ''
}

/** 保存时给未命名请求取一个可读名字：优先 URL 最后一段路径 */
export function suggestName(target: RequestDraft): string {
  const explicit = target.name.trim()
  if (explicit && explicit !== '未命名') return explicit
  const url = target.url.trim()
  if (url) {
    try {
      const parsed = new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`)
      const segments = parsed.pathname.split('/').filter(Boolean)
      const last = segments[segments.length - 1]
      if (last) return decodeURIComponent(last)
      return parsed.hostname
    } catch {
      /* 地址还没写完整时退回默认名 */
    }
  }
  return '未命名接口'
}