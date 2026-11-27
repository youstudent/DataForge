<script setup lang="ts">
import {
  Braces, ChevronDown, ChevronRight, ClipboardList, Copy, Download, FlaskConical, Globe, Loader2,
  PanelLeftOpen, Plus, Save, Search, SlidersHorizontal, Sparkles, Trash2, X,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PopoverMenu from '@/components/PopoverMenu.vue'
import type { MenuItem } from '@/components/menu'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { shortcut } from '@/lib/platform'
import {
  buildCurl, cancelApiRequest, describeRequestHeaders, formatSize, hasDesktopHttp, headerListOf,
  parseCurl, pickUploadFile, releaseUploadFile, sendApiRequest, statusTone,
  type ApiResponse, type AuthMode, type BodyMode, type KeyValueRow,
} from './request'
import {
  addDraft as appendDraft, autoHeaders, blankAssertion, blankFile, blankRow, buildUrl, bulkTextToRows,
  closeDraft, configOf, COMMON_HEADER_NAMES, isDirty, payloadOf, resetDraft, rowsToBulkText,
  splitUrlQuery, useApiRequests, type AssertionRow, type FileRow, type RequestDraft,
} from './requests'
import { evaluateAssertions } from './assertions'
import {
  activeEnvironment, activeEnvironmentId, cookieEnabled, DYNAMIC_VAR_NAMES, enabledGlobalHeaders,
  environments, globalHeaderCount, mergeGlobalHeaders, setActiveEnvironment, timeoutSeconds,
  unresolvedVariables, variableCount, variableMap, withVariables, type GlobalsTab,
} from './globals'
import { apiHistory, recordHistory, reuseHistoryEntry, type ApiHistoryEntry } from './history'
import type { CaptureRecord } from './capture'
import { saveDraft, useSavedRequests } from './saved'
import { saveResponseFile } from './save-file'
import ApiCookiesDialog from './ApiCookiesDialog.vue'
import ApiExtractDialog from './ApiExtractDialog.vue'
import ApiGlobalsDialog from './ApiGlobalsDialog.vue'
import ApiHistoryDialog from './ApiHistoryDialog.vue'
import ApiJsonTree from './ApiJsonTree.vue'
import ApiKvTable from './ApiKvTable.vue'
import ApiSidebar from './ApiSidebar.vue'
import CapturePanel from './CapturePanel.vue'
import LoadTestPanel from './LoadTestPanel.vue'
import './api.css'

const { push } = useToast()

const topTabs = [
  { id: 'capture', label: '抓包调试' },
  { id: 'request', label: 'API 请求' },
  { id: 'contract', label: '接口压测' },
  { id: 'case', label: '测试用例' },
]
const topTab = ref('request')

const detailTabs = [
  { id: 'params', label: '参数' },
  { id: 'headers', label: '请求头' },
  { id: 'body', label: '请求体' },
  { id: 'assert', label: '断言' },
  { id: 'script', label: '脚本' },
  { id: 'auth', label: '授权' },
  { id: 'settings', label: '设置' },
]
const detailTab = ref('params')
const responseTab = ref<'body' | 'headers' | 'requestHeaders'>('body')
const detailCollapsed = ref(false)
const sidebarCollapsed = ref(false)
const urlInput = ref<HTMLInputElement>()

/** 公共请求头 / 环境变量弹窗 */
const globalsOpen = ref(false)
const globalsTab = ref<GlobalsTab>('headers')

function openGlobals(tab: GlobalsTab = 'headers') {
  globalsTab.value = tab
  globalsOpen.value = true
}

/* ── 环境切换：dev / test / prod 一键切换，同名变量按当前环境覆盖 ── */
const environmentItems = computed<MenuItem[]>(() => {
  const items: MenuItem[] = environments.value.map(env => ({
    label: `${env.id === activeEnvironmentId.value ? '✓ ' : ''}${env.name}`,
    hint: `${env.variables.filter(row => row.enabled && row.key.trim()).length} 个变量`,
    action: () => setActiveEnvironment(env.id),
  }))
  if (environments.value.length) {
    items.push({
      label: `${!activeEnvironmentId.value ? '✓ ' : ''}不使用环境`,
      action: () => setActiveEnvironment(''),
    })
  } else {
    items.push({ label: '还没有环境，去「公共 · 环境」里新建', action: () => openGlobals('environments') })
  }
  return items
})

const environmentLabel = computed(() => activeEnvironment.value?.name ?? '无环境')

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

const bodyModes: { id: BodyMode; label: string }[] = [
  { id: 'none', label: '无' },
  { id: 'json', label: 'JSON' },
  { id: 'form', label: '表单' },
  { id: 'raw', label: '原始' },
  { id: 'multipart', label: '文件' },
]

const authModes: { id: AuthMode; label: string }[] = [
  { id: 'none', label: '无授权' },
  { id: 'bearer', label: 'Bearer Token' },
  { id: 'basic', label: 'Basic Auth' },
]

const { drafts, activeId, draft } = useApiRequests()
const { activeFolderId } = useSavedRequests()
const currentResponse = computed(() => draft.value.response)
const dirty = computed(() => isDirty(draft.value))
const docState = computed(() => {
  if (!draft.value.savedId) return '未保存'
  return dirty.value ? '有未保存修改' : '已保存'
})
const prettyBody = computed(() => prettyText(currentResponse.value?.body ?? ''))

/* ── 最终地址预览：参数表 + 环境变量替换后的真实 URL ───────────── */
const finalUrl = computed(() => buildUrl(withVariables(draft.value)).trim())
const showFinalUrl = computed(() => Boolean(finalUrl.value) && finalUrl.value !== draft.value.url.trim())
const finalUrlMissingVars = computed(() => unresolvedVariables(finalUrl.value))

/* ── 响应体：树形 / 原文两种视图 ─────────────────────────────── */
const bodyView = ref<'tree' | 'raw'>('tree')
const jsonTreeRef = ref<{ expandAll: () => void; collapseAll: () => void } | null>(null)
/** 超过这个体积就不做 JSON 解析与树形渲染，避免卡顿 */
const MAX_TREE_BYTES = 512 * 1024

const parsedBody = computed<{ ok: boolean; value?: unknown }>(() => {
  const text = currentResponse.value?.body ?? ''
  if (!text.trim() || text.length > MAX_TREE_BYTES) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
})
const canTree = computed(() => parsedBody.value.ok)
const bodyJson = computed<unknown>(() => (parsedBody.value.ok ? parsedBody.value.value : null))
const showTree = computed(() => bodyView.value === 'tree' && canTree.value)
const treeTooLarge = computed(() =>
  (currentResponse.value?.body.length ?? 0) > MAX_TREE_BYTES,
)

function expandTree() {
  jsonTreeRef.value?.expandAll()
}

function collapseTree() {
  jsonTreeRef.value?.collapseAll()
}

/* ── 响应搜索：树形按关键字过滤，原文按关键字高亮 ─────────────── */
const bodySearch = ref('')
watch(() => currentResponse.value, () => { bodySearch.value = '' })

/** 原文视图的分段：命中的片段用 <mark> 渲染 */
const rawSegments = computed<{ text: string; hit: boolean }[]>(() => {
  const text = prettyBody.value
  const term = bodySearch.value.trim().toLowerCase()
  if (!term || !text) return [{ text, hit: false }]
  const segments: { text: string; hit: boolean }[] = []
  const lower = text.toLowerCase()
  let from = 0
  while (from < text.length && segments.length < 2000) {
    const found = lower.indexOf(term, from)
    if (found < 0) {
      segments.push({ text: text.slice(from), hit: false })
      break
    }
    if (found > from) segments.push({ text: text.slice(from, found), hit: false })
    segments.push({ text: text.slice(found, found + term.length), hit: true })
    from = found + term.length
  }
  return segments
})

/* ── 断言 ────────────────────────────────────────────────────── */
const assertionOutcomes = computed(() =>
  evaluateAssertions(draft.value.assertions, currentResponse.value, bodyJson.value),
)
const assertionFailed = computed(() => assertionOutcomes.value.filter(item => !item.pass).length)

const assertionSources = [
  { id: 'status', label: '状态码' },
  { id: 'body', label: '响应体' },
  { id: 'path', label: 'JSON 路径' },
  { id: 'elapsed', label: '耗时(ms)' },
] as const

const assertionOperators = [
  { id: 'eq', label: '等于' },
  { id: 'neq', label: '不等于' },
  { id: 'contains', label: '包含' },
  { id: 'lt', label: '小于' },
  { id: 'gt', label: '大于' },
] as const

function addAssertion() {
  draft.value.assertions.push(blankAssertion())
}

function removeAssertion(id: number) {
  const rows = draft.value.assertions
  const index = rows.findIndex(row => row.id === id)
  if (index >= 0) rows.splice(index, 1)
  if (!rows.length) rows.push(blankAssertion())
}

/** 最后一行填了期望值时自动补一行空行 */
function ensureAssertionRow() {
  const rows = draft.value.assertions
  const last = rows[rows.length - 1]
  if (last && last.expected.trim()) rows.push(blankAssertion())
}

function assertionSourceLabel(row: AssertionRow): string {
  return assertionSources.find(item => item.id === row.source)?.label ?? row.source
}

function assertionOperatorLabel(row: AssertionRow): string {
  return assertionOperators.find(item => item.id === row.operator)?.label ?? row.operator
}

/* ── 响应字段提取为环境变量 ──────────────────────────────────── */
const extractOpen = ref(false)
const extractPath = ref('')

function openExtract(path = '') {
  extractPath.value = path
  extractOpen.value = true
}

/* ── Cookie 管理 ─────────────────────────────────────────────── */
const cookiesOpen = ref(false)

function openCookies() {
  cookiesOpen.value = true
}

/* ── 请求历史 ────────────────────────────────────────────────── */
const historyOpen = ref(false)
const apiHistoryCount = computed(() => apiHistory.value.length)

function reuseHistoryEntryAndClose(entry: ApiHistoryEntry) {
  reuseHistoryEntry(entry)
  historyOpen.value = false
  topTab.value = 'request'
  detailTab.value = 'params'
  push(`已恢复「${entry.name}」的请求配置`, 'success')
}

/* ── 变量插入 ────────────────────────────────────────────────── */
const bodyInput = ref<HTMLTextAreaElement>()

/** 变量菜单末尾追加内置动态变量（$ 开头，发送时实时取值，不做 eval） */
function withDynamicItems(items: MenuItem[], target: 'body' | 'url'): MenuItem[] {
  const dynamic = DYNAMIC_VAR_NAMES.map(name => ({
    label: name,
    hint: '发送时实时取值',
    action: () => insertVariable(name, target),
  }))
  if (!items.length) {
    return [{ label: '动态变量 · 发送时实时取值', disabled: true }, ...dynamic]
  }
  return [...items, { label: '动态变量 · 发送时实时取值', disabled: true }, ...dynamic]
}

const variableItems = computed<MenuItem[]>(() => withDynamicItems(
  [...variableMap.value.entries()].map(([name, value]) => ({
    label: name,
    hint: value ? value.slice(0, 24) : '空值',
    action: () => insertVariable(name, 'body'),
  })),
  'body',
))

const urlVariableItems = computed<MenuItem[]>(() => withDynamicItems(
  [...variableMap.value.entries()].map(([name, value]) => ({
    label: name,
    hint: value ? value.slice(0, 24) : '空值',
    action: () => insertVariable(name, 'url'),
  })),
  'url',
))

/** 把 {{name}} 插到输入框光标处 */
function insertVariable(name: string, where: 'url' | 'body') {
  const token = `{{${name}}}`
  const current = draft.value
  const element = where === 'url' ? urlInput.value : bodyInput.value
  const text = where === 'url' ? current.url : current.bodyText
  const start = element?.selectionStart ?? text.length
  const end = element?.selectionEnd ?? text.length
  const next = `${text.slice(0, start)}${token}${text.slice(end)}`
  if (where === 'url') current.url = next
  else current.bodyText = next
  void nextTick(() => {
    if (!element) return
    element.focus()
    const caret = start + token.length
    element.setSelectionRange(caret, caret)
  })
}

const bodyMissingVars = computed(() => unresolvedVariables(draft.value.bodyText))
const statusInfo = computed(() => {
  const current = currentResponse.value
  if (!current) return null
  const text = `${current.status}${current.statusText ? ' ' + current.statusText : ''}`
  return { tone: statusTone(current.status), label: text }
})
const bodyPlaceholder = computed(() => {
  switch (draft.value.bodyMode) {
    case 'json':
      return '{\n  "name": "示例"\n}'
    case 'form':
      return 'name=示例&page=1'
    default:
      return '输入原始请求体'
  }
})

function prettyText(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return text
  }
}

function looksJson(text: string): boolean {
  const trimmed = text.trim()
  if (!/^[[{]/.test(trimmed)) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

const currentRows = computed(() => (detailTab.value === 'params' ? draft.value.params : draft.value.headers))

/* ── 请求头：常用头、批量编辑、自动头提示 ─────────────────────── */

const headerPresets = [
  { label: 'Content-Type · JSON', key: 'Content-Type', value: 'application/json' },
  { label: 'Content-Type · 表单', key: 'Content-Type', value: 'application/x-www-form-urlencoded' },
  { label: 'Accept · JSON', key: 'Accept', value: 'application/json' },
  { label: 'Authorization · Bearer', key: 'Authorization', value: 'Bearer ' },
  { label: 'X-Requested-With', key: 'X-Requested-With', value: 'XMLHttpRequest' },
  { label: 'Cache-Control · no-cache', key: 'Cache-Control', value: 'no-cache' },
]

const headerPresetItems = computed<MenuItem[]>(() =>
  headerPresets.map(preset => ({
    label: preset.label,
    action: () => addPresetHeader(preset),
  })),
)

/** 自动附加的请求头：公共请求头（被请求内同名覆盖的不算）+ 由授权/请求体推导出来的 */
const autoHeaderList = computed(() => {
  const own = new Set(
    draft.value.headers.filter(row => row.enabled && row.key.trim()).map(row => row.key.trim().toLowerCase()),
  )
  const shared = enabledGlobalHeaders.value
    .filter(row => !own.has(row.name.toLowerCase()))
    .map(row => ({ name: row.name, value: row.value }))
  return [...shared, ...autoHeaders(draft.value)]
})
const showAuto = ref(true)
const bulkEdit = ref(false)
const bulkText = ref('')

watch(detailTab, () => {
  bulkEdit.value = false
})

function addPresetHeader(preset: (typeof headerPresets)[number]) {
  const rows = draft.value.headers
  if (rows.some(row => row.enabled && row.key.trim().toLowerCase() === preset.key.toLowerCase())) {
    push(`请求头里已有 ${preset.key}，如需修改请直接编辑`, 'warning')
    return
  }
  while (rows.length && !rows[rows.length - 1].key.trim() && !rows[rows.length - 1].value.trim()) {
    rows.pop()
  }
  const row = blankRow()
  row.key = preset.key
  row.value = preset.value
  rows.push(row, blankRow())
  push(`已添加 ${preset.key}`, 'success')
}

function openBulkEdit() {
  bulkText.value = rowsToBulkText(currentRows.value)
  bulkEdit.value = true
}

function applyBulkEdit() {
  // 批量文本只含 键: 值，按同名键把原来的描述带回来，避免批量编辑把备注清空
  const previousDesc = new Map(
    currentRows.value
      .filter(row => row.key.trim() && row.desc.trim())
      .map(row => [row.key.trim().toLowerCase(), row.desc]),
  )
  const rows = bulkTextToRows(bulkText.value)
  for (const row of rows) {
    const desc = previousDesc.get(row.key.trim().toLowerCase())
    if (desc) row.desc = desc
  }
  currentRows.value.splice(0, currentRows.value.length, ...rows)
  bulkEdit.value = false
  push('已应用批量编辑', 'success')
}

function cancelBulkEdit() {
  bulkEdit.value = false
}

/* ── 请求体：JSON 工具、表单字段、原始类型 ─────────────────────── */

const jsonError = computed(() => {
  if (draft.value.bodyMode !== 'json') return ''
  const text = draft.value.bodyText.trim()
  if (!text) return ''
  try {
    JSON.parse(text)
    return ''
  } catch (error) {
    return (error as Error).message
  }
})

const bodyMeta = computed(() => {
  const current = draft.value
  if (current.bodyMode === 'form') {
    const count = current.formFields.filter(row => row.enabled && row.key.trim()).length
    return `共 ${count} 个字段 · 按 application/x-www-form-urlencoded 编码`
  }
  if (current.bodyMode === 'json' || current.bodyMode === 'raw') {
    return `共 ${current.bodyText.length} 字符`
  }
  if (current.bodyMode === 'multipart') {
    const files = current.files.filter(row => row.enabled && row.key.trim() && row.token).length
    const fields = current.formFields.filter(row => row.enabled && row.key.trim()).length
    return `multipart/form-data · ${fields} 个文本字段 · ${files} 个文件`
  }
  return ''
})

/* ── multipart 文件字段 ──────────────────────────────────────── */
function addFileRow() {
  draft.value.files.push(blankFile())
}

async function chooseFile(row: FileRow) {
  const picked = await pickUploadFile()
  if (picked.canceled) return
  if (!picked.ok || !picked.token) {
    push(picked.error ?? '选择文件失败', 'error')
    return
  }
  if (row.token) void releaseUploadFile(row.token)
  row.token = picked.token
  row.fileName = picked.name ?? ''
  if (!row.key.trim()) row.key = 'file'
}

function removeFileRow(row: FileRow) {
  const rows = draft.value.files
  const index = rows.findIndex(item => item.id === row.id)
  if (index >= 0) rows.splice(index, 1)
  if (row.token) void releaseUploadFile(row.token)
}

const rawTypes = [
  { value: '', label: 'Content-Type：不设置' },
  { value: 'text/plain', label: 'text/plain' },
  { value: 'application/xml', label: 'application/xml' },
  { value: 'text/html', label: 'text/html' },
  { value: 'text/csv', label: 'text/csv' },
  { value: 'application/javascript', label: 'application/javascript' },
]

function parseBodyJson(pretty: boolean): boolean {
  const text = draft.value.bodyText.trim()
  if (!text) {
    push('请求体为空，先填写 JSON 内容', 'warning')
    return false
  }
  try {
    const parsed: unknown = JSON.parse(text)
    draft.value.bodyText = JSON.stringify(parsed, null, pretty ? 2 : 0)
    return true
  } catch (error) {
    push(`JSON 解析失败：${(error as Error).message}`, 'error')
    return false
  }
}

function formatBodyJson() {
  if (parseBodyJson(true)) push('已格式化 JSON', 'success')
}

function minifyBodyJson() {
  if (parseBodyJson(false)) push('已压缩 JSON', 'success')
}

function validateBodyJson() {
  const text = draft.value.bodyText.trim()
  if (!text) {
    push('请求体为空，先填写 JSON 内容', 'warning')
    return
  }
  if (jsonError.value) push(`JSON 语法错误：${jsonError.value}`, 'error')
  else push('JSON 语法正确', 'success')
}

const methodItems = computed<MenuItem[]>(() =>
  methods.map(method => ({
    label: method,
    hint: draft.value.method === method ? '当前' : '',
    action: () => {
      draft.value.method = method
    },
  })),
)

const moreItems = computed<MenuItem[]>(() => {
  const current = draft.value
  return [
    {
      label: '保存到全部接口',
      hint: shortcut('⌘S'),
      disabled: !current.url.trim(),
      action: () => saveCurrent(),
    },
    { label: '复制为 cURL', action: () => copyText(buildCurl(buildRequestPayload(current)), '已复制 cURL') },
    {
      label: '复制最终 URL',
      disabled: !finalUrl.value,
      action: () => copyText(finalUrl.value, '已复制最终 URL'),
    },
    {
      label: '从 URL 解析参数',
      disabled: !current.url.includes('?'),
      action: () => extractUrlParams(),
    },
    {
      label: '公共请求头与环境变量',
      hint: `${globalHeaderCount.value} / ${variableCount.value}`,
      action: () => openGlobals('headers'),
    },
    {
      label: '从响应提取变量',
      disabled: !parsedBody.value.ok,
      action: () => openExtract(),
    },
    {
      label: 'Cookie 管理',
      hint: cookieEnabled.value ? '自动携带' : '已关闭',
      action: () => openCookies(),
    },
    {
      label: '请求历史',
      hint: apiHistoryCount.value ? `${apiHistoryCount.value} 条` : '',
      action: () => { historyOpen.value = true },
    },
    {
      label: '复制响应体',
      disabled: !current.response?.body,
      action: () => copyText(current.response?.body ?? '', '已复制响应体'),
    },
    { label: '清空当前请求', danger: true, action: () => clearDraft(current) },
  ]
})

function createRequest() {
  addDraft()
  // 新建接口默认落到侧栏当前选中的目录
  draft.value.folderId = activeFolderId.value || ''
}

/** 抓包记录里这些头由运行时自动生成，转成请求时丢掉，避免固定住主机或长度 */
const CAPTURE_SKIP_HEADERS = new Set([
  'host', 'content-length', 'connection', 'accept-encoding', 'accept-language',
  'user-agent', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-ch-ua',
  'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'priority',
])

/** 抓包详情里的「在 API 请求中打开」：把方法、地址、请求头与请求体填进新的临时请求 */
function openCapturedRecord(record: CaptureRecord) {
  const next = appendDraft()
  next.method = (record.method || 'GET').toUpperCase()
  next.url = record.url
  const headers = Object.entries(record.request?.headers ?? {})
    .filter(([name]) => !name.startsWith(':') && !CAPTURE_SKIP_HEADERS.has(name.toLowerCase()))
    .map(([name, value]) => {
      const row = blankRow()
      row.key = name
      row.value = String(value)
      return row
    })
  next.headers = [...headers, blankRow()]
  const text = record.request?.text ?? ''
  if (text) {
    next.bodyMode = looksJson(text) ? 'json' : 'raw'
    next.bodyText = text
    const contentType = String(record.request?.headers?.['content-type'] ?? '')
    if (next.bodyMode === 'raw' && contentType) next.rawType = contentType.split(';')[0].trim()
  }
  // 地址里的查询串落进参数表，后续可在表格里改
  const { url, pairs } = splitUrlQuery(record.url)
  if (pairs.length) {
    next.url = url
    next.params = [
      ...pairs.map(pair => {
        const row = blankRow()
        row.key = pair.key
        row.value = pair.value
        return row
      }),
      blankRow(),
    ]
  }
  topTab.value = 'request'
  detailTab.value = 'params'
  push(`已把 ${next.method} ${record.host} 的请求填入新的临时请求`, 'success')
}

function saveCurrent() {
  const current = draft.value
  if (!current.url.trim()) {
    push('请先填写请求 URL，保存后才能从左侧再次打开', 'warning')
    urlInput.value?.focus()
    return
  }
  const item = saveDraft(current)
  if (!item) return
  push(`已保存「${item.name}」到全部接口`, 'success')
}

function addDraft() {
  appendDraft()
  detailTab.value = 'params'
}

function resetRows(rows: KeyValueRow[]) {
  rows.splice(0, rows.length, blankRow(), blankRow())
  push('已清空列表')
}

/** 剪贴板兜底：非安全上下文或权限被拒时退回 execCommand */
function fallbackCopy(text: string): boolean {
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

async function copyText(text: string, notice: string) {
  if (!text) {
    push('没有可复制的内容', 'warning')
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    push(notice, 'success')
    return
  } catch {
    /* 继续尝试兜底方案 */
  }
  if (fallbackCopy(text)) push(notice, 'success')
  else push('复制失败，请手动选择文本', 'error')
}

/** 响应保存的文件名：按 Content-Type 猜扩展名，带时间戳避免覆盖 */
function responseFileName(response: ApiResponse): string {
  const type = (response.contentType || '').toLowerCase()
  const ext = type.includes('json') ? 'json'
    : type.includes('html') ? 'html'
      : type.includes('xml') ? 'xml'
        : type.includes('csv') ? 'csv'
          : type.includes('javascript') ? 'js'
            : 'txt'
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  return `response-${stamp}.${ext}`
}

async function saveResponse() {
  const response = currentResponse.value
  if (!response?.body) {
    push('响应内容为空，无法保存', 'warning')
    return
  }
  const result = await saveResponseFile({ content: response.body, fileName: responseFileName(response) })
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '保存响应失败', 'error')
    return
  }
  push(result.path ? `已保存到 ${result.path}` : '已保存响应内容', 'success')
}

function copyRows(rows: KeyValueRow[], kind: 'param' | 'header') {
  const lines = rows
    .filter(row => row.key.trim())
    .map(row => (kind === 'param' ? `${row.key.trim()}=${row.value}` : `${row.key.trim()}: ${row.value}`))
  if (!lines.length) {
    push('列表为空，没有可复制的内容', 'warning')
    return
  }
  void copyText(lines.join('\n'), `已复制 ${lines.length} 项`)
}

function clearDraft(target: RequestDraft) {
  resetDraft(target)
  push('已清空当前请求')
}

/** 实际发送的载荷：先替换环境变量，再附加公共请求头（请求内同名优先） */
function buildRequestPayload(target: RequestDraft) {
  const payload = payloadOf(withVariables(target))
  payload.headers = mergeGlobalHeaders(payload.headers)
  return payload
}

function newRequestId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 取消正在进行的请求 */
function cancelSend() {
  const current = draft.value
  const id = current.requestId
  if (!id) return
  current.requestId = ''
  void cancelApiRequest(id)
}

/** 把本次发送结果写进请求历史（含可恢复的请求配置） */
function rememberRequest(
  target: RequestDraft,
  payload: ReturnType<typeof payloadOf>,
  result: { ok: boolean; status?: number; elapsed?: number; size?: number; error?: string },
) {
  recordHistory({
    name: target.name.trim() || '未命名接口',
    method: payload.method,
    url: payload.url,
    status: typeof result.status === 'number' ? result.status : 0,
    elapsed: result.elapsed ?? 0,
    size: result.size ?? 0,
    error: result.ok && typeof result.status === 'number' ? '' : (result.error || '请求失败'),
    config: configOf(target),
  })
}

async function send() {
  const current = draft.value
  if (current.sending) return
  const resolvedUrl = buildUrl(withVariables(current))
  if (!resolvedUrl) {
    push('请输入请求 URL', 'warning')
    urlInput.value?.focus()
    return
  }
  const missingInUrl = unresolvedVariables(resolvedUrl)
  if (missingInUrl.length) {
    push(`URL 里的变量未定义：${missingInUrl.join('、')}`, 'warning')
    openGlobals('variables')
    return
  }
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    push('URL 需以 http:// 或 https:// 开头', 'warning')
    urlInput.value?.focus()
    return
  }

  const payload = buildRequestPayload(current)
  const missing = [...new Set([
    ...unresolvedVariables(payload.body),
    ...unresolvedVariables(Object.values(payload.headers).join('\n')),
  ])]
  if (missing.length) push(`有未定义的变量：${missing.join('、')}，将按原文发送`, 'warning')

  if (current.bodyMode === 'multipart' && !payload.files?.length && !payload.formFields?.length) {
    push('multipart 请求还没有任何文本字段或文件', 'warning')
    detailTab.value = 'body'
    return
  }

  // JSON 请求体语法错误时先确认：默认拦下，避免把明显不合法的内容发出去
  if (current.bodyMode === 'json' && jsonError.value) {
    const proceed = await confirmDialog({
      title: '请求体 JSON 语法有误',
      description: '按当前内容发送，服务端大概率直接返回 400。',
      detail: jsonError.value,
      confirmLabel: '仍然发送',
      cancelLabel: '返回修改',
    })
    if (!proceed) {
      detailTab.value = 'body'
      return
    }
  }

  const requestId = newRequestId()
  current.requestId = requestId
  current.sending = true
  current.error = ''
  current.response = null
  responseTab.value = 'body'
  const result = await sendApiRequest({
    ...payload,
    id: requestId,
    timeout: timeoutSeconds.value * 1000,
    useCookies: cookieEnabled.value,
  })
  current.requestId = ''
  current.sending = false

  if (result.error === '请求已取消') {
    push('已取消请求')
    return
  }
  rememberRequest(current, payload, result)
  if (!result.ok || typeof result.status !== 'number') {
    current.error = result.error || '请求失败'
    push(current.error, 'error')
    return
  }
  // 主进程回传的是本次显式设置的头，这里再补齐伪头与运行时默认头，对齐 DevTools 的展示
  const requestHeaderRows = describeRequestHeaders(
    payload,
    result.requestHeaders?.length ? result.requestHeaders : headerListOf(payload.headers),
  )
  if (result.cookieHeader) {
    // 自动携带的 Cookie 排在 Host 之后，标记为「自动」
    const index = requestHeaderRows[0]?.name === 'Host' ? 1 : 0
    requestHeaderRows.splice(index, 0, { name: 'Cookie', value: result.cookieHeader, auto: true })
  }

  current.response = {
    status: result.status,
    statusText: result.statusText ?? '',
    headers: result.headers ?? [],
    requestHeaders: requestHeaderRows,
    body: result.body ?? '',
    contentType: result.contentType ?? '',
    size: result.size ?? 0,
    truncated: Boolean(result.truncated),
    elapsed: result.elapsed ?? 0,
  }
  push(
    `请求完成 · ${result.status} · ${result.elapsed ?? 0} ms`,
    result.status >= 400 ? 'warning' : 'success',
  )
  if (assertionOutcomes.value.length) {
    const failed = assertionOutcomes.value.filter(item => !item.pass).length
    if (failed) push(`断言未通过 ${failed} 项，可在「断言」标签查看实际值`, 'warning')
  }
}

/** 把查询参数合并进「参数」表：同名以传入值为准，其余追加，末尾保留一个空行 */
function applyUrlParams(baseUrl: string, pairs: { key: string; value: string }[]) {
  const current = draft.value
  const meaningful = current.params.filter(row => row.key.trim() || row.value.trim())
  const added: KeyValueRow[] = []
  for (const pair of pairs) {
    const existing = meaningful.find(row => row.key.trim() === pair.key)
    if (existing) {
      existing.value = pair.value
      existing.enabled = true
      continue
    }
    const row = blankRow()
    row.key = pair.key
    row.value = pair.value
    added.push(row)
  }
  current.params = [...meaningful, ...added, blankRow()]
  current.url = baseUrl
  detailTab.value = 'params'
  push(
    added.length
      ? `已把 ${pairs.length} 个查询参数拆到「参数」表`
      : `${pairs.length} 个查询参数已同步到「参数」表`,
    'success',
  )
}

/** 手动把当前 URL 里的查询串拆到参数表 */
function extractUrlParams() {
  const { url, pairs } = splitUrlQuery(draft.value.url)
  if (!pairs.length) {
    push('当前 URL 里没有查询参数', 'warning')
    return
  }
  applyUrlParams(url, pairs)
}

function onUrlPaste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text') ?? ''
  if (/^\s*curl(\.exe)?\s/i.test(text)) {
    const parsed = parseCurl(text)
    if (!parsed) return
    event.preventDefault()
    const current = draft.value
    current.method = parsed.method
    current.url = parsed.url
    if (parsed.headers.length) {
      const rows: KeyValueRow[] = parsed.headers.map(header => {
        const row = blankRow()
        row.key = header.name
        row.value = header.value
        return row
      })
      rows.push(blankRow())
      current.headers = rows
    }
    if (parsed.body) {
      current.bodyMode = looksJson(parsed.body) ? 'json' : 'raw'
      current.bodyText = parsed.body
    }
    push('已解析 cURL 并填充请求', 'success')
    return
  }

  // 粘贴的是带查询串的普通地址：自动把 query 拆到参数表，地址本身只留路径
  const trimmed = text.trim()
  if (!/^https?:\/\//i.test(trimmed) || trimmed.includes('\n')) return
  const { url, pairs } = splitUrlQuery(trimmed)
  if (!pairs.length) return
  event.preventDefault()
  applyUrlParams(url, pairs)
}

function onUrlKeydown(event: KeyboardEvent) {
  if (event.key !== 'Enter') return
  event.preventDefault()
  void send()
}

function onKeydown(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey)) return
  const key = event.key.toLowerCase()
  if (key === 'enter') {
    event.preventDefault()
    void send()
    return
  }
  if (key === 's') {
    event.preventDefault()
    saveCurrent()
  }
}

/* ── 请求配置 / 响应区 拖拽分栏 ─────────────────────────────────── */

const WIDTH_KEY = 'dataforge.apiDetailWidth'
const workspaceRef = ref<HTMLElement>()
const detailWidth = ref(loadDetailWidth())
const resizing = ref(false)

function loadDetailWidth(): number {
  const raw = Number(window.localStorage.getItem(WIDTH_KEY))
  return Number.isFinite(raw) && raw >= 25 && raw <= 75 ? raw : 50
}

const detailStyle = computed(() => ({ flex: `0 0 ${detailWidth.value}%` }))

function resetDetailWidth() {
  detailWidth.value = 50
  window.localStorage.removeItem(WIDTH_KEY)
}

function startResize(event: MouseEvent) {
  event.preventDefault()
  const workspace = workspaceRef.value
  if (!workspace) return
  resizing.value = true
  document.body.classList.add('is-resizing-api')
  const rect = workspace.getBoundingClientRect()
  const onMove = (moveEvent: MouseEvent) => {
    const percent = ((moveEvent.clientX - rect.left) / rect.width) * 100
    detailWidth.value = Math.round(Math.min(75, Math.max(25, percent)) * 10) / 10
  }
  const onUp = () => {
    resizing.value = false
    document.body.classList.remove('is-resizing-api')
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    window.localStorage.setItem(WIDTH_KEY, String(detailWidth.value))
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
}

function onResizerKeydown(event: KeyboardEvent) {
  const step = event.shiftKey ? 5 : 1
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    detailWidth.value = Math.max(25, detailWidth.value - step)
    window.localStorage.setItem(WIDTH_KEY, String(detailWidth.value))
    return
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault()
    detailWidth.value = Math.min(75, detailWidth.value + step)
    window.localStorage.setItem(WIDTH_KEY, String(detailWidth.value))
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    resetDetailWidth()
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <section class="api-page" aria-label="接口测试">
    <div class="api-top-tabs" role="tablist">
      <button
        v-for="tab in topTabs"
        :key="tab.id"
        type="button"
        role="tab"
        class="api-top-tab"
        :class="{ 'is-active': topTab === tab.id }"
        :aria-selected="topTab === tab.id"
        @click="topTab = tab.id"
      >
        {{ tab.label }}
      </button>
    </div>

    <ApiGlobalsDialog v-model:open="globalsOpen" :tab="globalsTab" />
    <ApiCookiesDialog v-model:open="cookiesOpen" />
    <ApiHistoryDialog v-model:open="historyOpen" @reuse="reuseHistoryEntryAndClose" />
    <ApiExtractDialog v-model:open="extractOpen" :json="bodyJson" :path="extractPath" />

    <CapturePanel v-if="topTab === 'capture'" @open-request="openCapturedRecord" />

    <div v-else-if="topTab === 'request'" class="api-shell">
      <ApiSidebar
        v-if="!sidebarCollapsed"
        @new="createRequest"
        @collapse="sidebarCollapsed = true"
      />
      <div v-else class="api-side-rail">
        <button
          class="api-side-expand"
          type="button"
          title="展开接口列表"
          aria-label="展开接口列表"
          @click="sidebarCollapsed = false"
        >
          <PanelLeftOpen :size="14" :stroke-width="1.8" />
        </button>
      </div>

      <div class="api-main">
      <div class="api-request-bar">
        <div class="api-request-tabs" role="tablist">
          <button
            v-for="item in drafts"
            :key="item.id"
            type="button"
            role="tab"
            class="api-request-tab"
            :class="{ 'is-active': item.id === activeId }"
            :aria-selected="item.id === activeId"
            @click="activeId = item.id"
          >
            <span class="api-request-method" :class="'is-' + item.method.toLowerCase()">{{ item.method }}</span>
            <span class="api-request-name">{{ item.name || '未命名' }}</span>
            <span v-if="isDirty(item)" class="api-request-dirty" title="有未保存修改"></span>
            <span
              class="api-request-close"
              role="button"
              tabindex="0"
              title="关闭请求"
              @click.stop="closeDraft(item.id)"
              @keydown.enter.stop="closeDraft(item.id)"
            >
              <X :size="11" :stroke-width="2" />
            </span>
          </button>
        </div>
        <button class="api-add-request" type="button" title="新建请求" @click="addDraft">
          <Plus :size="14" :stroke-width="1.8" />
        </button>
      </div>

      <div class="api-composer">
        <div class="api-name-row">
          <input v-model="draft.name" class="api-name-input" spellcheck="false" aria-label="请求名称" />
          <span
            class="api-doc-state"
            :class="{ 'is-dirty': dirty, 'is-saved': draft.savedId && !dirty }"
            :title="draft.savedId ? '已收录到左侧全部接口' : '尚未保存到全部接口'"
          >
            <span class="api-doc-dot"></span>
            {{ docState }}
          </span>
        </div>

        <div class="api-url-row">
          <PopoverMenu :items="methodItems" trigger-class="api-method-btn" align="start" title="请求方法">
            <span class="api-method-text" :class="'is-' + draft.method.toLowerCase()">{{ draft.method }}</span>
            <ChevronDown :size="12" :stroke-width="1.8" />
          </PopoverMenu>

          <input
            ref="urlInput"
            v-model="draft.url"
            class="api-url-input"
            spellcheck="false"
            placeholder="输入请求 URL，或粘贴 cURL"
            aria-label="请求 URL"
            @paste="onUrlPaste"
            @keydown="onUrlKeydown"
          />

          <button
            class="api-send-btn"
            :class="{ 'is-cancel': draft.sending }"
            type="button"
            :title="draft.sending ? '取消正在进行的请求' : '发送请求（Ctrl+Enter）'"
            @click="draft.sending ? cancelSend() : send()"
          >
            <Loader2 v-if="draft.sending" class="api-spin" :size="13" :stroke-width="2" />
            <span>{{ draft.sending ? '取消' : '发送' }}</span>
          </button>

          <button
            class="api-save-btn"
            type="button"
            :title="`保存到全部接口（${shortcut('⌘S')}）`"
            @click="saveCurrent"
          >
            <Save :size="13" :stroke-width="1.8" />
            <span>保存</span>
          </button>

          <PopoverMenu
            :items="urlVariableItems"
            trigger-class="api-tool-btn is-icon"
            panel-class="is-wide"
            align="end"
            :title="`插入环境变量（已定义 ${variableCount} 个）`"
          >
            <Braces :size="13" :stroke-width="1.8" />
          </PopoverMenu>

          <PopoverMenu
            :items="environmentItems"
            trigger-class="api-tool-btn"
            align="end"
            :title="`当前环境：${environmentLabel}（点击切换 dev / test / prod）`"
          >
            <Globe :size="13" :stroke-width="1.8" />
            <span>{{ environmentLabel }}</span>
          </PopoverMenu>

          <button
            class="api-tool-btn"
            type="button"
            :title="`公共请求头 ${globalHeaderCount} 条 · 环境变量 ${variableCount} 个${activeEnvironment ? '（含环境 ' + activeEnvironment.name + ' 的覆盖值）' : ''}`"
            @click="openGlobals('headers')"
          >
            <SlidersHorizontal :size="13" :stroke-width="1.8" />
            <span>公共</span>
            <span v-if="globalHeaderCount + variableCount" class="api-tab-count">{{ globalHeaderCount + variableCount }}</span>
          </button>

          <PopoverMenu :items="moreItems" trigger-class="api-tool-btn" align="end" title="更多操作">
            <span>更多</span>
          </PopoverMenu>

          <button
            class="api-collapse-btn"
            type="button"
            :title="detailCollapsed ? '展开请求详情' : '收起请求详情'"
            @click="detailCollapsed = !detailCollapsed"
          >
            <ChevronRight :size="14" :stroke-width="1.8" :class="{ 'is-flipped': !detailCollapsed }" />
          </button>
        </div>

        <div
          v-if="showFinalUrl"
          class="api-url-preview"
          :class="{ 'is-warning': finalUrlMissingVars.length > 0 }"
        >
          <span class="api-url-preview-label">最终地址</span>
          <code class="api-url-preview-value" :title="finalUrl">{{ finalUrl }}</code>
          <span v-if="finalUrlMissingVars.length" class="api-url-preview-warn">
            未定义变量：{{ finalUrlMissingVars.join('、') }}
          </span>
          <button class="api-mini-tool" type="button" title="复制最终地址" @click="copyText(finalUrl, '已复制最终 URL')">
            复制
          </button>
        </div>
      </div>

      <div ref="workspaceRef" class="api-workspace">
        <section v-if="!detailCollapsed" class="api-detail" :style="detailStyle" aria-label="请求配置">
          <div class="api-detail-tabs" role="tablist">
            <button
              v-for="tab in detailTabs"
              :key="tab.id"
              type="button"
              role="tab"
              class="api-detail-tab"
              :class="{ 'is-active': detailTab === tab.id }"
              :aria-selected="detailTab === tab.id"
              @click="detailTab = tab.id"
            >
              {{ tab.label }}
            </button>
          </div>

          <div class="api-detail-body">
            <template v-if="detailTab === 'params' || detailTab === 'headers'">
              <div class="api-kv-toolbar">
                <span class="api-kv-title">{{ detailTab === 'params' ? '查询参数' : '请求头列表' }}</span>
                <div class="api-kv-actions">
                  <PopoverMenu
                    v-if="detailTab === 'headers' && !bulkEdit"
                    :items="headerPresetItems"
                    trigger-class="api-mini-tool"
                    align="end"
                    title="常用请求头"
                  >
                    <span>常用</span>
                  </PopoverMenu>
                  <button
                    v-if="!bulkEdit"
                    class="api-mini-tool"
                    type="button"
                    title="以多行文本方式批量编辑"
                    @click="openBulkEdit"
                  >
                    批量编辑
                  </button>
                  <button
                    class="api-icon-btn"
                    type="button"
                    title="复制列表"
                    @click="copyRows(currentRows, detailTab === 'params' ? 'param' : 'header')"
                  >
                    <Copy :size="12" :stroke-width="1.8" />
                  </button>
                  <button class="api-icon-btn" type="button" title="清空列表" @click="resetRows(currentRows)">
                    <Trash2 :size="12" :stroke-width="1.8" />
                  </button>
                </div>
              </div>

              <div v-if="bulkEdit" class="api-bulk">
                <textarea
                  v-model="bulkText"
                  class="api-bulk-text"
                  spellcheck="false"
                  placeholder="每行一条，支持 Key: Value 或 Key=Value"
                  aria-label="批量编辑"
                />
                <div class="api-bulk-actions">
                  <button class="api-mini-tool is-strong" type="button" @click="applyBulkEdit">应用</button>
                  <button class="api-mini-tool" type="button" @click="cancelBulkEdit">取消</button>
                  <span class="api-bulk-hint">应用后替换整个列表</span>
                </div>
              </div>
              <ApiKvTable
                v-else
                :rows="currentRows"
                :key-placeholder="detailTab === 'params' ? '参数名' : '头名称'"
                :value-placeholder="detailTab === 'params' ? '参数值' : '头值'"
                :name-options="detailTab === 'headers' ? COMMON_HEADER_NAMES : undefined"
              />

              <div v-if="detailTab === 'headers'" class="api-auto">
                <button class="api-auto-toggle" type="button" @click="showAuto = !showAuto">
                  <ChevronRight :size="11" :stroke-width="1.8" :class="{ 'is-flipped': showAuto }" />
                  自动生成的请求头
                  <span class="api-tab-count">{{ autoHeaderList.length }}</span>
                </button>
                <ul v-if="showAuto" class="api-auto-list">
                  <li v-if="!autoHeaderList.length">当前没有自动附加的请求头</li>
                  <li v-for="header in autoHeaderList" :key="header.name">
                    <span class="api-auto-name">{{ header.name }}</span>
                    <span class="api-auto-value">{{ header.value }}</span>
                  </li>
                </ul>
              </div>
            </template>

            <template v-else-if="detailTab === 'body'">
              <div class="api-mode-row">
                <button
                  v-for="mode in bodyModes"
                  :key="mode.id"
                  type="button"
                  class="api-mode-btn"
                  :class="{ 'is-active': draft.bodyMode === mode.id }"
                  @click="draft.bodyMode = mode.id"
                >
                  {{ mode.label }}
                </button>
              </div>

              <template v-if="draft.bodyMode === 'json'">
                <div class="api-kv-toolbar">
                  <span class="api-kv-title">JSON 请求体</span>
                  <div class="api-kv-actions">
                    <PopoverMenu
                      :items="variableItems"
                      trigger-class="api-mini-tool"
                      panel-class="is-wide"
                      align="end"
                      title="插入环境变量"
                    >
                      <Braces :size="11" :stroke-width="1.8" />
                      <span>变量</span>
                    </PopoverMenu>
                    <button class="api-mini-tool" type="button" title="格式化 JSON" @click="formatBodyJson">格式化</button>
                    <button class="api-mini-tool" type="button" title="压缩为单行" @click="minifyBodyJson">压缩</button>
                    <button class="api-mini-tool" type="button" title="检查 JSON 语法" @click="validateBodyJson">校验</button>
                  </div>
                </div>
                <textarea
                  ref="bodyInput"
                  v-model="draft.bodyText"
                  class="api-body-textarea"
                  spellcheck="false"
                  :placeholder="bodyPlaceholder"
                  aria-label="JSON 请求体"
                />
                <p v-if="jsonError" class="api-json-error">JSON 语法错误：{{ jsonError }}</p>
              </template>

              <template v-else-if="draft.bodyMode === 'form'">
                <div class="api-kv-toolbar">
                  <span class="api-kv-title">表单字段</span>
                  <div class="api-kv-actions">
                    <button
                      class="api-icon-btn"
                      type="button"
                      title="复制字段"
                      @click="copyRows(draft.formFields, 'param')"
                    >
                      <Copy :size="12" :stroke-width="1.8" />
                    </button>
                    <button class="api-icon-btn" type="button" title="清空字段" @click="resetRows(draft.formFields)">
                      <Trash2 :size="12" :stroke-width="1.8" />
                    </button>
                  </div>
                </div>
                <ApiKvTable :rows="draft.formFields" key-placeholder="字段名" value-placeholder="字段值" />
              </template>

              <template v-else-if="draft.bodyMode === 'raw'">
                <div class="api-kv-toolbar">
                  <span class="api-kv-title">原始请求体</span>
                  <div class="api-kv-actions">
                    <PopoverMenu
                      :items="variableItems"
                      trigger-class="api-mini-tool"
                      panel-class="is-wide"
                      align="end"
                      title="插入环境变量"
                    >
                      <Braces :size="11" :stroke-width="1.8" />
                      <span>变量</span>
                    </PopoverMenu>
                    <select v-model="draft.rawType" class="api-raw-type" aria-label="Content-Type">
                      <option v-for="item in rawTypes" :key="item.value" :value="item.value">{{ item.label }}</option>
                    </select>
                  </div>
                </div>
                <textarea
                  ref="bodyInput"
                  v-model="draft.bodyText"
                  class="api-body-textarea"
                  spellcheck="false"
                  :placeholder="bodyPlaceholder"
                  aria-label="原始请求体"
                />
              </template>

              <template v-else-if="draft.bodyMode === 'multipart'">
                <div class="api-kv-toolbar">
                  <span class="api-kv-title">文本字段</span>
                  <div class="api-kv-actions">
                    <button class="api-icon-btn" type="button" title="清空字段" @click="resetRows(draft.formFields)">
                      <Trash2 :size="12" :stroke-width="1.8" />
                    </button>
                  </div>
                </div>
                <ApiKvTable
                  :rows="draft.formFields"
                  key-placeholder="字段名"
                  value-placeholder="字段值"
                  :show-desc="false"
                />

                <div class="api-kv-toolbar">
                  <span class="api-kv-title">文件</span>
                  <div class="api-kv-actions">
                    <button class="api-mini-tool" type="button" @click="addFileRow">添加文件</button>
                  </div>
                </div>
                <table class="api-kv-table">
                  <thead>
                    <tr>
                      <th class="is-check"><span class="api-sr-only">启用</span></th>
                      <th>字段名</th>
                      <th>文件</th>
                      <th class="is-row-action"><span class="api-sr-only">操作</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in draft.files" :key="row.id">
                      <td class="is-check">
                        <input v-model="row.enabled" class="api-check" type="checkbox" :aria-label="`启用 ${row.key || '文件'}`" />
                      </td>
                      <td>
                        <input v-model="row.key" class="api-cell-input" spellcheck="false" placeholder="字段名，如 file" />
                      </td>
                      <td>
                        <button class="api-file-pick" type="button" :title="row.fileName || '选择文件'" @click="chooseFile(row)">
                          {{ row.fileName || '选择文件' }}
                        </button>
                      </td>
                      <td class="is-row-action">
                        <button class="api-row-remove" type="button" title="移除该文件" @click="removeFileRow(row)">
                          <Trash2 :size="12" :stroke-width="1.8" />
                        </button>
                      </td>
                    </tr>
                    <tr v-if="!draft.files.length">
                      <td colspan="4" class="api-file-empty">还没有选择文件，点右上角「添加文件」</td>
                    </tr>
                  </tbody>
                </table>
                <p class="api-panel-tip">
                  文件在发送时由主进程读取，重启应用后需重新选择；单个文件上限 32 MB，多个文件合计同样不能超过 32 MB。
                </p>
              </template>

              <p v-else class="api-panel-tip">该请求不携带请求体</p>
              <p
                v-if="bodyMissingVars.length && (draft.bodyMode === 'json' || draft.bodyMode === 'raw')"
                class="api-json-error"
              >
                请求体引用了未定义变量：{{ bodyMissingVars.join('、') }}，发送时会按原文发出
              </p>
              <p v-if="bodyMeta" class="api-body-meta">{{ bodyMeta }}</p>
            </template>

            <template v-else-if="detailTab === 'assert'">
              <div class="api-kv-toolbar">
                <span class="api-kv-title">断言：发送后自动校验</span>
                <div class="api-kv-actions">
                  <button class="api-mini-tool" type="button" title="新增一条断言" @click="addAssertion">新增</button>
                </div>
              </div>
              <table class="api-kv-table">
                <thead>
                  <tr>
                    <th class="is-check"><span class="api-sr-only">启用</span></th>
                    <th>来源</th>
                    <th>路径</th>
                    <th>条件</th>
                    <th>期望值</th>
                    <th class="is-row-action"><span class="api-sr-only">操作</span></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in draft.assertions" :key="row.id">
                    <td class="is-check">
                      <input v-model="row.enabled" class="api-check" type="checkbox" :aria-label="`启用断言 ${row.id}`" />
                    </td>
                    <td>
                      <select v-model="row.source" class="api-cell-input api-cell-select" aria-label="断言来源">
                        <option v-for="item in assertionSources" :key="item.id" :value="item.id">{{ item.label }}</option>
                      </select>
                    </td>
                    <td>
                      <input
                        v-if="row.source === 'path'"
                        v-model="row.path"
                        class="api-cell-input"
                        spellcheck="false"
                        placeholder="data.code"
                      />
                      <span v-else class="api-cell-empty">—</span>
                    </td>
                    <td>
                      <select v-model="row.operator" class="api-cell-input api-cell-select" aria-label="比较方式">
                        <option v-for="item in assertionOperators" :key="item.id" :value="item.id">{{ item.label }}</option>
                      </select>
                    </td>
                    <td>
                      <input
                        v-model="row.expected"
                        class="api-cell-input"
                        spellcheck="false"
                        :placeholder="row.source === 'status' ? '200' : row.source === 'elapsed' ? '500' : '期望值'"
                        @input="ensureAssertionRow"
                      />
                    </td>
                    <td class="is-row-action">
                      <button class="api-row-remove" type="button" title="删除该断言" @click="removeAssertion(row.id)">
                        <Trash2 :size="12" :stroke-width="1.8" />
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>

              <template v-if="assertionOutcomes.length">
                <div class="api-kv-toolbar">
                  <span class="api-kv-title">
                    上次结果：{{ assertionOutcomes.length - assertionFailed }}/{{ assertionOutcomes.length }} 通过
                  </span>
                </div>
                <ul class="api-assert-results">
                  <li v-for="item in assertionOutcomes" :key="item.row.id" :class="item.pass ? 'is-pass' : 'is-fail'">
                    <span class="api-assert-flag">{{ item.pass ? '通过' : '失败' }}</span>
                    <span class="api-assert-desc">
                      {{ assertionSourceLabel(item.row) }}<template v-if="item.row.source === 'path'"> · {{ item.row.path }}</template>
                      {{ assertionOperatorLabel(item.row) }} {{ item.row.expected }}
                    </span>
                    <span class="api-assert-actual">实际：{{ item.actual }}</span>
                  </li>
                </ul>
              </template>
              <p v-else class="api-panel-tip">还没有断言：选来源、填期望值，发送后会自动校验。</p>
            </template>

            <template v-else-if="detailTab === 'auth'">
              <div class="api-mode-row">
                <button
                  v-for="mode in authModes"
                  :key="mode.id"
                  type="button"
                  class="api-mode-btn"
                  :class="{ 'is-active': draft.authMode === mode.id }"
                  @click="draft.authMode = mode.id"
                >
                  {{ mode.label }}
                </button>
              </div>
              <div v-if="draft.authMode === 'bearer'" class="api-field">
                <label class="api-field-label" for="api-auth-token">Token</label>
                <input
                  id="api-auth-token"
                  v-model="draft.authToken"
                  class="api-field-input"
                  spellcheck="false"
                  placeholder="输入 Bearer Token"
                />
              </div>
              <template v-else-if="draft.authMode === 'basic'">
                <div class="api-field">
                  <label class="api-field-label" for="api-auth-user">用户名</label>
                  <input id="api-auth-user" v-model="draft.authUser" class="api-field-input" spellcheck="false" placeholder="用户名" />
                </div>
                <div class="api-field">
                  <label class="api-field-label" for="api-auth-password">密码</label>
                  <input
                    id="api-auth-password"
                    v-model="draft.authPassword"
                    class="api-field-input"
                    type="password"
                    placeholder="密码"
                  />
                </div>
              </template>
              <p v-else class="api-panel-tip">该请求不携带授权信息</p>
            </template>

            <template v-else-if="detailTab === 'script'">
              <p class="api-panel-tip">脚本功能规划中：后续可在此编写请求前置与后置脚本。</p>
            </template>

            <template v-else>
              <ul class="api-setting-list">
                <li>
                  <span>请求超时</span>
                  <span class="api-setting-value">
                    <strong>{{ timeoutSeconds }} 秒</strong>
                    <button class="api-mini-tool" type="button" @click="openGlobals('request')">调整</button>
                  </span>
                </li>
                <li><span>跟随重定向</span><strong>开启（逐跳校验）</strong></li>
                <li><span>请求通道</span><strong>{{ hasDesktopHttp ? '主进程代理' : '浏览器 fetch' }}</strong></li>
                <li>
                  <span>公共请求头</span>
                  <span class="api-setting-value">
                    <strong>{{ globalHeaderCount }} 条</strong>
                    <button class="api-mini-tool" type="button" @click="openGlobals('headers')">配置</button>
                  </span>
                </li>
                <li>
                  <span>环境变量</span>
                  <span class="api-setting-value">
                    <strong>{{ variableCount }} 个</strong>
                    <button class="api-mini-tool" type="button" @click="openGlobals('variables')">配置</button>
                  </span>
                </li>
                <li>
                  <span>Cookie</span>
                  <span class="api-setting-value">
                    <strong>{{ cookieEnabled ? '自动携带' : '不携带' }}</strong>
                    <button class="api-mini-tool" type="button" @click="openCookies">管理</button>
                  </span>
                </li>
              </ul>
              <p class="api-panel-tip">
                公共请求头会附加到每个请求；环境变量用 <code v-pre>{{name}}</code> 在 URL、参数、请求头与请求体里引用，发送前替换。
              </p>
            </template>
          </div>
        </section>

        <div
          v-if="!detailCollapsed"
          class="api-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整请求配置与响应区宽度"
          title="拖动调整宽度（双击复位）"
          tabindex="0"
          @mousedown="startResize"
          @dblclick="resetDetailWidth"
          @keydown="onResizerKeydown"
        >
          <i></i><i></i><i></i>
        </div>

        <section class="api-response" aria-label="响应结果">
          <template v-if="currentResponse">
            <div class="api-response-bar">
              <span class="api-status" :class="'is-' + statusInfo?.tone">{{ statusInfo?.label }}</span>
              <span class="api-response-meta">{{ currentResponse.elapsed }} ms</span>
              <span class="api-response-meta">{{ formatSize(currentResponse.size) }}</span>
              <span v-if="currentResponse.truncated" class="api-response-meta is-warning">内容已截断</span>
              <span
                v-if="assertionOutcomes.length"
                class="api-response-meta"
                :class="{ 'is-warning': assertionFailed > 0 }"
                :title="`断言 ${assertionOutcomes.length - assertionFailed}/${assertionOutcomes.length} 通过`"
              >
                断言 {{ assertionOutcomes.length - assertionFailed }}/{{ assertionOutcomes.length }}
              </span>
              <span class="api-response-spacer" />
              <button
                class="api-icon-btn"
                type="button"
                title="复制响应体"
                @click="copyText(currentResponse.body, '已复制响应体')"
              >
                <Copy :size="12" :stroke-width="1.8" />
              </button>
            </div>

            <div class="api-response-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                class="api-detail-tab"
                :class="{ 'is-active': responseTab === 'body' }"
                :aria-selected="responseTab === 'body'"
                @click="responseTab = 'body'"
              >
                响应体
              </button>
              <button
                type="button"
                role="tab"
                class="api-detail-tab"
                :class="{ 'is-active': responseTab === 'headers' }"
                :aria-selected="responseTab === 'headers'"
                @click="responseTab = 'headers'"
              >
                响应头
                <span class="api-tab-count">{{ currentResponse.headers.length }}</span>
              </button>
              <button
                type="button"
                role="tab"
                class="api-detail-tab"
                :class="{ 'is-active': responseTab === 'requestHeaders' }"
                :aria-selected="responseTab === 'requestHeaders'"
                @click="responseTab = 'requestHeaders'"
              >
                请求头
                <span class="api-tab-count">{{ currentResponse.requestHeaders?.length ?? 0 }}</span>
              </button>
            </div>

            <div v-if="responseTab === 'body'" class="api-response-body-wrap">
              <div v-if="currentResponse.body" class="api-body-toolbar">
                <div class="api-body-modes" role="tablist" aria-label="响应体视图">
                  <button
                    class="api-mini-tool"
                    :class="{ 'is-strong': showTree }"
                    type="button"
                    role="tab"
                    :aria-selected="showTree"
                    :disabled="!canTree"
                    :title="canTree ? '按 JSON 结构折叠查看' : '响应不是 JSON，无法以树形展示'"
                    @click="bodyView = 'tree'"
                  >
                    树形
                  </button>
                  <button
                    class="api-mini-tool"
                    :class="{ 'is-strong': !showTree }"
                    type="button"
                    role="tab"
                    :aria-selected="!showTree"
                    @click="bodyView = 'raw'"
                  >
                    原文
                  </button>
                </div>
                <div class="api-body-search">
                  <Search :size="11" :stroke-width="1.8" />
                  <input
                    v-model="bodySearch"
                    type="text"
                    spellcheck="false"
                    placeholder="搜索响应内容"
                    aria-label="搜索响应内容"
                  />
                  <button v-if="bodySearch" class="api-body-search-clear" type="button" title="清空搜索" @click="bodySearch = ''">
                    <X :size="10" :stroke-width="1.9" />
                  </button>
                </div>

                <div class="api-body-actions">
                  <template v-if="showTree">
                    <button class="api-mini-tool" type="button" title="展开全部节点" @click="expandTree">全部展开</button>
                    <button class="api-mini-tool" type="button" title="折叠全部节点" @click="collapseTree">全部折叠</button>
                    <button class="api-mini-tool" type="button" title="把响应字段提取成环境变量" @click="openExtract()">
                      提取变量
                    </button>
                  </template>
                  <button
                    class="api-mini-tool is-copy"
                    type="button"
                    title="一键复制响应体"
                    @click="copyText(currentResponse.body, '已复制响应体')"
                  >
                    <Copy :size="11" :stroke-width="1.8" />
                    复制
                  </button>
                  <button class="api-mini-tool" type="button" title="保存响应内容到文件" @click="saveResponse">
                    <Download :size="11" :stroke-width="1.8" />
                    保存
                  </button>
                </div>
              </div>

              <div class="api-response-body">
                <ApiJsonTree
                  v-if="showTree"
                  ref="jsonTreeRef"
                  :value="bodyJson"
                  :keyword="bodySearch"
                />
                <pre v-else-if="currentResponse.body" class="api-response-pre"><template
                  v-for="(segment, index) in rawSegments"
                  :key="index"
                ><mark v-if="segment.hit" class="api-search-hit">{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></pre>
                <p v-else class="api-panel-tip is-center">
                  {{ currentResponse.contentType ? `响应内容为 ${currentResponse.contentType}，暂不支持预览` : '响应内容为空' }}
                </p>
                <p v-if="treeTooLarge && bodyView === 'tree'" class="api-panel-tip">
                  响应体超过 {{ Math.round(MAX_TREE_BYTES / 1024) }} KB，已自动使用原文视图。
                </p>
              </div>
            </div>
            <div v-else-if="responseTab === 'headers'" class="api-response-headers">
              <div v-for="(header, index) in currentResponse.headers" :key="index" class="api-header-row">
                <span class="api-header-name">{{ header.name }}</span>
                <span class="api-header-value">{{ header.value }}</span>
              </div>
            </div>
            <div v-else class="api-response-headers">
              <div
                v-for="(header, index) in currentResponse.requestHeaders ?? []"
                :key="index"
                class="api-header-row"
              >
                <span class="api-header-name">{{ header.name }}</span>
                <span class="api-header-value">{{ header.value }}</span>
                <span v-if="header.auto" class="api-header-auto" title="运行时自动附加">自动</span>
              </div>
              <p v-if="!(currentResponse.requestHeaders ?? []).length" class="api-panel-tip is-center">
                没有可展示的请求头
              </p>
            </div>
          </template>

          <div v-else-if="draft.error" class="api-error">
            <div class="api-error-head">
              <span class="api-error-title">请求失败</span>
              <span class="api-error-hint">{{ draft.method }} {{ draft.url || '未填写地址' }}</span>
            </div>
            <p class="api-error-text">{{ draft.error }}</p>
            <button class="api-retry-btn" type="button" @click="send">重新发送</button>
          </div>

          <div v-else class="api-response-empty">
            <div class="api-empty-icon">
              <ClipboardList :size="46" :stroke-width="1.1" />
              <Sparkles class="api-empty-spark" :size="13" :stroke-width="1.4" />
            </div>
            <p>{{ draft.sending ? '正在等待响应…' : '请求尚未开始' }}</p>
          </div>
        </section>
      </div>
      </div>
    </div>

    <LoadTestPanel v-else-if="topTab === 'contract'" @edit-request="topTab = 'request'" />

    <div v-else class="api-placeholder">
      <FlaskConical :size="34" :stroke-width="1.3" />
      <p>{{ topTabs.find(tab => tab.id === topTab)?.label }}正在建设中</p>
      <span>先使用「API 请求」完成接口调试</span>
    </div>
  </section>
</template>