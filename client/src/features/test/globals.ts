/**
 * API 请求的公共配置：全局请求头与环境变量。
 *
 * 全局请求头会附加到每个请求，与请求内同名头冲突时以请求内为准；
 * 环境变量用 {{name}} 在 URL、参数、请求头、请求体与授权信息里引用，
 * 只在发送时替换，保存到「全部接口」的配置仍保留占位符。
 * 桌面端持久化在主进程 userData 目录的 api-globals.json（经 IPC 读写），
 * 浏览器预览没有主进程桥，退回 localStorage。
 */
import { computed, ref, watch } from 'vue'
import { blankRow, type KeyValueRow, type RequestDraft } from './requests'
import { reportStorageFailure } from '@/lib/storage'

const STORAGE_KEY = 'dataforge.apiGlobals.v1'
const MAX_ROWS = 200
const MAX_KEY = 200
const MAX_VALUE = 4000
const MAX_DESC = 200
const MAX_ENVIRONMENTS = 20
const MAX_ENV_NAME = 60
/** 变量占位符：{{ name }}，名字允许字母、数字、下划线、点与短横线 */
const VAR_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g

/** 公共配置弹窗的分区 */
export type GlobalsTab = 'headers' | 'variables' | 'environments' | 'request'

export const DEFAULT_TIMEOUT_SECONDS = 30
export const MIN_TIMEOUT_SECONDS = 1
export const MAX_TIMEOUT_SECONDS = 120

interface StoredRow {
  enabled: boolean
  key: string
  value: string
  desc: string
}

interface StoredSettings {
  timeoutSeconds: number
  /** 是否自动携带 Cookie 罐里的内容 */
  cookieEnabled: boolean
}

function normalizeTimeout(raw: unknown): number {
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_SECONDS
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(value)))
}

interface DesktopGlobalsBridge {
  load?: () => Promise<unknown>
  save?: (data: unknown) => Promise<{ ok: boolean; error?: string; path?: string }>
}

/** 一套环境：dev / test / prod 各自的变量，切换后同名变量覆盖默认值 */
export interface ApiEnvironment {
  id: string
  name: string
  variables: KeyValueRow[]
}

interface StoredGlobals {
  version: number
  settings: StoredSettings
  headers: StoredRow[]
  variables: StoredRow[]
  environments?: { id: string; name: string; variables: StoredRow[] }[]
  activeEnvironmentId?: string
}

function desktopApiGlobals(): DesktopGlobalsBridge | undefined {
  return (window as unknown as { desktop?: { apiGlobals?: DesktopGlobalsBridge } }).desktop?.apiGlobals
}

function text(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

/** 归一化存储里的行：丢弃全空行，每行分配新的行 id */
function normalizeRows(raw: unknown): KeyValueRow[] {
  const rows: KeyValueRow[] = []
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue
      const data = entry as Record<string, unknown>
      const row = blankRow()
      row.enabled = data.enabled !== false
      row.key = text(data.key, MAX_KEY).trim()
      row.value = text(data.value, MAX_VALUE)
      row.desc = text(data.desc, MAX_DESC).trim()
      if (!row.key && !row.value) continue
      rows.push(row)
      if (rows.length >= MAX_ROWS) break
    }
  }
  // 末尾留一行空行供快捷录入
  rows.push(blankRow())
  return rows
}

interface NormalizedGlobals {
  headers: KeyValueRow[]
  variables: KeyValueRow[]
  environments: ApiEnvironment[]
  activeEnvironmentId: string
  timeoutSeconds: number
  cookieEnabled: boolean
}

/** 环境 id 由前端生成，只允许安全字符，避免变成任意键名或选择器 */
function normalizeEnvironment(raw: unknown): ApiEnvironment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const data = raw as Record<string, unknown>
  const id = text(data.id, 64).trim()
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null
  return {
    id,
    name: text(data.name, MAX_ENV_NAME).trim() || '未命名环境',
    variables: normalizeRows(data.variables),
  }
}

function normalizeEnvironments(raw: unknown): ApiEnvironment[] {
  if (!Array.isArray(raw)) return []
  const list: ApiEnvironment[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const env = normalizeEnvironment(item)
    if (!env || seen.has(env.id)) continue
    seen.add(env.id)
    list.push(env)
    if (list.length >= MAX_ENVIRONMENTS) break
  }
  return list
}

function normalizeGlobals(raw: unknown): NormalizedGlobals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const data = raw as Record<string, unknown>
  if (!Array.isArray(data.headers) && !Array.isArray(data.variables)) return null
  const settings = (data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)
    ? data.settings
    : {}) as Record<string, unknown>
  const environments = normalizeEnvironments(data.environments)
  const wanted = text(data.activeEnvironmentId, 64).trim()
  return {
    headers: normalizeRows(data.headers),
    variables: normalizeRows(data.variables),
    environments,
    activeEnvironmentId: environments.some(env => env.id === wanted) ? wanted : '',
    timeoutSeconds: normalizeTimeout(settings.timeoutSeconds),
    cookieEnabled: settings.cookieEnabled !== false,
  }
}

function readLocal(): NormalizedGlobals {
  const empty: NormalizedGlobals = {
    headers: [],
    variables: [],
    environments: [],
    activeEnvironmentId: '',
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    cookieEnabled: true,
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return empty
    return normalizeGlobals(JSON.parse(raw)) ?? empty
  } catch {
    return empty
  }
}

const initial = readLocal()
const globalHeaders = ref<KeyValueRow[]>(initial.headers.length ? initial.headers : [blankRow()])
const variables = ref<KeyValueRow[]>(initial.variables.length ? initial.variables : [blankRow()])
/** 多套环境：dev / test / prod 各自的变量，切换后同名变量覆盖默认值 */
export const environments = ref<ApiEnvironment[]>(initial.environments)
/** 当前启用的环境 id；空字符串表示不使用环境 */
export const activeEnvironmentId = ref<string>(initial.activeEnvironmentId)
/** 单次请求超时（秒），发送时按毫秒传给主进程 */
export const timeoutSeconds = ref<number>(initial.timeoutSeconds)
/** 是否自动携带 Cookie 罐里的内容 */
export const cookieEnabled = ref<boolean>(initial.cookieEnabled)

let persistTimer: number | null = null

/** 已启用且填了名称的全局请求头，按原顺序展开成待附加的列表 */
export const enabledGlobalHeaders = computed(() =>
  globalHeaders.value
    .filter(row => row.enabled && row.key.trim())
    .map(row => ({ name: row.key.trim(), value: row.value })),
)

/** 当前启用的环境（未选择时为 null，请求只使用默认变量） */
export const activeEnvironment = computed<ApiEnvironment | null>(
  () => environments.value.find(env => env.id === activeEnvironmentId.value) ?? null,
)

/**
 * 变量名 -> 值：默认变量先入表，当前环境里的同名变量覆盖默认值。
 * 环境没有定义的变量仍然回落到默认变量，避免每个环境都重复 baseUrl 之类。
 */
export const variableMap = computed(() => {
  const map = new Map<string, string>()
  for (const row of variables.value) {
    const name = row.key.trim()
    if (!row.enabled || !name || map.has(name)) continue
    map.set(name, row.value)
  }
  const env = activeEnvironment.value
  if (env) {
    for (const row of env.variables) {
      const name = row.key.trim()
      if (!row.enabled || !name) continue
      map.set(name, row.value)
    }
  }
  return map
})

export const globalHeaderCount = computed(() => enabledGlobalHeaders.value.length)
/** 「环境变量」标签里展示的默认变量数量（不含环境覆盖） */
export const defaultVariableCount = computed(() =>
  variables.value.filter(row => row.enabled && row.key.trim()).length)
export const variableCount = computed(() => variableMap.value.size)

/** 落盘快照：map 之后都是纯对象，避免响应式代理无法通过 IPC 的结构化克隆 */
function snapshotData(): StoredGlobals {
  const plain = (rows: KeyValueRow[]): StoredRow[] =>
    rows
      .filter(row => row.key.trim() || row.value.trim())
      .map(row => ({
        enabled: row.enabled,
        key: row.key.trim(),
        value: row.value,
        desc: row.desc.trim(),
      }))
  return {
    version: 2,
    settings: {
      timeoutSeconds: normalizeTimeout(timeoutSeconds.value),
      cookieEnabled: cookieEnabled.value,
    },
    headers: plain(globalHeaders.value),
    variables: plain(variables.value),
    environments: environments.value.map(env => ({
      id: env.id,
      name: env.name.trim().slice(0, MAX_ENV_NAME) || '未命名环境',
      variables: plain(env.variables),
    })),
    activeEnvironmentId: activeEnvironmentId.value,
  }
}

function persistNow() {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer)
    persistTimer = null
  }
  const data = snapshotData()
  const bridge = desktopApiGlobals()
  if (bridge?.load && bridge.save) {
    try {
      void bridge.save(data)
        .then(result => {
          if (!result || !result.ok) console.warn('[api-globals] 保存失败：', result && result.error)
        })
        .catch(error => console.warn('[api-globals] 保存失败：', error))
    } catch (error) {
      console.warn('[api-globals] 保存失败：', error)
    }
    return
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
  } catch {
    // 配额不足时保留内存数据，但要提示用户这些环境变量没有落盘
    reportStorageFailure()
  }
}

function schedulePersist() {
  if (persistTimer !== null) window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(persistNow, 220)
}

watch(
  [globalHeaders, variables, environments, activeEnvironmentId, timeoutSeconds, cookieEnabled],
  schedulePersist,
  { deep: true },
)

/** 页面隐藏或卸载前把防抖窗口内的修改立刻落盘 */
function flushPending() {
  if (persistTimer !== null) persistNow()
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPending)
  window.addEventListener('beforeunload', flushPending)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPending()
  })
}

/** 启动时从主进程文件加载；文件为空而本地有遗留数据时迁移过去 */
async function hydrateFromDesktop() {
  const bridge = desktopApiGlobals()
  if (!bridge?.load || !bridge?.save) return
  try {
    const remote = normalizeGlobals(await bridge.load())
    if (remote
      && (remote.headers.length > 1
        || remote.variables.length > 1
        || remote.environments.length > 0)) {
      globalHeaders.value = remote.headers
      variables.value = remote.variables
      environments.value = remote.environments
      activeEnvironmentId.value = remote.activeEnvironmentId
      timeoutSeconds.value = remote.timeoutSeconds
      cookieEnabled.value = remote.cookieEnabled
      return
    }
    if (remote) {
      timeoutSeconds.value = remote.timeoutSeconds
      cookieEnabled.value = remote.cookieEnabled
    }
    if (globalHeaders.value.length > 1 || variables.value.length > 1) {
      await bridge.save(snapshotData())
    }
  } catch {
    /* 读取失败时沿用内存（localStorage）数据，不阻断使用 */
  }
}

void hydrateFromDesktop()

/**
 * 内置动态变量（$ 开头）：发送时实时取值。
 * 这是「前置脚本」里时间戳 / 随机数这类需求的安全替代——项目不做 eval，
 * 所以不提供任意 JS 脚本；需要签名的场景以后可以加 $hmac 之类的内置函数。
 */
const DYNAMIC_VARS: Record<string, () => string> = {
  $timestamp: () => String(Math.floor(Date.now() / 1000)),
  $timestampMs: () => String(Date.now()),
  $uuid: () => {
    const cryptoApi = globalThis.crypto
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  },
  $isoDate: () => new Date().toISOString(),
  $date: () => new Date().toISOString().slice(0, 10),
}

export const DYNAMIC_VAR_NAMES = Object.keys(DYNAMIC_VARS)

function dynamicValue(name: string): string | undefined {
  const factory = DYNAMIC_VARS[name]
  return factory ? factory() : undefined
}

/** 替换 {{name}}：未定义的变量保留原文，便于用户看出漏配；$ 开头的内置变量实时取值 */
export function resolveVariables(input: string, map: Map<string, string> = variableMap.value): string {
  if (!input) return input
  return input.replace(VAR_PATTERN, (match, name: string) => {
    const value = map.get(name)
    if (value !== undefined) return value
    // 动态变量不能走缓存：同一个 $timestamp 在两次发送之间应该不同
    const dynamic = dynamicValue(name)
    return dynamic === undefined ? match : dynamic
  })
}

/** 文本里引用了但没定义（或未启用）的变量名，去重后返回；内置动态变量不算缺失 */
export function unresolvedVariables(input: string, map: Map<string, string> = variableMap.value): string[] {
  if (!input) return []
  const missing = new Set<string>()
  for (const match of input.matchAll(VAR_PATTERN)) {
    const name = match[1]
    if (!map.has(name) && dynamicValue(name) === undefined) missing.add(name)
  }
  return [...missing]
}

/**
 * 用当前变量填充一份草稿副本：只替换发送用的内容，
 * 草稿本身保持 {{name}} 原文，保存到接口列表时也不会被固化。
 */
export function withVariables(target: RequestDraft): RequestDraft {
  const map = variableMap.value
  if (!map.size) return target
  const resolve = (value: string) => resolveVariables(value, map)
  const rows = (list: KeyValueRow[]): KeyValueRow[] =>
    list.map(row => ({ ...row, key: resolve(row.key), value: resolve(row.value) }))
  return {
    ...target,
    url: resolve(target.url),
    params: rows(target.params),
    headers: rows(target.headers),
    bodyText: resolve(target.bodyText),
    formFields: rows(target.formFields),
    authToken: resolve(target.authToken),
    authUser: resolve(target.authUser),
    authPassword: resolve(target.authPassword),
  }
}

/** 合并全局请求头：请求内显式设置的请求头优先级更高（名称忽略大小写） */
export function mergeGlobalHeaders(headers: Record<string, string>): Record<string, string> {
  const shared = enabledGlobalHeaders.value
  if (!shared.length) return headers
  const merged = new Map<string, { name: string; value: string }>()
  for (const item of shared) merged.set(item.name.toLowerCase(), item)
  for (const [name, value] of Object.entries(headers)) merged.set(name.toLowerCase(), { name, value })
  const output: Record<string, string> = {}
  for (const item of merged.values()) output[item.name] = item.value
  return output
}

/* ── 环境管理 ──────────────────────────────────────────────────── */

let envSeq = 0
function nextEnvironmentId() {
  envSeq += 1
  return `env-${Date.now().toString(36)}-${envSeq}`
}

/** 新建环境并立即启用；变量先给一行空行方便录入 */
export function addEnvironment(name?: string): { ok: boolean; id?: string; error?: string } {
  if (environments.value.length >= MAX_ENVIRONMENTS) {
    return { ok: false, error: `最多 ${MAX_ENVIRONMENTS} 个环境` }
  }
  const env: ApiEnvironment = {
    id: nextEnvironmentId(),
    name: String(name || '').trim().slice(0, MAX_ENV_NAME) || `环境 ${environments.value.length + 1}`,
    variables: [blankRow()],
  }
  environments.value = [...environments.value, env]
  activeEnvironmentId.value = env.id
  return { ok: true, id: env.id }
}

/** 复制一套环境（行 id 重新生成），便于从 dev 派生 test */
export function duplicateEnvironment(id?: string): { ok: boolean; id?: string; error?: string } {
  const source = environments.value.find(env => env.id === (id || activeEnvironmentId.value))
  if (!source) return { ok: false, error: '没有可复制的环境' }
  if (environments.value.length >= MAX_ENVIRONMENTS) {
    return { ok: false, error: `最多 ${MAX_ENVIRONMENTS} 个环境` }
  }
  const env: ApiEnvironment = {
    id: nextEnvironmentId(),
    name: `${source.name} 副本`.slice(0, MAX_ENV_NAME),
    variables: source.variables.map(row => ({
      ...blankRow(),
      enabled: row.enabled,
      key: row.key,
      value: row.value,
      desc: row.desc,
    })),
  }
  environments.value = [...environments.value, env]
  activeEnvironmentId.value = env.id
  return { ok: true, id: env.id }
}

export function removeEnvironment(id: string) {
  environments.value = environments.value.filter(env => env.id !== id)
  if (activeEnvironmentId.value === id) activeEnvironmentId.value = ''
}

/** 环境名留空时保留原名 */
export function renameEnvironment(id: string, name: string) {
  const env = environments.value.find(item => item.id === id)
  if (!env) return
  env.name = String(name || '').trim().slice(0, MAX_ENV_NAME) || env.name
}

/** 切换环境；id 不存在时视为不使用环境 */
export function setActiveEnvironment(id: string) {
  activeEnvironmentId.value = environments.value.some(env => env.id === id) ? id : ''
}

export function useApiGlobals() {
  return {
    globalHeaders,
    variables,
    timeoutSeconds,
    environments,
    activeEnvironmentId,
    activeEnvironment,
    addEnvironment,
    duplicateEnvironment,
    removeEnvironment,
    renameEnvironment,
    setActiveEnvironment,
  }
}
