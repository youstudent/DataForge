import type { AiUsage, AiWriteRisk } from './ai'

/** AI 会话的类型定义与本地持久化（桌面端为 SQLite，浏览器预览回退 localStorage） */

export type StepPhase = 'running' | 'done' | 'error'
export type WriteGatePhase = 'pending' | 'running' | 'done' | 'error' | 'rejected'

export interface ToolStep {
  id: string
  name: string
  arg: string
  phase: StepPhase
  summary: string
  detail: string
  elapsed: number
  expanded: boolean
}

export interface WriteGateTarget {
  connectionName: string
  host: string
  database: string
  tunnel: boolean
}

export interface WriteGate {
  id: string
  sql: string
  risk: AiWriteRisk
  purpose: string
  whereMissing: boolean
  phase: WriteGatePhase
  message: string
  /** 变更实际执行的连接与数据库，多连接环境下用于避免误判 */
  target?: WriteGateTarget
}

export interface ChatTurn {
  id: number
  role: 'user' | 'assistant'
  text: string
  steps: ToolStep[]
  gates: WriteGate[]
  streaming: boolean
  error: string
}

export interface AiSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  turns: ChatTurn[]
  notes: string[]
  mentions: AiMention[]
  usage: AiUsage
}

export interface AiMention {
  ref: string
  name: string
  database: string
  rows?: string
}

const STORAGE_KEY = 'dataforge.aiSessions'
const ACTIVE_KEY = 'dataforge.aiActiveSession'
const MAX_SESSIONS = 20
const MAX_TURNS = 40
const MAX_STEPS = 40
const MAX_GATES = 20
const MAX_NOTES = 10
const MAX_TEXT = 20000
const MAX_DETAIL = 1200

function normalizeStep(raw: unknown): ToolStep | null {
  if (!raw || typeof raw !== 'object') return null
  const step = raw as Partial<ToolStep>
  if (!step.id || !step.name) return null
  const interrupted = step.phase === 'running'
  const phase: StepPhase = interrupted
    ? 'error'
    : step.phase === 'done' || step.phase === 'error' ? step.phase : 'done'
  return {
    id: String(step.id),
    name: String(step.name),
    arg: typeof step.arg === 'string' ? step.arg.slice(0, 300) : '',
    phase,
    summary: typeof step.summary === 'string'
      ? step.summary.slice(0, 500)
      : interrupted ? '执行被中断' : '',
    detail: typeof step.detail === 'string' ? step.detail.slice(0, MAX_DETAIL) : '',
    elapsed: Number(step.elapsed) || 0,
    expanded: false,
  }
}

function normalizeGateTarget(raw: unknown): WriteGateTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const target = raw as Partial<WriteGateTarget>
  const connectionName = typeof target.connectionName === 'string' ? target.connectionName.slice(0, 120) : ''
  const host = typeof target.host === 'string' ? target.host.slice(0, 160) : ''
  const database = typeof target.database === 'string' ? target.database.slice(0, 120) : ''
  if (!connectionName && !host && !database) return undefined
  return { connectionName, host, database, tunnel: Boolean(target.tunnel) }
}

function normalizeGate(raw: unknown): WriteGate | null {
  if (!raw || typeof raw !== 'object') return null
  const gate = raw as Partial<WriteGate>
  if (!gate.id || typeof gate.sql !== 'string') return null
  const wasPending = gate.phase === 'pending' || gate.phase === 'running'
  const phase: WriteGatePhase = wasPending
    ? 'rejected'
    : gate.phase === 'done' || gate.phase === 'error' || gate.phase === 'rejected' ? gate.phase : 'rejected'
  const risk: AiWriteRisk = gate.risk === 'low' || gate.risk === 'high' ? gate.risk : 'medium'
  return {
    id: String(gate.id),
    sql: gate.sql.slice(0, 5000),
    risk,
    purpose: typeof gate.purpose === 'string' ? gate.purpose.slice(0, 300) : '',
    whereMissing: Boolean(gate.whereMissing),
    phase,
    target: normalizeGateTarget(gate.target),
    message: typeof gate.message === 'string' && gate.message
      ? gate.message.slice(0, 500)
      : wasPending ? '会话已恢复，请重新生成变更建议' : '',
  }
}

function normalizeTurn(raw: unknown): ChatTurn | null {
  if (!raw || typeof raw !== 'object') return null
  const turn = raw as Partial<ChatTurn>
  if (turn.role !== 'user' && turn.role !== 'assistant') return null
  const text = typeof turn.text === 'string' ? turn.text.slice(0, MAX_TEXT) : ''
  const error = typeof turn.error === 'string' ? turn.error.slice(0, 1000) : ''
  if (turn.role === 'user' && !text.trim()) return null
  const steps = Array.isArray(turn.steps)
    ? turn.steps.map(normalizeStep).filter((step): step is ToolStep => Boolean(step)).slice(-MAX_STEPS)
    : []
  const gates = Array.isArray(turn.gates)
    ? turn.gates.map(normalizeGate).filter((gate): gate is WriteGate => Boolean(gate)).slice(-MAX_GATES)
    : []
  if (turn.role === 'assistant' && !text.trim() && !steps.length && !gates.length && !error) return null
  return {
    id: Number(turn.id) || 0,
    role: turn.role,
    text,
    steps,
    gates,
    streaming: false,
    error,
  }
}

function normalizeMention(raw: unknown): AiMention | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<AiMention>
  if (typeof item.ref !== 'string' || !item.ref.trim()) return null
  return {
    ref: item.ref.slice(0, 200),
    name: typeof item.name === 'string' ? item.name.slice(0, 200) : item.ref,
    database: typeof item.database === 'string' ? item.database.slice(0, 100) : '',
    rows: typeof item.rows === 'string' ? item.rows.slice(0, 40) : undefined,
  }
}

function normalizeUsage(raw: unknown): AiUsage {
  if (!raw || typeof raw !== 'object') return { prompt: 0, completion: 0, total: 0 }
  const usage = raw as Partial<AiUsage>
  const prompt = Math.max(0, Number(usage.prompt) || 0)
  const completion = Math.max(0, Number(usage.completion) || 0)
  const total = Math.max(0, Number(usage.total) || prompt + completion)
  return { prompt, completion, total }
}

function firstUserText(turns: ChatTurn[]) {
  const first = turns.find(turn => turn.role === 'user')
  if (!first) return ''
  return first.text.length > 24 ? first.text.slice(0, 24) + '…' : first.text
}

function normalizeSession(raw: unknown): AiSession | null {
  if (!raw || typeof raw !== 'object') return null
  const session = raw as Partial<AiSession>
  if (!session.id) return null
  const turns = Array.isArray(session.turns)
    ? session.turns.map(normalizeTurn).filter((turn): turn is ChatTurn => Boolean(turn)).slice(-MAX_TURNS)
    : []
  if (!turns.length) return null
  const notes = Array.isArray(session.notes)
    ? session.notes
      .filter((note): note is string => typeof note === 'string' && Boolean(note.trim()))
      .map(note => note.slice(0, 300))
      .slice(-MAX_NOTES)
    : []
  const mentions = Array.isArray(session.mentions)
    ? session.mentions.map(normalizeMention).filter((item): item is AiMention => Boolean(item)).slice(0, 12)
    : []
  const usage = normalizeUsage(session.usage)
  const title = typeof session.title === 'string' && session.title.trim()
    ? session.title.trim().slice(0, 60)
    : firstUserText(turns)
  const createdAt = Number(session.createdAt) || Date.now()
  const updatedAt = Number(session.updatedAt) || createdAt
  return {
    id: String(session.id),
    title: title || '新对话',
    createdAt,
    updatedAt,
    turns,
    notes,
    mentions,
    usage,
  }
}

interface DesktopSessionsBridge {
  list: () => Promise<{ ok: boolean; sessions?: unknown[]; error?: string }>
  save: (session: AiSession) => Promise<{ ok: boolean; error?: string }>
  remove: (id: string) => Promise<{ ok: boolean; error?: string }>
}

const sessionsBridge = (window as unknown as {
  desktop?: { sessions?: DesktopSessionsBridge }
}).desktop?.sessions
const LEGACY_KEY = STORAGE_KEY
let legacyMigrated = false

/** 串行化写操作，避免删除后又被在途的保存写回 */
let queue: Promise<unknown> = Promise.resolve()
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.then(() => undefined, () => undefined)
  return run
}

function normalizeList(raw: unknown): AiSession[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(normalizeSession)
    .filter((session): session is AiSession => Boolean(session))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS)
}

function readLocal(): AiSession[] {
  try {
    return normalizeList(JSON.parse(localStorage.getItem(LEGACY_KEY) || '[]'))
  } catch {
    return []
  }
}

function writeLocal(list: AiSession[]) {
  const capped = list.slice(0, MAX_SESSIONS)
  // 容量不足时逐步丢弃更早的会话，保证当前会话能写入
  for (let size = capped.length; size >= 1; size -= 1) {
    try {
      localStorage.setItem(LEGACY_KEY, JSON.stringify(capped.slice(0, size)))
      return
    } catch {
      /* 继续尝试更少的会话 */
    }
  }
}

/** 桌面端读写用户数据目录下的 SQLite，浏览器预览回退到 localStorage */
export async function loadSessions(): Promise<AiSession[]> {
  if (!sessionsBridge) return readLocal()
  try {
    const result = await sessionsBridge.list()
    return result && result.ok ? normalizeList(result.sessions) : []
  } catch {
    return []
  }
}

export function loadLastSession(): Promise<AiSession | null> {
  return loadSessions().then(sessions => sessions[0] ?? null)
}

export async function loadSessionById(id: string): Promise<AiSession | null> {
  if (!id) return null
  const sessions = await loadSessions()
  return sessions.find(session => session.id === id) ?? null
}

/** 记录当前激活的会话（含尚未落盘的新会话），避免重开面板时误恢复上一次对话 */
export function getActiveSessionId(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY) || ''
  } catch {
    return ''
  }
}

export function setActiveSessionId(id: string) {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id)
    else localStorage.removeItem(ACTIVE_KEY)
  } catch {
    /* ignore */
  }
}

export async function saveSession(session: AiSession): Promise<void> {
  // 先转成纯对象：既做过期/中断清理，也避免响应式代理无法通过 IPC
  const normalized = normalizeSession(session)
  if (!normalized) return
  if (!sessionsBridge) {
    const list = readLocal().filter(item => item.id !== normalized.id)
    list.unshift(normalized)
    writeLocal(list)
    return
  }
  await enqueue(async () => {
    try {
      await sessionsBridge.save(normalized)
    } catch {
      /* 保存失败时保留内存中的会话 */
    }
  })
}

export async function deleteSession(id: string): Promise<void> {
  if (!sessionsBridge) {
    writeLocal(readLocal().filter(item => item.id !== id))
    return
  }
  await enqueue(async () => {
    try {
      await sessionsBridge.remove(id)
    } catch {
      /* ignore */
    }
  })
}

/** 首次使用 SQLite 时，把旧 localStorage 会话迁移过去 */
export async function migrateLegacySessions(): Promise<void> {
  if (!sessionsBridge || legacyMigrated) return
  legacyMigrated = true
  const legacy = readLocal()
  if (legacy.length) {
    await enqueue(async () => {
      for (const session of legacy) {
        try {
          await sessionsBridge.save(session)
        } catch {
          /* 单条失败不影响其它会话 */
        }
      }
    })
  }
  try {
    localStorage.removeItem(LEGACY_KEY)
  } catch {
    /* ignore */
  }
}

export function newSessionId() {
  return 'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
}