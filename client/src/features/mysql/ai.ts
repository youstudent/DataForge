/** OpenAI 兼容接口的渲染层桥接：请求只发给主进程，API Key 不出主进程 */

export interface AiChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AiChatPayload {
  requestId: string
  connectionId: string
  connectionName: string
  database: string
  /** 例如 MySQL 8.0.36，用于让模型遵守对应版本的语法 */
  version: string
  /** 当前连接是否有未提交的事务 */
  transaction: boolean
  editorSql: string
  table: string
  /** 用户通过 @ 显式引用的对象，如 app.orders */
  mentions: string[]
  messages: AiChatMessage[]
  /** 已由用户确认执行的变更记录，作为下一轮的上下文 */
  notes: string[]
}

export type AiWriteRisk = 'low' | 'medium' | 'high'

export interface AiUsage {
  prompt: number
  completion: number
  total: number
}

export type AiStreamEvent =
  | { requestId: string; type: 'delta'; text?: string }
  | { requestId: string; type: 'tool-start'; id: string; name: string; arg?: string }
  | {
      requestId: string
      type: 'tool-end'
      id: string
      name: string
      ok: boolean
      summary?: string
      detail?: string
      elapsed?: number
    }
  | {
      requestId: string
      type: 'write-request'
      id: string
      sql: string
      risk: AiWriteRisk
      purpose?: string
      whereMissing?: boolean
      target?: { connectionName?: string; host?: string; database?: string; tunnel?: boolean }
    }
  | { requestId: string; type: 'done'; cancelled?: boolean; usage?: AiUsage }
  | { requestId: string; type: 'notice'; text?: string }
  | { requestId: string; type: 'error'; error?: string }

export interface AiWriteResult {
  ok: boolean
  /** 用户在主进程原生确认窗口里取消了执行 */
  canceled?: boolean
  affectedRows?: number
  insertId?: number
  info?: string
  elapsed?: number
  sql?: string
  error?: string
  detail?: string
  code?: string
}

export interface AiTestResult {
  ok: boolean
  latency?: number
  reply?: string
  error?: string
}

/** 隐私设置：表级屏蔽 + 敏感字段脱敏，只在主进程生效 */
export interface AiPrivacy {
  maskSensitive: boolean
  blockedTables: string[]
}

export interface AiConfig {
  baseUrl: string
  model: string
  hasKey: boolean
  privacy: AiPrivacy
}

export interface AiConfigSaveResult {
  ok: boolean
  keyCleared?: boolean
  error?: string
}

interface DesktopAiBridge {
  chat: (payload: AiChatPayload) => Promise<{ ok: boolean; error?: string }>
  cancel: (requestId: string) => Promise<{ ok: boolean; error?: string }>
  approveWrite: (proposalId: string) => Promise<AiWriteResult>
  rejectWrite: (proposalId: string) => Promise<{ ok: boolean; error?: string }>
  hasKey: () => Promise<{ ok: boolean; has: boolean }>
  setKey: (key: string) => Promise<{ ok: boolean; error?: string }>
  clearKey: () => Promise<{ ok: boolean; error?: string }>
  test: () => Promise<AiTestResult>
  configGet: () => Promise<{ ok: boolean; error?: string } & AiConfig>
  configSave: (payload: {
    baseUrl: string
    model: string
    privacy?: AiPrivacy
  }) => Promise<AiConfigSaveResult>
  onStream: (callback: (event: AiStreamEvent) => void) => () => void
}

const aiBridge = (window as unknown as { desktop?: { ai?: DesktopAiBridge } }).desktop?.ai

/** 是否运行在带 AI 能力的桌面端（浏览器预览为 false） */
export const hasDesktopAi = Boolean(aiBridge)

/** 发起对话并订阅流式事件，返回取消订阅函数 */
export function aiChat(
  payload: AiChatPayload,
  onEvent: (event: AiStreamEvent) => void,
): { ok: boolean; error?: string; unsubscribe?: () => void } {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手，请使用桌面端（Electron）运行' }

  // IPC 结构化克隆不接受 Vue 响应式代理，先转成纯对象
  const plain: AiChatPayload = {
    requestId: payload.requestId,
    connectionId: payload.connectionId,
    connectionName: payload.connectionName,
    database: payload.database,
    version: payload.version,
    transaction: Boolean(payload.transaction),
    editorSql: payload.editorSql,
    table: payload.table,
    mentions: payload.mentions.map(item => String(item)),
    messages: payload.messages.map(message => ({ role: message.role, content: message.content })),
    notes: payload.notes.map(note => String(note)),
  }

  const unsubscribe = aiBridge.onStream(event => {
    if (event.requestId === plain.requestId) onEvent(event)
  })

  void aiBridge.chat(plain)
    .then(result => {
      if (!result || !result.ok) {
        onEvent({ requestId: plain.requestId, type: 'error', error: result?.error ?? '请求失败' })
        unsubscribe()
      }
    })
    .catch(error => {
      onEvent({
        requestId: plain.requestId,
        type: 'error',
        error: error instanceof Error ? error.message : '请求失败',
      })
      unsubscribe()
    })

  return { ok: true, unsubscribe }
}

export async function aiCancel(requestId: string) {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手' }
  try {
    return await aiBridge.cancel(requestId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '取消失败' }
  }
}

/** 用户确认后，由主进程执行已提交的写操作 */
export async function aiApproveWrite(proposalId: string): Promise<AiWriteResult> {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手' }
  try {
    return await aiBridge.approveWrite(proposalId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '执行失败' }
  }
}

export async function aiRejectWrite(proposalId: string): Promise<{ ok: boolean; error?: string }> {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手' }
  try {
    return await aiBridge.rejectWrite(proposalId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '取消失败' }
  }
}

/** 仅查询是否已保存 Key，主进程不会回传 Key 本身 */
export async function aiHasKey(): Promise<boolean> {
  if (!aiBridge) return false
  try {
    const result = await aiBridge.hasKey()
    return Boolean(result?.has)
  } catch {
    return false
  }
}

export async function aiSetKey(key: string): Promise<{ ok: boolean; error?: string }> {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手' }
  try {
    return await aiBridge.setKey(key)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '保存失败' }
  }
}

export async function aiClearKey(): Promise<{ ok: boolean; error?: string }> {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手' }
  try {
    return await aiBridge.clearKey()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '清除失败' }
  }
}

/** 设置页测试连接：验证地址、模型与已保存的 API Key */
export async function aiTest(): Promise<AiTestResult> {
  if (!aiBridge) return { ok: false, error: '当前环境不支持 AI 助手' }
  try {
    return await aiBridge.test()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '测试失败' }
  }
}

/** 默认隐私设置：与主进程一致（默认开启脱敏、无屏蔽表） */
export const DEFAULT_AI_PRIVACY: AiPrivacy = { maskSensitive: true, blockedTables: [] }

/** 读取主进程持有的 AI 配置（接口地址 / 模型 / Key 绑定状态 / 隐私设置） */
export async function aiGetConfig(): Promise<AiConfig> {
  if (!aiBridge) return { baseUrl: '', model: '', hasKey: false, privacy: { ...DEFAULT_AI_PRIVACY } }
  try {
    const result = await aiBridge.configGet()
    return {
      baseUrl: String(result.baseUrl || ''),
      model: String(result.model || ''),
      hasKey: Boolean(result.hasKey),
      privacy: {
        maskSensitive: result.privacy?.maskSensitive !== false,
        blockedTables: Array.isArray(result.privacy?.blockedTables) ? result.privacy.blockedTables : [],
      },
    }
  } catch {
    return { baseUrl: '', model: '', hasKey: false, privacy: { ...DEFAULT_AI_PRIVACY } }
  }
}

/** 保存 AI 配置；接口地址变更时主进程会清除已绑定的 Key；隐私设置一并保存 */
export async function aiSaveConfig(payload: {
  baseUrl: string
  model: string
  privacy?: AiPrivacy
}): Promise<AiConfigSaveResult> {
  if (!aiBridge) return { ok: true }
  try {
    return await aiBridge.configSave({
      baseUrl: payload.baseUrl,
      model: payload.model,
      privacy: payload.privacy,
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '保存失败' }
  }
}