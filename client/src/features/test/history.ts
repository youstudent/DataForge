/**
 * 请求历史：记录每次发送的结果与可复用的请求配置。
 * 只存在本机 localStorage（最多 20 条），不占接口存储，也不影响「全部接口」。
 */
import { ref } from 'vue'
import type { RequestConfig } from './request'
import { activeId, applyConfig, createDraft, drafts } from './requests'

const STORAGE_KEY = 'dataforge.apiHistory.v1'
const MAX_ENTRIES = 20
/** 单条历史里的请求体上限：历史只是快捷入口，不保存超大内容 */
const MAX_BODY = 16 * 1024
const MAX_TEXT = 4000

export interface ApiHistoryEntry {
  id: string
  at: number
  name: string
  method: string
  /** 发送时解析后的完整地址（含参数与变量替换） */
  url: string
  status: number
  elapsed: number
  size: number
  error: string
  config: RequestConfig
}

function text(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function normalizeConfig(raw: unknown): RequestConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const rows = (value: unknown): RequestConfig['headers'] =>
    (Array.isArray(value) ? value : [])
      .filter(item => item && typeof item === 'object')
      .map(item => {
        const row = item as Record<string, unknown>
        return {
          enabled: row.enabled !== false,
          key: text(row.key, MAX_TEXT),
          value: text(row.value, MAX_TEXT),
          desc: text(row.desc, 200),
        }
      })
      .filter(row => row.key.trim() || row.value.trim())
      .slice(0, 200)
  const method = String(data.method || 'GET').toUpperCase()
  const bodyMode = String(data.bodyMode || 'none')
  const authMode = String(data.authMode || 'none')
  return {
    name: text(data.name, 80) || '未命名接口',
    method,
    url: text(data.url, 4000),
    params: rows(data.params),
    headers: rows(data.headers),
    bodyMode: (['none', 'json', 'form', 'raw'].includes(bodyMode) ? bodyMode : 'none') as RequestConfig['bodyMode'],
    bodyText: text(data.bodyText, MAX_BODY),
    formFields: rows(data.formFields),
    rawType: text(data.rawType, 120),
    authMode: (['none', 'bearer', 'basic'].includes(authMode) ? authMode : 'none') as RequestConfig['authMode'],
    authToken: text(data.authToken, MAX_TEXT),
    authUser: text(data.authUser, MAX_TEXT),
    authPassword: text(data.authPassword, MAX_TEXT),
  }
}

function normalizeEntry(raw: unknown): ApiHistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const config = normalizeConfig(data.config)
  if (!config) return null
  const id = text(data.id, 80).trim()
  if (!id) return null
  return {
    id,
    at: Number(data.at) || Date.now(),
    name: text(data.name, 80) || config.name,
    method: text(data.method, 10).toUpperCase() || config.method,
    url: text(data.url, 4000),
    status: Number(data.status) || 0,
    elapsed: Number(data.elapsed) || 0,
    size: Number(data.size) || 0,
    error: text(data.error, 400),
    config,
  }
}

function readLocal(): ApiHistoryEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const list: ApiHistoryEntry[] = []
    for (const item of parsed) {
      const entry = normalizeEntry(item)
      if (entry) list.push(entry)
      if (list.length >= MAX_ENTRIES) break
    }
    return list
  } catch {
    return []
  }
}

export const apiHistory = ref<ApiHistoryEntry[]>(readLocal())

/** 认证类字段名：落盘前抹掉，避免 Bearer / Cookie 之类的凭据留在 localStorage */
const SECRET_NAME = /(authorization|cookie|token|secret|passw|api[-_]?key|access[-_]?key)/i

function redactRows(rows: RequestConfig['headers']): RequestConfig['headers'] {
  return rows.map(row => (SECRET_NAME.test(row.key) ? { ...row, value: '' } : row))
}

/**
 * 历史记录只落盘「可公开」的请求配置：authToken / authPassword 与认证类请求头在写入前清空。
 * 内存中的历史仍保留原值，本次运行内可以直接复用；重启后需要重新填写凭据。
 * 请求体（bodyText）不做自动识别，可能含口令，属于用户自己填写的业务数据。
 */
function redactConfig(config: RequestConfig): RequestConfig {
  return {
    ...config,
    authToken: '',
    authPassword: '',
    headers: redactRows(config.headers),
    params: redactRows(config.params),
  }
}

function persist() {
  try {
    const safe = apiHistory.value.map(entry => ({ ...entry, config: redactConfig(entry.config) }))
    localStorage.setItem(STORAGE_KEY, JSON.stringify(safe))
  } catch {
    /* 配额不足时保留内存数据，下次发送会再尝试 */
  }
}

/** 记录一次发送结果：相同方法+地址的旧记录会被顶到最前，避免刷屏 */
export function recordHistory(entry: Omit<ApiHistoryEntry, 'id' | 'at'> & { id?: string }): void {
  const id = entry.id || `hist-${Date.now().toString(36)}`
  const next: ApiHistoryEntry = {
    ...entry,
    id,
    at: Date.now(),
    config: { ...entry.config, bodyText: entry.config.bodyText.slice(0, MAX_BODY) },
  }
  // 同方法同地址的旧记录直接替换，避免反复调试同一条接口时刷屏
  const rest = apiHistory.value.filter(item => (
    item.id !== id && !(item.method === next.method && item.url === next.url)
  ))
  apiHistory.value = [next, ...rest].slice(0, MAX_ENTRIES)
  persist()
}

export function removeHistoryEntry(id: string): void {
  apiHistory.value = apiHistory.value.filter(item => item.id !== id)
  persist()
}

export function clearHistory(): void {
  apiHistory.value = []
  persist()
}

/** 用历史记录里的配置新建一个草稿并切过去 */
export function reuseHistoryEntry(entry: ApiHistoryEntry) {
  const draft = createDraft()
  applyConfig(draft, entry.config, '')
  drafts.value.push(draft)
  activeId.value = draft.id
  return draft
}
