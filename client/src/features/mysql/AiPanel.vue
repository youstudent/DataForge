<script setup lang="ts">
import {
  ArrowUp, ChevronDown, ChevronLeft, ChevronRight, Clock, Copy, Database, Expand, LayoutTemplate,
  Plus, ScanSearch, Share2, Square, SquarePen, Table2, Trash2, TriangleAlert, Wrench, X,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import { useToast } from '@/composables/useToast'
import { settingsState } from '@/features/settings/useSettings'
import AgentInline from './AgentInline.vue'
import {
  aiApproveWrite, aiCancel, aiChat, aiGetConfig, aiRejectWrite, DEFAULT_AI_PRIVACY,
  hasDesktopAi, type AiChatMessage, type AiConfig, type AiStreamEvent, type AiUsage,
} from './ai'
import {
  deleteSession as removeStoredSession, getActiveSessionId, loadLastSession, loadSessionById,
  loadSessions, migrateLegacySessions, newSessionId, saveSession, setActiveSessionId,
  type AiMention, type AiSession, type ChatTurn, type WriteGate,
} from './aiHistory'
import { parseMarkdown, type MarkdownBlock } from './markdown'
import { useWorkspace, type ConnectionProfile } from './workspace'

const emit = defineEmits<{ close: []; 'open-settings': [] }>()
const { push } = useToast()
const workspace = useWorkspace()

interface PanelContext { connectionId: string; database: string; table: string }
type ContextStep = 'connection' | 'database' | 'table'

const DEFAULT_WIDTH = 500
const MIN_WIDTH = 200
const MAX_WIDTH = 1440
const COMPACT_WIDTH = 400
const WIDTH_KEY = 'dataforge.agentPanelWidth'

function clampWidth(value: number) {
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth))
  return Math.round(Math.min(Math.max(value, MIN_WIDTH), max))
}

function readWidth() {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY))
    return stored ? clampWidth(stored) : DEFAULT_WIDTH
  } catch {
    return DEFAULT_WIDTH
  }
}

const turns = ref<ChatTurn[]>([])
const draft = ref('')
const maximized = ref(false)
const width = ref(readWidth())
const compact = computed(() => !maximized.value && width.value < COMPACT_WIDTH)
const threadEl = ref<HTMLElement>()
const inputEl = ref<HTMLTextAreaElement>()
const resizerEl = ref<HTMLElement>()
const activeRequestId = ref('')
const keyChecked = ref(false)
const keySaved = ref(false)
const sessionId = ref('')
const sessionCreatedAt = ref(Date.now())
const notes = ref<string[]>([])
const historyOpen = ref(false)
const sessions = ref<AiSession[]>([])
const historyRoot = ref<HTMLElement>()
const stickToBottom = ref(true)
const blockCache = new Map<number, { text: string; blocks: MarkdownBlock[] }>()
const confirmGate = ref<WriteGate | null>(null)
const confirmOpen = ref(false)
const selectedMentions = ref<AiMention[]>([])
const usage = ref<AiUsage>({ prompt: 0, completion: 0, total: 0 })
const continuedGates = ref<Set<string>>(new Set())
const aiConfig = ref<AiConfig>({
  baseUrl: '', model: '', hasKey: false, privacy: { ...DEFAULT_AI_PRIVACY },
})
const mentionOpen = ref(false)
const mentionQuery = ref('')
const mentionIndex = ref(0)
const composerEl = ref<HTMLElement>()
const contextOverride = ref<PanelContext | null>(null)
const contextOpen = ref(false)
const contextStep = ref<ContextStep>('connection')
const contextLoading = ref(false)
const contextRoot = ref<HTMLElement>()
let saveTimer: ReturnType<typeof setTimeout> | null = null
let turnSeq = 0
let dragStartX = 0
let dragStartWidth = 0
let unsubscribe: (() => void) | null = null

const hasThread = computed(() => turns.value.length > 0)
const streaming = computed(() => turns.value.some(turn => turn.streaming))
const needsSetup = computed(() =>
  !hasDesktopAi
  || !aiConfig.value.baseUrl.trim()
  || !aiConfig.value.model.trim()
  || (keyChecked.value && !keySaved.value),
)

const title = computed(() => {
  const first = turns.value.find(turn => turn.role === 'user')
  if (!first) return '新对话'
  return first.text.length > 24 ? first.text.slice(0, 24) + '…' : first.text
})

const modelLabel = computed(() => aiConfig.value.model.trim() || '未配置模型')

/** 手动指定优先；未指定时跟随当前标签 */
const currentContext = computed<PanelContext>(() => {
  const base: PanelContext = {
    connectionId: workspace.activeConnection?.id ?? '',
    database: workspace.activeDatabase ?? '',
    table: workspace.activeTableTab?.table ?? '',
  }
  const override = contextOverride.value
  if (!override) return base
  const connection = workspace.connections.find(item => item.id === override.connectionId)
  if (!connection) return base
  return { connectionId: connection.id, database: override.database, table: override.table }
})

const selectedConnection = computed(() =>
  workspace.connections.find(item => item.id === currentContext.value.connectionId) ?? null,
)

const connectionLabel = computed(() => {
  const connection = selectedConnection.value
  if (!connection) return '未连接数据库'
  const parts = [connection.name]
  if (currentContext.value.database) parts.push(currentContext.value.database)
  if (currentContext.value.table) parts.push(currentContext.value.table)
  return parts.join(' · ')
})

const contextDatabases = computed(() => {
  const connection = selectedConnection.value
  if (!connection) return []
  const list = new Set<string>()
  if (connection.database) list.add(connection.database)
  for (const database of connection.databases ?? []) list.add(database)
  for (const database of Object.keys(connection.objectsByDatabase ?? {})) list.add(database)
  return [...list].sort()
})

const contextTables = computed(() => {
  const connection = selectedConnection.value
  const database = currentContext.value.database
  if (!connection) return []
  const objects = !database || database === connection.database
    ? connection.objects
    : connection.objectsByDatabase?.[database]
  if (!objects) return []
  return [...objects.tables, ...objects.views]
    .slice(0, 300)
    .map(node => ({ name: node.name, rows: node.rows }))
})

/** 可引用的表/视图：当前库 + 已加载的其它库，按输入过滤 */
const mentionItems = computed<AiMention[]>(() => {
  const connection = selectedConnection.value
  if (!connection) return []
  const selected = new Set(selectedMentions.value.map(item => item.ref))
  const query = mentionQuery.value.trim().toLowerCase()
  const result: AiMention[] = []
  const seen = new Set<string>()
  const add = (
    database: string,
    objects: { tables: { name: string; rows?: string }[]; views: { name: string; rows?: string }[] },
  ) => {
    for (const node of [...objects.tables, ...objects.views]) {
      if (result.length >= 50) return
      const ref = database ? `${database}.${node.name}` : node.name
      if (selected.has(ref)) continue
      if (query && !node.name.toLowerCase().includes(query) && !ref.toLowerCase().includes(query)) continue
      result.push({ ref, name: node.name, database, rows: node.rows })
    }
  }
  if (connection.objects) {
    const database = connection.database || ''
    add(database, connection.objects)
    seen.add(database)
  }
  for (const [database, objects] of Object.entries(connection.objectsByDatabase ?? {})) {
    if (!objects || seen.has(database) || result.length >= 50) continue
    add(database, objects)
    seen.add(database)
  }
  return result
})
const templateLabel = '模板: 未选择'
const skillsLabel = 'Skills'
const placeholder = computed(() => {
  if (compact.value) return hasThread.value ? '继续追问…' : '输入问题，我来帮你分析…'
  return hasThread.value
    ? '继续追问，输入 @ 可添加可用对象或文件作为上下文'
    : '输入你的问题，我来帮你分析… 输入 @ 可添加可用对象或文件作为上下文'
})

function toolLabel(name: string) {
  if (name === 'list_databases') return 'list_databases'
  if (name === 'list_objects') return 'list_objects'
  if (name === 'describe_table') return 'describe_table'
  if (name === 'run_readonly_query') return 'run_readonly_query'
  return name
}

function toolIcon(name: string) {
  if (name === 'run_readonly_query') return ScanSearch
  if (name === 'describe_table') return Table2
  if (name === 'propose_write') return Wrench
  return Database
}

/** 已完成的回合按文本缓存解析结果，避免每个 token 重解析整段历史 */
function blocksFor(turn: ChatTurn): MarkdownBlock[] {
  const cached = blockCache.get(turn.id)
  if (cached && cached.text === turn.text) return cached.blocks
  const blocks = parseMarkdown(turn.text)
  if (!blockCache.has(turn.id) && blockCache.size >= 80) {
    const oldest = blockCache.keys().next().value
    if (oldest !== undefined) blockCache.delete(oldest)
  }
  blockCache.set(turn.id, { text: turn.text, blocks })
  return blocks
}

function formatTime(timestamp: number) {
  const date = new Date(timestamp)
  const now = new Date()
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (date.toDateString() === now.toDateString()) return time
  return `${date.getMonth() + 1}-${date.getDate()} ${time}`
}

function formatTokens(value: number) {
  if (value >= 1000000) return (value / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
  if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
  return String(value)
}

/** 根据设置里的每 1M tokens 单价估算本次会话成本 */
const costText = computed(() => {
  const priceIn = Number(settingsState.aiPriceIn) || 0
  const priceOut = Number(settingsState.aiPriceOut) || 0
  if (!usage.value.total || (!priceIn && !priceOut)) return ''
  const cost = (usage.value.prompt / 1000000) * priceIn + (usage.value.completion / 1000000) * priceOut
  if (!cost) return ''
  const symbol = settingsState.aiCurrency === 'CNY' ? '¥' : '$'
  return `${symbol}${cost.toFixed(cost < 0.01 ? 4 : 2)}`
})

function pushNote(text: string) {
  const value = String(text || '').trim()
  if (!value) return
  notes.value = [...notes.value, value.length > 300 ? value.slice(0, 300) + '…' : value].slice(-10)
}

/** 保存当前会话；空会话不落盘 */
function persistSession() {
  if (!sessionId.value || !turns.value.length) return
  void saveSession({
    id: sessionId.value,
    title: title.value === '新对话' ? '' : title.value,
    createdAt: sessionCreatedAt.value,
    updatedAt: Date.now(),
    turns: turns.value,
    notes: notes.value,
    mentions: selectedMentions.value,
    usage: usage.value,
  })
}

function scheduleSave() {
  if (!sessionId.value || !turns.value.length) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (!streaming.value) persistSession()
  }, 700)
}

async function toggleHistory() {
  if (historyOpen.value) {
    historyOpen.value = false
    return
  }
  historyOpen.value = true
  sessions.value = await loadSessions()
}

function openSession(session: AiSession) {
  if (session.id === sessionId.value) {
    historyOpen.value = false
    return
  }
  if (streaming.value) {
    push('请先停止当前生成', 'warning')
    return
  }
  rejectPendingGates()
  persistSession()
  applySession(session)
  applySessionContextReset()
  continuedGates.value = new Set()
  mentionOpen.value = false
  stickToBottom.value = true
  historyOpen.value = false
  nextTick(() => {
    autoGrow()
    void scrollToBottom(true)
  })
}

/** 切换会话时把上下文与回复缓存清空，避免上一会话串入 */
function applySession(session: AiSession) {
  sessionId.value = session.id
  sessionCreatedAt.value = session.createdAt
  turns.value = session.turns
  notes.value = session.notes
  selectedMentions.value = session.mentions
  usage.value = session.usage
  turnSeq = Math.max(0, ...session.turns.map(turn => turn.id))
  blockCache.clear()
  setActiveSessionId(session.id)
}

function applySessionContextReset() {
  contextOverride.value = null
  contextOpen.value = false
}

async function deleteHistory(session: AiSession, event?: Event) {
  event?.stopPropagation()
  await removeStoredSession(session.id)
  sessions.value = await loadSessions()
  if (session.id !== sessionId.value) {
    push('已删除会话')
    return
  }
  if (activeRequestId.value) void aiCancel(activeRequestId.value)
  rejectPendingGates()
  cleanup()
  turns.value = []
  notes.value = []
  draft.value = ''
  sessionId.value = newSessionId()
  sessionCreatedAt.value = Date.now()
  turnSeq = 0
  selectedMentions.value = []
  usage.value = { prompt: 0, completion: 0, total: 0 }
  continuedGates.value = new Set()
  blockCache.clear()
  setActiveSessionId(sessionId.value)
  applySessionContextReset()
  mentionOpen.value = false
  historyOpen.value = false
  push('已删除当前会话')
}

function onDocumentPointerDown(event: MouseEvent) {
  const target = event.target as Node
  if (historyOpen.value && historyRoot.value && !historyRoot.value.contains(target)) historyOpen.value = false
  if (mentionOpen.value && composerEl.value && !composerEl.value.contains(target)) mentionOpen.value = false
  if (contextOpen.value && contextRoot.value && !contextRoot.value.contains(target)) contextOpen.value = false
}

function cleanup() {
  unsubscribe?.()
  unsubscribe = null
  activeRequestId.value = ''
}

async function ensureReady() {
  if (!hasDesktopAi) {
    push('AI 助手仅支持桌面端运行', 'error')
    return false
  }
  const config = await aiGetConfig()
  aiConfig.value = config
  keyChecked.value = true
  keySaved.value = config.hasKey
  if (!config.baseUrl.trim()) {
    push('请先在设置中填写接口地址', 'warning')
    return false
  }
  if (!config.model.trim()) {
    push('请先在设置中填写模型名称', 'warning')
    return false
  }
  if (!config.hasKey) {
    push('请先在设置中填写 API Key（接口地址变更后需重新填写）', 'warning')
    return false
  }
  return true
}

function handleEvent(turn: ChatTurn, event: AiStreamEvent) {
  if (event.type === 'delta') {
    turn.text += event.text ?? ''
    void scrollToBottom()
    return
  }
  if (event.type === 'tool-start') {
    turn.steps.push({
      id: event.id,
      name: event.name,
      arg: event.arg ?? '',
      phase: 'running',
      summary: '',
      detail: '',
      elapsed: 0,
      expanded: false,
    })
    void scrollToBottom()
    return
  }
  if (event.type === 'tool-end') {
    const step = turn.steps.find(item => item.id === event.id)
    if (step) {
      step.phase = event.ok ? 'done' : 'error'
      step.summary = event.summary ?? ''
      step.detail = event.detail ?? ''
      step.elapsed = event.elapsed ?? 0
    }
    void scrollToBottom()
    return
  }
  if (event.type === 'write-request') {
    const target = event.target
    turn.gates.push({
      id: event.id,
      sql: event.sql ?? '',
      risk: event.risk ?? 'medium',
      purpose: event.purpose ?? '',
      whereMissing: Boolean(event.whereMissing),
      phase: 'pending',
      message: '',
      target: target
        ? {
            connectionName: target.connectionName ?? '',
            host: target.host ?? '',
            database: target.database ?? '',
            tunnel: Boolean(target.tunnel),
          }
        : undefined,
    })
    void scrollToBottom()
    return
  }
  if (event.type === 'notice') {
    push(event.text ?? '已切换为纯对话模式', 'warning')
    return
  }
  if (event.type === 'error') {
    turn.streaming = false
    turn.error = event.error ?? '请求失败'
    cleanup()
    scheduleSave()
    push(turn.error, 'error')
    void scrollToBottom()
    return
  }

  turn.streaming = false
  if (event.usage) {
    usage.value = {
      prompt: usage.value.prompt + event.usage.prompt,
      completion: usage.value.completion + event.usage.completion,
      total: usage.value.total + event.usage.total,
    }
  }
  if (event.cancelled) {
    if (!turn.text.trim() && !turn.steps.length) turn.error = '已停止生成'
    push('已停止生成')
  } else if (!turn.text.trim() && !turn.steps.length) {
    turn.error = '模型未返回内容，请确认该模型支持工具调用后重试'
  }
  cleanup()
  scheduleSave()
  void scrollToBottom()
}

async function send() {
  const text = draft.value.trim()
  if (!text || streaming.value) return
  const sent = await sendMessage(text)
  if (!sent) return
  draft.value = ''
  await nextTick()
  autoGrow()
}

/** 统一入口：面板输入、重试、写后继续分析都走这里 */
async function sendMessage(text: string): Promise<boolean> {
  const content = text.trim()
  if (!content || streaming.value) return false
  const ready = await ensureReady()
  if (!ready || streaming.value) return false

  const history = messagesForModel()
  history.push({ role: 'user', content })

  turns.value.push({ id: ++turnSeq, role: 'user', text: content, steps: [], gates: [], streaming: false, error: '' })
  mentionOpen.value = false
  stickToBottom.value = true
  await nextTick()
  autoGrow()
  void scrollToBottom(true)
  await startReply(history)
  return true
}

/** 写操作结束后，把结果交给模型继续分析 */
async function continueAfterWrite(gate: WriteGate) {
  if (gate.phase !== 'done' && gate.phase !== 'error') return
  if (continuedGates.value.has(gate.id)) return
  const suffix = gate.phase === 'done' ? '请根据执行结果继续分析。' : '请分析失败原因并给出修复建议。'
  const sent = await sendMessage(`${gate.message}。${suffix}`)
  if (sent) continuedGates.value.add(gate.id)
}

/** 历史只带用户与助手的文字，工具调用在回合内闭环 */
function messagesForModel(): AiChatMessage[] {
  return turns.value
    .filter(turn => !turn.streaming && turn.text.trim())
    .map(turn => ({ role: turn.role, content: turn.text }))
}

/** 发起一次模型请求：追加助手回合并订阅流式事件 */
async function startReply(history: AiChatMessage[]) {
  turns.value.push({ id: ++turnSeq, role: 'assistant', text: '', steps: [], gates: [], streaming: true, error: '' })
  // 从响应式数组里取回代理对象，后续增量修改才能触发渲染
  const assistant = turns.value[turns.value.length - 1]
  stickToBottom.value = true
  await nextTick()
  autoGrow()
  void scrollToBottom(true)

  const requestId = 'ai-' + Date.now().toString(36)
  activeRequestId.value = requestId
  unsubscribe?.()
  const context = currentContext.value
  const started = aiChat({
    requestId,
    connectionId: context.connectionId,
    connectionName: selectedConnection.value?.name ?? '',
    database: context.database,
    version: selectedConnection.value?.version ?? '',
    transaction: Boolean(selectedConnection.value?.transaction),
    editorSql: selectedConnection.value?.id === workspace.activeConnection?.id
      ? (workspace.activeQuery?.sql.slice(0, 4000) ?? '')
      : '',
    table: context.table,
    mentions: selectedMentions.value.map(item => item.ref),
    messages: history,
    notes: [...notes.value],
  }, event => handleEvent(assistant, event))

  if (!started.ok) {
    assistant.streaming = false
    assistant.error = started.error ?? '无法发起请求'
    cleanup()
    scheduleSave()
    return
  }
  unsubscribe = started.unsubscribe ?? null
}

/** 请求失败后重试：移除失败的助手回合，用原问题重新请求 */
async function retry(turn: ChatTurn) {
  if (streaming.value) return
  const index = turns.value.findIndex(item => item.id === turn.id)
  if (index <= 0) return
  const userTurn = turns.value[index - 1]
  if (!userTurn || userTurn.role !== 'user') return
  const ready = await ensureReady()
  if (!ready || streaming.value) return
  turns.value.splice(index, 1)
  await startReply(messagesForModel())
}

async function stop() {
  const requestId = activeRequestId.value
  if (!requestId) return
  await aiCancel(requestId)
}

function startNewChat() {
  if (activeRequestId.value) void aiCancel(activeRequestId.value)
  rejectPendingGates()
  persistSession()
  cleanup()
  turns.value = []
  notes.value = []
  draft.value = ''
  sessionId.value = newSessionId()
  sessionCreatedAt.value = Date.now()
  turnSeq = 0
  selectedMentions.value = []
  usage.value = { prompt: 0, completion: 0, total: 0 }
  continuedGates.value = new Set()
  blockCache.clear()
  setActiveSessionId(sessionId.value)
  applySessionContextReset()
  mentionOpen.value = false
  historyOpen.value = false
  nextTick(() => {
    autoGrow()
    inputEl.value?.focus()
  })
}

async function scrollToBottom(force = false) {
  await nextTick()
  const el = threadEl.value
  if (!el) return
  if (!force && !stickToBottom.value) return
  el.scrollTop = el.scrollHeight
}

/** 用户往上翻阅读时暂停自动跟随，回到底部后恢复 */
function onThreadScroll() {
  const el = threadEl.value
  if (!el) return
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

function autoGrow() {
  const el = inputEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 120) + 'px'
}

function persistWidth() {
  try {
    localStorage.setItem(WIDTH_KEY, String(width.value))
  } catch {
    /* 忽略存储失败 */
  }
}

function onResizeStart(event: PointerEvent) {
  if (event.button !== 0 || maximized.value) return
  dragStartX = event.clientX
  dragStartWidth = width.value
  resizerEl.value?.setPointerCapture(event.pointerId)
  document.body.classList.add('is-resizing-agent')
}

function onResizeMove(event: PointerEvent) {
  if (!resizerEl.value?.hasPointerCapture(event.pointerId)) return
  width.value = clampWidth(dragStartWidth + dragStartX - event.clientX)
}

function onResizeEnd(event: PointerEvent) {
  if (!resizerEl.value?.hasPointerCapture(event.pointerId)) return
  resizerEl.value.releasePointerCapture(event.pointerId)
  document.body.classList.remove('is-resizing-agent')
  persistWidth()
}

function onInputKeydown(event: KeyboardEvent) {
  if (mentionOpen.value) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const total = mentionItems.value.length
      if (!total) return
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      mentionIndex.value = (mentionIndex.value + delta + total) % total
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      mentionOpen.value = false
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && mentionItems.value.length) {
      event.preventDefault()
      addMention(mentionItems.value[Math.min(mentionIndex.value, mentionItems.value.length - 1)])
      return
    }
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void send()
}

function onDraftInput() {
  autoGrow()
  detectMention()
}

/** 光标前的 @token 触发对象选择 */
function detectMention() {
  const el = inputEl.value
  const caret = el?.selectionStart ?? draft.value.length
  const before = draft.value.slice(0, caret)
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before)
  if (!match) {
    mentionOpen.value = false
    return
  }
  mentionQuery.value = match[1]
  mentionIndex.value = 0
  mentionOpen.value = true
  contextOpen.value = false
}

function addMention(item: AiMention) {
  const el = inputEl.value
  const caret = el?.selectionStart ?? draft.value.length
  const before = draft.value.slice(0, caret).replace(/@([^\s@]*)$/, '')
  const after = draft.value.slice(caret)
  draft.value = before + after
  if (!selectedMentions.value.some(entry => entry.ref === item.ref)) {
    selectedMentions.value = [...selectedMentions.value, item]
  }
  mentionOpen.value = false
  scheduleSave()
  nextTick(() => {
    const target = inputEl.value
    if (!target) return
    target.focus()
    target.setSelectionRange(before.length, before.length)
    autoGrow()
  })
}

function removeMention(ref: string) {
  selectedMentions.value = selectedMentions.value.filter(item => item.ref !== ref)
  scheduleSave()
}

function toggleContext() {
  if (contextOpen.value) {
    contextOpen.value = false
    return
  }
  contextOpen.value = true
  contextStep.value = 'connection'
  mentionOpen.value = false
  if (selectedConnection.value?.status === 'connected') void loadContextDatabases(selectedConnection.value.id)
}

/** 加载连接可访问的全部数据库 */
async function loadContextDatabases(connectionId: string) {
  contextLoading.value = true
  try {
    const result = await workspace.loadDatabases(connectionId)
    if (!result.ok) push(result.reason, 'error')
  } finally {
    contextLoading.value = false
  }
}

function backContextStep() {
  if (contextStep.value === 'table') contextStep.value = 'database'
  else if (contextStep.value === 'database') contextStep.value = 'connection'
}

/** 选中库时按需加载对象，失败不阻塞选择 */
async function loadContextObjects(connectionId: string, database: string) {
  const connection = workspace.connections.find(item => item.id === connectionId)
  if (!connection || !database) return
  if (database === connection.database && connection.objects) return
  if (connection.objectsByDatabase?.[database]) return
  contextLoading.value = true
  try {
    const result = await workspace.loadDatabaseObjects(connectionId, database)
    if (!result.ok) push(result.reason, 'error')
  } finally {
    contextLoading.value = false
  }
}

async function chooseContextConnection(connection: ConnectionProfile) {
  if (connection.status !== 'connected') {
    const result = await workspace.connectConnection(connection.id)
    if (!result.ok) {
      push(result.reason, 'error')
      return
    }
  }
  const database = connection.database || ''
  contextOverride.value = { connectionId: connection.id, database, table: '' }
  contextStep.value = 'database'
  void loadContextDatabases(connection.id)
  void loadContextObjects(connection.id, database)
}

function chooseContextDatabase(database: string) {
  const connection = selectedConnection.value
  if (!connection) return
  contextOverride.value = { connectionId: connection.id, database, table: '' }
  contextStep.value = 'table'
  if (database) void loadContextObjects(connection.id, database)
}

function chooseContextTable(table: string) {
  const connection = selectedConnection.value
  if (!connection) return
  contextOverride.value = {
    connectionId: connection.id,
    database: currentContext.value.database,
    table,
  }
  contextOpen.value = false
}

function resetContext() {
  contextOverride.value = null
  contextOpen.value = false
  push('已跟随当前标签')
}

function riskLabel(gate: WriteGate) {
  if (gate.risk === 'high') return '高风险'
  if (gate.risk === 'medium') return '中风险'
  return '低风险'
}

/** 写操作实际生效的连接与数据库；信息缺失时明确提示而不是留空 */
function gateTargetLabel(gate: WriteGate) {
  const target = gate.target
  if (!target) return ''
  const parts = [
    target.connectionName,
    target.host,
    target.database ? `库 ${target.database}` : '',
  ].filter(Boolean)
  if (target.tunnel) parts.push('SSH 隧道')
  return parts.join(' · ')
}

/** 高风险或缺失 WHERE 的变更需要弹窗二次确认 */
function requestApprove(gate: WriteGate) {
  if (gate.phase !== 'pending') return
  if (gate.risk === 'high' || gate.whereMissing) {
    confirmGate.value = gate
    confirmOpen.value = true
    return
  }
  void approveWrite(gate)
}

function confirmApproval() {
  const gate = confirmGate.value
  confirmGate.value = null
  confirmOpen.value = false
  if (gate && gate.phase === 'pending') void approveWrite(gate)
}

async function approveWrite(gate: WriteGate) {
  if (gate.phase !== 'pending') return
  gate.phase = 'running'
  const result = await aiApproveWrite(gate.id)
  // 主进程原生确认窗口里被取消：与用户点「取消」等价，不改数据库
  if (result.ok && result.canceled) {
    gate.phase = 'rejected'
    gate.message = '已取消执行，未对数据库做任何修改'
    pushNote(`在主进程确认窗口中取消了变更：${gate.sql}`)
    scheduleSave()
    push('已取消执行', 'warning')
    return
  }
  if (!result.ok) {
    gate.phase = 'error'
    const detail = result.detail ? `（${String(result.detail).slice(0, 200)}）` : ''
    gate.message = `执行失败：${result.error ?? '未知错误'}${detail}`
    pushNote(`变更执行失败：${gate.sql} → ${result.error ?? '未知错误'}`)
    scheduleSave()
    push(gate.message, 'error')
    return
  }
  gate.phase = 'done'
  gate.message = `已执行 · 影响 ${result.affectedRows ?? 0} 行 · ${result.elapsed ?? 0} ms`
  pushNote(`已执行变更（影响 ${result.affectedRows ?? 0} 行）：${gate.sql}`)
  scheduleSave()
  push('已执行变更', 'success')
  await refreshAfterWrite()
}

async function rejectWrite(gate: WriteGate) {
  if (gate.phase !== 'pending') return
  gate.phase = 'rejected'
  gate.message = '已取消执行，未对数据库做任何修改'
  pushNote(`用户取消了变更：${gate.sql}`)
  scheduleSave()
  await aiRejectWrite(gate.id)
}

/** 离开会话时作废所有未确认的写请求 */
function rejectPendingGates() {
  for (const turn of turns.value) {
    for (const gate of turn.gates) {
      if (gate.phase !== 'pending') continue
      gate.phase = 'rejected'
      gate.message = '已取消执行'
      void aiRejectWrite(gate.id)
    }
  }
}

/** DDL 执行后刷新对象树，表标签同时重新加载结构与数据 */
async function refreshAfterWrite() {
  const connection = workspace.activeConnection
  if (!connection) return
  const database = workspace.activeDatabase || connection.database
  if (database) await workspace.loadDatabaseObjects(connection.id, database, true)
  if (workspace.activeTableTab) await workspace.refreshTable()
}

async function copySql(sql: string) {
  try {
    await navigator.clipboard.writeText(sql)
    push('已复制 SQL', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function applySql(sql: string) {
  if (!workspace.activeQuery) workspace.addQuery()
  workspace.updateSql(sql)
  push('已载入 SQL 编辑器', 'success')
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  if (confirmOpen.value) return
  if (contextOpen.value) {
    contextOpen.value = false
    return
  }
  if (historyOpen.value) {
    historyOpen.value = false
    return
  }
  emit('close')
}

watch(() => turns.value.length, () => void scrollToBottom(true))

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  document.addEventListener('mousedown', onDocumentPointerDown)
  await migrateLegacySessions()
  const activeId = getActiveSessionId()
  const active = activeId ? await loadSessionById(activeId) : null
  if (active) {
    applySession(active)
  } else if (activeId) {
    // 新建但尚未落盘的会话：保持空会话，不能回退到上一次对话
    sessionId.value = activeId
    sessionCreatedAt.value = Date.now()
    setActiveSessionId(activeId)
  } else {
    const last = await loadLastSession()
    if (last) {
      applySession(last)
    } else {
      sessionId.value = newSessionId()
      setActiveSessionId(sessionId.value)
    }
  }
  inputEl.value?.focus()
  const config = await aiGetConfig()
  aiConfig.value = config
  keySaved.value = config.hasKey
  keyChecked.value = true
  await nextTick()
  void scrollToBottom(true)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('mousedown', onDocumentPointerDown)
  document.body.classList.remove('is-resizing-agent')
  if (saveTimer) clearTimeout(saveTimer)
  if (activeRequestId.value) void aiCancel(activeRequestId.value)
  rejectPendingGates()
  persistSession()
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  cleanup()
})
</script>

<template>
  <div class="agent-overlay">
    <section
      class="agent-panel"
      :class="{ 'is-maximized': maximized, 'is-compact': compact }"
      :style="{ '--agent-width': width + 'px' }"
      aria-label="AI Agent"
    >
      <div
        ref="resizerEl"
        class="agent-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整 AI 面板宽度"
        title="拖动调整宽度"
        @pointerdown="onResizeStart"
        @pointermove="onResizeMove"
        @pointerup="onResizeEnd"
        @pointercancel="onResizeEnd"
      >
        <i /><i /><i />
      </div>
      <header class="agent-topbar">
        <span class="agent-topbar-title">{{ title }}</span>
        <div class="agent-topbar-actions">
          <button class="agent-topbar-btn" type="button" title="新对话" aria-label="新对话" @click="startNewChat">
            <SquarePen :size="15" :stroke-width="1.6" />
          </button>
          <div ref="historyRoot" class="agent-history">
            <button
              class="agent-topbar-btn is-secondary"
              type="button"
              title="历史记录"
              aria-label="历史记录"
              :aria-expanded="historyOpen"
              @click.stop="toggleHistory"
            >
              <Clock :size="15" :stroke-width="1.6" />
            </button>
            <div v-if="historyOpen" class="agent-history-panel" role="menu">
              <div class="agent-history-head">历史记录</div>
              <p v-if="!sessions.length" class="agent-history-empty">还没有历史会话</p>
              <div
                v-for="item in sessions"
                :key="item.id"
                class="agent-history-item"
                :class="{ 'is-active': item.id === sessionId }"
              >
                <button class="agent-history-open" type="button" role="menuitem" @click="openSession(item)">
                  <span class="agent-history-title">{{ item.title || '新对话' }}</span>
                  <span class="agent-history-meta">{{ formatTime(item.updatedAt) }}</span>
                </button>
                <button
                  class="agent-history-del"
                  type="button"
                  title="删除会话"
                  aria-label="删除会话"
                  @click="deleteHistory(item, $event)"
                >
                  <Trash2 :size="12" :stroke-width="1.6" />
                </button>
              </div>
            </div>
          </div>
          <button class="agent-topbar-btn is-secondary" type="button" title="分享会话" aria-label="分享会话" @click="push('分享功能开发中')">
            <Share2 :size="15" :stroke-width="1.6" />
          </button>
          <button class="agent-topbar-btn is-secondary" type="button" title="清空对话" aria-label="清空对话" @click="startNewChat">
            <Trash2 :size="15" :stroke-width="1.6" />
          </button>
          <button
            class="agent-topbar-btn"
            type="button"
            :title="maximized ? '还原窗口' : '展开'"
            :aria-label="maximized ? '还原窗口' : '展开'"
            @click="maximized = !maximized"
          >
            <Expand :size="15" :stroke-width="1.6" />
          </button>
          <button class="agent-topbar-btn" type="button" title="关闭" aria-label="关闭" @click="emit('close')">
            <X :size="15" :stroke-width="1.6" />
          </button>
        </div>
      </header>

      <div v-if="hasThread" ref="threadEl" class="agent-thread" @scroll.passive="onThreadScroll">
        <div
          v-for="turn in turns"
          :key="turn.id"
          :class="turn.role === 'user' ? 'agent-user-turn' : 'agent-turn'"
        >
          <div v-if="turn.role === 'user'" class="agent-user-bubble">
            <p>{{ turn.text }}</p>
          </div>
          <template v-else>
            <div class="agent-avatar" aria-hidden="true">
              <svg viewBox="0 0 13 13" width="13" height="13" fill="#ffffff">
                <path d="M6.5 2.6 7.45 5.55 10.4 6.5 7.45 7.45 6.5 10.4 5.55 7.45 2.6 6.5 5.55 5.55Z" />
              </svg>
            </div>
            <div class="agent-content">
              <div class="agent-name-row">
                <span class="agent-name">DataForge Agent</span>
                <span v-if="turn.streaming" class="agent-run-badge"><i class="agent-run-dot" />正在执行</span>
                <span v-else-if="turn.error" class="agent-run-badge is-error">出错</span>
                <span v-else class="agent-run-badge is-done">已完成</span>
                <span class="agent-time">刚刚</span>
              </div>

              <div v-for="step in turn.steps" :key="step.id" class="agent-tool">
                <button
                  class="agent-tool-head"
                  type="button"
                  :aria-expanded="step.expanded"
                  @click="step.expanded = !step.expanded"
                >
                  <ChevronDown v-if="step.expanded" class="agent-chevron" :size="10" :stroke-width="1.6" />
                  <ChevronRight v-else class="agent-chevron" :size="10" :stroke-width="1.6" />
                  <component :is="toolIcon(step.name)" class="agent-tool-icon" :size="12" :stroke-width="1.4" />
                  <span class="agent-tool-name">{{ toolLabel(step.name) }}</span>
                  <span class="agent-tool-arg">{{ step.arg }}</span>
                  <i
                    class="agent-status-dot"
                    :class="{ 'is-running': step.phase === 'running', 'is-error': step.phase === 'error' }"
                  />
                  <span class="agent-duration">{{ step.phase === 'running' ? '执行中' : step.elapsed ? step.elapsed + ' ms' : '' }}</span>
                </button>
                <div v-if="step.expanded && step.summary" class="agent-tool-summary">{{ step.summary }}</div>
                <pre v-if="step.expanded && step.detail" class="agent-tool-detail">{{ step.detail }}</pre>
              </div>

              <div
                v-for="gate in turn.gates"
                :key="gate.id"
                class="agent-gate"
                :class="`is-${gate.phase}`"
              >
                <div class="agent-gate-head">
                  <TriangleAlert class="agent-gate-icon" :size="13" :stroke-width="1.5" />
                  <span class="agent-gate-title">需要你的确认</span>
                  <span class="agent-risk-badge" :class="`is-${gate.risk}`">{{ riskLabel(gate) }}</span>
                </div>
                <p v-if="gate.purpose" class="agent-gate-desc">{{ gate.purpose }}</p>
                <p v-if="gate.target" class="agent-gate-target">
                  <span class="agent-gate-target-label">执行于</span>
                  <span>{{ gateTargetLabel(gate) || '目标连接信息缺失，请先确认当前连接' }}</span>
                </p>
                <p v-if="gate.whereMissing" class="agent-gate-desc is-warn">未检测到 WHERE 条件，本次变更可能影响全表数据。</p>
                <pre class="agent-gate-sql">{{ gate.sql }}</pre>
                <div v-if="gate.phase === 'pending'" class="agent-gate-actions">
                  <button class="agent-cancel" type="button" @click="rejectWrite(gate)">取消</button>
                  <button class="agent-allow" type="button" @click="requestApprove(gate)">允许执行</button>
                </div>
                <p v-else-if="gate.phase === 'running'" class="agent-gate-result">正在执行…</p>
                <div
                  v-else
                  class="agent-gate-result"
                  :class="{ 'is-error': gate.phase === 'error', 'is-muted': gate.phase === 'rejected' }"
                >
                  <span>{{ gate.message }}</span>
                  <button
                    v-if="(gate.phase === 'done' || gate.phase === 'error') && !continuedGates.has(gate.id)"
                    class="agent-gate-continue"
                    type="button"
                    @click="continueAfterWrite(gate)"
                  >{{ gate.phase === 'done' ? '继续分析' : '让 AI 排查' }}</button>
                </div>
              </div>

              <div v-if="turn.error" class="agent-error">
                <span>{{ turn.error }}</span>
                <button class="agent-retry" type="button" @click="retry(turn)">重试</button>
              </div>
              <div v-if="turn.text" class="agent-answer">
                <template v-for="(block, index) in blocksFor(turn)" :key="index">
                  <p v-if="block.kind === 'paragraph'" class="agent-text">
                    <AgentInline :segments="block.segments" />
                  </p>
                  <component
                    v-else-if="block.kind === 'heading'"
                    :is="`h${Math.min(block.level + 1, 4)}`"
                    class="agent-md-heading"
                    :data-level="block.level"
                  >
                    <AgentInline :segments="block.segments" />
                  </component>
                  <template v-else-if="block.kind === 'list'">
                    <ul v-if="!block.ordered" class="agent-md-list">
                      <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
                        <AgentInline :segments="item" />
                      </li>
                    </ul>
                    <ol v-else class="agent-md-list" :start="block.start">
                      <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
                        <AgentInline :segments="item" />
                      </li>
                    </ol>
                  </template>
                  <div v-else-if="block.kind === 'table'" class="agent-table-wrap">
                    <table class="agent-table">
                      <thead>
                        <tr>
                          <th
                            v-for="(cell, cellIndex) in block.header"
                            :key="cellIndex"
                            :style="{ textAlign: block.align[cellIndex] || 'left' }"
                          >
                            <AgentInline :segments="cell" />
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="(row, rowIndex) in block.rows" :key="rowIndex">
                          <td
                            v-for="(cell, cellIndex) in row"
                            :key="cellIndex"
                            :style="{ textAlign: block.align[cellIndex] || 'left' }"
                          >
                            <AgentInline :segments="cell" />
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <blockquote v-else-if="block.kind === 'quote'" class="agent-md-quote">
                    <AgentInline :segments="block.segments" />
                  </blockquote>
                  <hr v-else-if="block.kind === 'hr'" class="agent-md-hr">
                  <div v-else-if="block.kind === 'sql'" class="agent-sql">
                    <div class="agent-sql-head">
                      <div class="agent-sql-head-left">
                        <span class="agent-block-label">SQL</span>
                      </div>
                      <div class="agent-sql-head-actions">
                        <button class="agent-copy" type="button" title="复制 SQL" aria-label="复制 SQL" @click="copySql(block.content)">
                          <Copy :size="12" :stroke-width="1.4" />
                        </button>
                        <button class="agent-apply" type="button" @click="applySql(block.content)">应用</button>
                      </div>
                    </div>
                    <pre class="agent-sql-body">{{ block.content }}</pre>
                  </div>
                  <pre v-else-if="block.kind === 'code'" class="agent-code">{{ block.content }}</pre>
                </template>
              </div>
            </div>
          </template>
        </div>
      </div>

      <div v-if="!hasThread" class="agent-empty">
        <div v-if="needsSetup" class="agent-setup">
          <p class="agent-setup-title">{{ hasDesktopAi ? '先完成模型配置' : 'AI 助手需要桌面端' }}</p>
          <p class="agent-setup-desc">
            {{ hasDesktopAi
              ? '支持 OpenAI 兼容接口（OpenAI、DeepSeek、Ollama、LM Studio 等）。填写接口地址、模型名称与 API Key 后即可对话。'
              : '浏览器预览无法安全保存 API Key，请使用桌面端运行后再使用 AI 助手。' }}
          </p>
          <button v-if="hasDesktopAi" class="agent-setup-btn" type="button" @click="emit('open-settings')">
            打开设置
          </button>
        </div>
        <template v-else>
          <svg class="agent-robot" viewBox="0 0 40 34" width="40" height="34" fill="none" stroke="#c4c4cc" stroke-width="1.2" stroke-linecap="round">
            <circle cx="20" cy="2.6" r="1.6" />
            <path d="M20 4.2v4.2" />
            <rect x="4.2" y="8.4" width="31.6" height="21.4" rx="6.4" />
            <circle cx="14.4" cy="19" r="2.2" />
            <circle cx="25.6" cy="19" r="2.2" />
            <path d="M15.6 24.6h8.8" />
          </svg>
          <p class="agent-empty-hint">告诉我你想了解什么，我来帮你分析</p>
        </template>
      </div>

      <div v-if="hasThread" class="agent-divider" />

      <div class="agent-composer" :class="{ 'is-empty': !hasThread }">
        <div ref="composerEl" class="agent-composer-box">
          <div class="agent-pills">
            <div ref="contextRoot" class="agent-context">
              <button class="agent-pill" type="button" title="选择连接 / 数据库 / 表" @click.stop="toggleContext">
                <Database :size="11" :stroke-width="1.4" />
                <span>{{ connectionLabel }}</span>
                <ChevronDown class="agent-pill-chevron" :size="8" :stroke-width="1.6" />
              </button>
              <div v-if="contextOpen" class="agent-context-panel" role="dialog" aria-label="选择 AI 上下文">
                <div class="agent-context-head">
                  <div class="agent-context-title">
                    <button
                      v-if="contextStep !== 'connection'"
                      class="agent-context-back"
                      type="button"
                      aria-label="返回"
                      @click="backContextStep"
                    >
                      <ChevronLeft :size="10" :stroke-width="1.8" />
                    </button>
                    <span>{{ contextStep === 'connection' ? '选择连接' : contextStep === 'database' ? '选择数据库' : '选择数据表' }}</span>
                  </div>
                  <button v-if="contextOverride" class="agent-context-reset" type="button" @click="resetContext">跟随当前标签</button>
                </div>

                <div class="agent-context-body">
                  <template v-if="contextStep === 'connection'">
                    <button
                      v-for="connection in workspace.connections"
                      :key="connection.id"
                      class="agent-context-item"
                      :class="{ 'is-active': connection.id === currentContext.connectionId }"
                      type="button"
                      @click="chooseContextConnection(connection)"
                    >
                      <i class="agent-context-dot" :class="{ 'is-connected': connection.status === 'connected' }" />
                      <span class="agent-context-name">{{ connection.name }}</span>
                      <span class="agent-context-meta">
                        {{ connection.status === 'connected' ? connection.latency ?? '' : '未连接' }}
                      </span>
                    </button>
                    <p v-if="!workspace.connections.length" class="agent-context-empty">还没有连接，请先在左侧创建</p>
                  </template>

                  <template v-else-if="contextStep === 'database'">
                    <button
                      class="agent-context-item"
                      :class="{ 'is-active': !currentContext.database }"
                      type="button"
                      @click="chooseContextDatabase('')"
                    >
                      <span class="agent-context-name">不指定（默认库）</span>
                    </button>
                    <button
                      v-for="database in contextDatabases"
                      :key="database"
                      class="agent-context-item"
                      :class="{ 'is-active': database === currentContext.database }"
                      type="button"
                      @click="chooseContextDatabase(database)"
                    >
                      <Database :size="10" :stroke-width="1.4" />
                      <span class="agent-context-name">{{ database }}</span>
                    </button>
                    <p v-if="contextLoading" class="agent-context-empty">加载中…</p>
                    <p v-else-if="!contextDatabases.length" class="agent-context-empty">暂无数据库，请先在左侧加载</p>
                  </template>

                  <template v-else>
                    <button
                      class="agent-context-item"
                      :class="{ 'is-active': !currentContext.table }"
                      type="button"
                      @click="chooseContextTable('')"
                    >
                      <span class="agent-context-name">不指定（整个库）</span>
                    </button>
                    <button
                      v-for="table in contextTables"
                      :key="table.name"
                      class="agent-context-item"
                      :class="{ 'is-active': table.name === currentContext.table }"
                      type="button"
                      @click="chooseContextTable(table.name)"
                    >
                      <Table2 :size="10" :stroke-width="1.4" />
                      <span class="agent-context-name">{{ table.name }}</span>
                      <span class="agent-context-meta">{{ table.rows }}</span>
                    </button>
                    <p v-if="contextLoading" class="agent-context-empty">加载中…</p>
                    <p v-else-if="!contextTables.length" class="agent-context-empty">暂无表，请先加载数据库对象</p>
                  </template>
                </div>
              </div>
            </div>
            <button class="agent-pill is-template" type="button" title="选择模板" @click="push('模板选择开发中')">
              <LayoutTemplate :size="11" :stroke-width="1.4" />
              <span>{{ templateLabel }}</span>
              <ChevronDown class="agent-pill-chevron" :size="8" :stroke-width="1.6" />
            </button>
            <button class="agent-pill is-skills" type="button" title="管理 Skills" @click="push('Skills 管理开发中')">
              <Wrench :size="11" :stroke-width="1.4" />
              <span>{{ skillsLabel }}</span>
            </button>
            <button
              v-for="item in selectedMentions"
              :key="item.ref"
              class="agent-mention-chip"
              type="button"
              :title="`移除引用 ${item.ref}`"
              @click="removeMention(item.ref)"
            >
              <Table2 :size="10" :stroke-width="1.4" />
              <span>{{ item.ref }}</span>
              <X :size="9" :stroke-width="1.8" />
            </button>
          </div>

          <textarea
            ref="inputEl"
            v-model="draft"
            class="agent-input"
            rows="1"
            :placeholder="placeholder"
            aria-label="向 AI Agent 提问"
            @input="onDraftInput"
            @keydown="onInputKeydown"
          />

          <div v-if="mentionOpen" class="agent-mention-panel" role="listbox" aria-label="引用数据库对象">
            <div class="agent-mention-head">引用表 / 视图</div>
            <p v-if="!mentionItems.length" class="agent-mention-empty">
              {{ selectedConnection ? '没有匹配的对象，请先在左侧加载数据库对象' : '请先连接数据库' }}
            </p>
            <button
              v-for="(item, index) in mentionItems"
              :key="item.ref"
              class="agent-mention-item"
              :class="{ 'is-active': index === mentionIndex }"
              type="button"
              role="option"
              :aria-selected="index === mentionIndex"
              @mousedown.prevent="addMention(item)"
              @mouseenter="mentionIndex = index"
            >
              <Table2 :size="11" :stroke-width="1.4" />
              <span class="agent-mention-name">{{ item.name }}</span>
              <span class="agent-mention-db">{{ item.database }}</span>
              <span class="agent-mention-rows">{{ item.rows }}</span>
            </button>
          </div>

          <div class="agent-toolbar">
            <div class="agent-toolbar-left">
              <button class="agent-attach" type="button" title="添加附件" aria-label="添加附件" @click="push('附件上传开发中')">
                <Plus :size="12" :stroke-width="1.6" />
              </button>
              <button
                class="agent-mode"
                :class="{ 'is-ask': !hasThread }"
                type="button"
                title="写操作会请求你确认"
                @click="push('写操作会先提交确认卡片，由你决定是否执行')"
              >
                <svg v-if="hasThread" viewBox="0 0 11 11" width="11" height="11" fill="#7c3aed" aria-hidden="true">
                  <path d="M5.5 1.6 6.42 4.58 9.4 5.5 6.42 6.42 5.5 9.4 4.58 6.42 1.6 5.5 4.58 4.58Z" />
                </svg>
                <svg v-else viewBox="0 0 11 11" width="11" height="11" fill="none" stroke="#3f3f46" stroke-width="1" aria-hidden="true">
                  <rect x="1.6" y="3.4" width="7.8" height="5.6" rx="1.6" />
                  <path d="M5.5 1.55v1.85" />
                  <circle cx="4.3" cy="6.1" r="0.55" fill="#3f3f46" stroke="none" />
                  <circle cx="6.7" cy="6.1" r="0.55" fill="#3f3f46" stroke="none" />
                </svg>
                <span>{{ hasThread ? 'Agent · 数据库运维' : 'Ask · 通用问答' }}</span>
                <ChevronDown class="agent-mode-chevron" :size="9" :stroke-width="1.8" />
              </button>
            </div>
            <div class="agent-toolbar-right">
              <button class="agent-model" type="button" title="配置模型" @click="emit('open-settings')">
                <svg viewBox="0 0 11 11" width="11" height="11" fill="#4f46e5" aria-hidden="true">
                  <path d="M5.5 1.6 6.42 4.58 9.4 5.5 6.42 6.42 5.5 9.4 4.58 6.42 1.6 5.5 4.58 4.58Z" />
                </svg>
                <span>{{ modelLabel }}</span>
                <ChevronDown class="agent-model-chevron" :size="9" :stroke-width="1.8" />
              </button>
              <button
                v-if="streaming"
                class="agent-send is-stop"
                type="button"
                title="停止生成"
                aria-label="停止生成"
                @click="stop"
              >
                <Square :size="10" :stroke-width="2.4" />
              </button>
              <button
                v-else
                class="agent-send"
                type="button"
                :disabled="!draft.trim()"
                title="发送"
                aria-label="发送"
                @click="send"
              >
                <ArrowUp :size="13" :stroke-width="2" />
              </button>
            </div>
          </div>
        </div>

        <div
          v-if="hasThread"
          class="agent-hint"
          :title="usage.total ? `提示 ${usage.prompt} · 生成 ${usage.completion}` : ''"
        >
          AI 可能出错 · 写操作需在确认卡片中复核后执行
          <template v-if="usage.total">
            · 本次会话 {{ formatTokens(usage.total) }} tokens<template v-if="costText">（≈ {{ costText }}）</template>
          </template>
        </div>
      </div>
    </section>

    <ConfirmDialog
      v-model:open="confirmOpen"
      title="确认执行高风险变更"
      :description="confirmGate ? [confirmGate.purpose || '执行以下数据库变更', gateTargetLabel(confirmGate) ? `目标：${gateTargetLabel(confirmGate)}` : '', confirmGate.whereMissing ? '该语句没有 WHERE 条件，可能影响全表' : ''].filter(Boolean).join('；') : ''"
      :detail="confirmGate?.sql ?? ''"
      confirm-label="确认执行"
      @confirm="confirmApproval"
      @cancel="confirmGate = null"
    />
  </div>
</template>