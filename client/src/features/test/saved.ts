/**
 * 已保存接口列表与目录：API 请求页左侧「全部接口」的数据源。
 * 桌面端持久化在主进程 userData 目录的 api-store.json（经 IPC 读写）；
 * 浏览器预览没有主进程桥，退回 localStorage。只保存请求配置，不保存响应。
 * 存储格式 v2：{ version, folders, items }；旧的纯数组格式会在加载时自动迁移。
 */
import { ref, watch } from 'vue'
import type {
  AssertionData, AssertionOperator, AssertionSource, FileData, RequestConfig, RowData, SavedApiRequest,
} from './request'
import {
  activeId, applyConfig, configOf, createDraft, drafts, signatureOf, suggestName,
  type RequestDraft,
} from './requests'
import { reportStorageFailure } from '@/lib/storage'

const LEGACY_KEY = 'dataforge.apiRequests.v1'
const MAX_ITEMS = 300
const MAX_FOLDERS = 100
const MAX_NAME = 80
const MAX_URL = 4000
const MAX_ROW_TEXT = 4000
const MAX_BODY = 512 * 1024

const BODY_MODES = new Set(['none', 'json', 'form', 'raw', 'multipart'])
const AUTH_MODES = new Set(['none', 'bearer', 'basic'])
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const RAW_TYPES = new Set([
  '', 'text/plain', 'application/xml', 'text/html', 'text/csv', 'application/javascript',
])

/** 接口目录，支持嵌套；parentId 为 null 表示根目录 */
export interface ApiFolder {
  id: string
  name: string
  parentId: string | null
  open: boolean
  createdAt: number
}

function uid(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID()
  return `api-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function text(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.slice(0, limit) : ''
}

function normalizeRows(raw: unknown): RowData[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const row = item as Record<string, unknown>
      return {
        enabled: row.enabled !== false,
        key: text(row.key, MAX_ROW_TEXT),
        value: text(row.value, MAX_ROW_TEXT),
        desc: text(row.desc, 200),
      }
    })
    .filter(row => row.key.trim() || row.value.trim())
    .slice(0, 200)
}

const ASSERTION_SOURCES = new Set<string>(['status', 'body', 'path', 'elapsed'])
const ASSERTION_OPERATORS = new Set<string>(['eq', 'neq', 'contains', 'lt', 'gt'])

/** 断言：来源与比较方式限定在白名单内，期望值为空的丢弃 */
function normalizeAssertions(raw: unknown): AssertionData[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const row = item as Record<string, unknown>
      const source = String(row.source || 'status')
      const operator = String(row.operator || 'eq')
      return {
        enabled: row.enabled !== false,
        source: (ASSERTION_SOURCES.has(source) ? source : 'status') as AssertionSource,
        path: text(row.path, 200).trim(),
        operator: (ASSERTION_OPERATORS.has(operator) ? operator : 'eq') as AssertionOperator,
        expected: text(row.expected, 500),
      }
    })
    .filter(row => row.expected.trim())
    .slice(0, 30)
}

/** 上传文件：没有令牌的行丢弃（令牌是主进程发放的，重启后需要重新选择） */
function normalizeFiles(raw: unknown): FileData[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const row = item as Record<string, unknown>
      return {
        enabled: row.enabled !== false,
        key: text(row.key, 120).trim(),
        token: text(row.token, 120).trim(),
        fileName: text(row.fileName, 260),
        desc: text(row.desc, 200),
      }
    })
    .filter(row => row.key && row.token)
    .slice(0, 20)
}

/** 校验并归一化一份请求配置，损坏字段直接回落默认值 */
export function normalizeRequestConfig(raw: unknown): RequestConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const url = text(data.url, MAX_URL).trim()
  const name = text(data.name, MAX_NAME).trim()
  if (!url && !name) return null
  const method = String(data.method || 'GET').toUpperCase()
  const bodyMode = String(data.bodyMode || 'none')
  const authMode = String(data.authMode || 'none')
  const rawType = String(data.rawType || '')
  return {
    name: name || '未命名接口',
    method: METHODS.has(method) ? method : 'GET',
    url,
    params: normalizeRows(data.params),
    headers: normalizeRows(data.headers),
    bodyMode: (BODY_MODES.has(bodyMode) ? bodyMode : 'none') as RequestConfig['bodyMode'],
    bodyText: text(data.bodyText, MAX_BODY),
    formFields: normalizeRows(data.formFields),
    rawType: (RAW_TYPES.has(rawType) ? rawType : '') as string,
    authMode: (AUTH_MODES.has(authMode) ? authMode : 'none') as RequestConfig['authMode'],
    authToken: text(data.authToken, MAX_ROW_TEXT),
    authUser: text(data.authUser, MAX_ROW_TEXT),
    authPassword: text(data.authPassword, MAX_ROW_TEXT),
    assertions: normalizeAssertions(data.assertions),
    files: normalizeFiles(data.files),
  }
}

function normalizeFolder(raw: unknown): ApiFolder | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const id = text(data.id, 80).trim()
  if (!id) return null
  const parentId = text(data.parentId, 80).trim()
  const createdAt = Number(data.createdAt)
  return {
    id,
    name: text(data.name, MAX_NAME).trim() || '新建文件夹',
    parentId: parentId || null,
    open: data.open !== false,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
  }
}

function normalizeSaved(raw: unknown): SavedApiRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const config = normalizeRequestConfig(data)
  if (!config || !config.url) return null
  const id = text(data.id, 80).trim()
  if (!id) return null
  const createdAt = Number(data.createdAt)
  const updatedAt = Number(data.updatedAt)
  return {
    ...config,
    id,
    folderId: text(data.folderId, 80).trim() || null,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
  }
}

interface DesktopBridge {
  apiStore?: {
    load?: () => Promise<unknown>
    save?: (data: unknown) => Promise<{ ok: boolean; error?: string; path?: string }>
  }
}

function desktopApiStore(): DesktopBridge['apiStore'] | undefined {
  return (window as unknown as { desktop?: DesktopBridge }).desktop?.apiStore
}

/** 校验并归一化存储数据：v2 对象、旧纯数组都能识别，损坏部分丢弃 */
function normalizeStoreData(raw: unknown): { items: SavedApiRequest[]; folders: ApiFolder[] } {
  let rawItems: unknown[] = []
  let rawFolders: unknown[] = []
  if (Array.isArray(raw)) {
    // 旧格式：纯接口数组，没有目录
    rawItems = raw
  } else if (raw && typeof raw === 'object') {
    const data = raw as Record<string, unknown>
    if (Array.isArray(data.items)) rawItems = data.items
    if (Array.isArray(data.folders)) rawFolders = data.folders
  }

    const folderIds = new Set<string>()
    const folderList: ApiFolder[] = []
    for (const entry of rawFolders) {
      const folder = normalizeFolder(entry)
      if (!folder || folderIds.has(folder.id)) continue
      folderIds.add(folder.id)
      folderList.push(folder)
      if (folderList.length >= MAX_FOLDERS) break
    }
    // 指向不存在目录的引用一律回落到根目录
    for (const folder of folderList) {
      if (folder.parentId && !folderIds.has(folder.parentId)) folder.parentId = null
    }

    const seen = new Set<string>()
    const items: SavedApiRequest[] = []
    for (const entry of rawItems) {
      const item = normalizeSaved(entry)
      if (!item || seen.has(item.id)) continue
      seen.add(item.id)
      if (item.folderId && !folderIds.has(item.folderId)) item.folderId = null
      items.push(item)
      if (items.length >= MAX_ITEMS) break
    }
    // 不排序：数组顺序即显示顺序，拖拽排序直接写回数组
    return { items, folders: folderList }
}
function loadLegacy(): { items: SavedApiRequest[]; folders: ApiFolder[] } {
  try {
    const raw = localStorage.getItem(LEGACY_KEY)
    if (!raw) return { items: [], folders: [] }
    return normalizeStoreData(JSON.parse(raw))
  } catch {
    return { items: [], folders: [] }
  }
}

const initial = loadLegacy()
const saved = ref<SavedApiRequest[]>(initial.items)
const folders = ref<ApiFolder[]>(initial.folders)
/** 侧栏当前选中的目录：新建接口会落到这里 */
const activeFolderId = ref('')
let persistTimer: number | null = null
let legacyCleared = false

/**
 * 落盘快照：响应式代理无法通过 IPC 的结构化克隆（V8 会抛
 * 「could not be cloned」），所以先转成纯对象再交给主进程。
 */
function snapshotData() {
  return {
    version: 2,
    folders: JSON.parse(JSON.stringify(folders.value)) as ApiFolder[],
    items: JSON.parse(JSON.stringify(saved.value)) as SavedApiRequest[],
  }
}

function clearLegacyStorage() {
  if (legacyCleared) return
  legacyCleared = true
  try {
    localStorage.removeItem(LEGACY_KEY)
  } catch {
    /* 忽略清理失败 */
  }
}

function persistNow() {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer)
    persistTimer = null
  }
  const data = snapshotData()
  const bridge = desktopApiStore()
  if (bridge?.load && bridge.save) {
    try {
      void bridge.save(data)
        .then(result => {
          if (result && result.ok) clearLegacyStorage()
          else console.warn('[api-store] 保存失败：', result && result.error)
        })
        .catch(error => {
          /* 主进程写入失败时保留内存数据，下次修改会重试 */
          console.warn('[api-store] 保存失败：', error)
        })
    } catch (error) {
      // invoke 的参数无法结构化克隆时会同步抛错，不能让异常冒到定时器里
      console.warn('[api-store] 保存失败：', error)
    }
    return
  }
  try {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(data))
  } catch {
    // 配额不足时保留内存数据，不阻断操作，但提示接口列表没有落盘
    reportStorageFailure()
  }
}

function schedulePersist() {
  if (persistTimer !== null) window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(persistNow, 220)
}

watch([saved, folders], schedulePersist, { deep: true })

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

/** 启动时从主进程文件加载数据；文件为空且本地有遗留数据时自动迁移过去 */
async function hydrateFromDesktop() {
  const bridge = desktopApiStore()
  if (!bridge?.load || !bridge?.save) return
  try {
    const remote = normalizeStoreData(await bridge.load())
    if (remote.items.length || remote.folders.length) {
      saved.value = remote.items
      folders.value = remote.folders
      clearLegacyStorage()
    } else if (saved.value.length || folders.value.length) {
      const result = await bridge.save(snapshotData())
      if (result && result.ok) clearLegacyStorage()
    } else {
      clearLegacyStorage()
    }
  } catch {
    /* 读取失败时沿用内存（localStorage 迁移）数据，不阻断使用 */
  }
}

void hydrateFromDesktop()

export function useSavedRequests() {
  return { saved, folders, activeFolderId }
}

export function findSaved(id: string): SavedApiRequest | undefined {
  return saved.value.find(item => item.id === id)
}

export function folderById(id: string | null | undefined): ApiFolder | undefined {
  if (!id) return undefined
  return folders.value.find(folder => folder.id === id)
}

/** 当前目录名，根目录返回空串（用于界面展示归属） */
export function activeFolderName(): string {
  return folderById(activeFolderId.value)?.name ?? ''
}

/** 该目录的全部子孙目录 ID（不含自身） */
export function descendantFolderIds(id: string): string[] {
  const result: string[] = []
  const walk = (parent: string) => {
    for (const folder of folders.value) {
      if (folder.parentId === parent) {
        result.push(folder.id)
        walk(folder.id)
      }
    }
  }
  walk(id)
  return result
}

/** 目录的完整路径文案，如「电商 / 商品」 */
export function folderPathLabel(id: string): string {
  const names: string[] = []
  let current = folderById(id)
  let guard = 0
  while (current && guard < 10) {
    names.unshift(current.name)
    current = folderById(current.parentId)
    guard += 1
  }
  return names.join(' / ')
}

export function createFolder(parentId: string | null = null, name = '新建文件夹'): ApiFolder | null {
  if (parentId && !folderById(parentId)) return null
  if (folders.value.length >= MAX_FOLDERS) return null
  const now = Date.now()
  const folder: ApiFolder = {
    id: uid(),
    name: name.slice(0, MAX_NAME),
    parentId,
    open: true,
    createdAt: now,
  }
  folders.value.push(folder)
  activeFolderId.value = folder.id
  return folder
}

export function renameFolder(id: string, rawName: string): boolean {
  const name = rawName.trim().slice(0, MAX_NAME)
  if (!name) return false
  const folder = folderById(id)
  if (!folder) return false
  folder.name = name
  return true
}

export function toggleFolder(id: string) {
  const folder = folderById(id)
  if (folder) folder.open = !folder.open
}

/** 删除目录及其子目录；目录内的接口移回根目录，返回被清理的数量 */
export function removeFolder(id: string): { folders: number; items: number } {
  const ids = [id, ...descendantFolderIds(id)]
  const idSet = new Set(ids)
  let movedItems = 0
  for (const item of saved.value) {
    if (item.folderId && idSet.has(item.folderId)) {
      item.folderId = null
      movedItems += 1
    }
  }
  folders.value = folders.value.filter(folder => !idSet.has(folder.id))
  for (const draft of drafts.value) {
    if (draft.folderId && idSet.has(draft.folderId)) draft.folderId = ''
  }
  if (idSet.has(activeFolderId.value)) activeFolderId.value = ''
  return { folders: ids.length, items: movedItems }
}

/**
 * 把接口移动到指定目录，并插入到该目录内第 index 个位置（越界则放到末尾）。
 * 目录不变时就是同目录内的上下排序；目录变化时同时完成「移动 + 插入」。
 */
export function reorderSaved(id: string, folderId: string | null, index: number): boolean {
  if (folderId && !folderById(folderId)) return false
  const from = saved.value.findIndex(item => item.id === id)
  if (from < 0) return false
  const [item] = saved.value.splice(from, 1)
  item.folderId = folderId
  item.updatedAt = Date.now()
  // 目标目录此时的成员（刚移出的不算），找到插入锚点
  const members = saved.value.filter(entry => (entry.folderId ?? null) === folderId)
  let anchor = saved.value.length
  if (members.length) {
    if (index >= members.length) {
      anchor = saved.value.indexOf(members[members.length - 1]) + 1
    } else {
      anchor = saved.value.indexOf(members[Math.min(Math.max(index, 0), members.length - 1)])
    }
  }
  saved.value.splice(anchor < 0 ? saved.value.length : anchor, 0, item)
  const draft = drafts.value.find(entry => entry.savedId === id)
  if (draft) draft.folderId = folderId ?? ''
  return true
}

/** 移动接口到指定目录（放到该目录末尾） */
export function moveSaved(id: string, folderId: string | null): boolean {
  return reorderSaved(id, folderId, Number.MAX_SAFE_INTEGER)
}

/** 同层级内调整目录顺序 */
export function reorderFolders(id: string, targetId: string, position: 'before' | 'after'): boolean {
  const folder = folderById(id)
  const target = folderById(targetId)
  if (!folder || !target || folder.id === target.id) return false
  // 只允许同层级排序；拖到自己子孙下面会破坏层级，直接拒绝
  if (folder.parentId !== target.parentId) return false
  if (descendantFolderIds(id).includes(targetId)) return false
  const from = folders.value.findIndex(entry => entry.id === id)
  folders.value.splice(from, 1)
  const to = folders.value.findIndex(entry => entry.id === targetId)
  folders.value.splice(position === 'before' ? to : to + 1, 0, folder)
  return true
}

/** 保存草稿：已关联接口则覆盖更新，否则追加到列表末尾；没有 URL 的请求不进入列表 */
export function saveDraft(target: RequestDraft): SavedApiRequest | null {
  if (!target.url.trim()) return null
  const config = configOf(target)
  const name = suggestName(target)
  const normalized = { ...config, name }
  const now = Date.now()
  const existing = target.savedId ? findSaved(target.savedId) : undefined

  if (existing) {
    // 覆盖保存不改变归属目录，移动目录走 moveSaved
    Object.assign(existing, normalized, { updatedAt: now })
    target.name = name
    target.baseline = signatureOf(target)
    return existing
  }

  const item: SavedApiRequest = {
    ...normalized,
    id: uid(),
    folderId: target.folderId && folderById(target.folderId) ? target.folderId : null,
    createdAt: now,
    updatedAt: now,
  }
  saved.value.push(item)
  target.name = name
  target.savedId = item.id
  target.baseline = signatureOf(target)
  return item
}

/** 从列表打开接口：已有同名草稿则复用，避免丢失响应与正在编辑的标签 */
export function openSaved(item: SavedApiRequest) {
  const existing = drafts.value.find(draft => draft.savedId === item.id)
  if (existing) {
    activeId.value = existing.id
    return existing
  }
  const draft = createDraft()
  applyConfig(draft, item, item.id)
  draft.folderId = item.folderId ?? ''
  drafts.value.push(draft)
  activeId.value = draft.id
  return draft
}

export function renameSaved(id: string, rawName: string): boolean {
  const name = rawName.trim().slice(0, MAX_NAME)
  if (!name) return false
  const item = findSaved(id)
  if (!item) return false
  if (item.name === name) return true
  item.name = name
  item.updatedAt = Date.now()
  const draft = drafts.value.find(entry => entry.savedId === id)
  if (draft) {
    draft.name = name
    draft.baseline = signatureOf(draft)
  }
  return true
}

export function duplicateSaved(id: string): SavedApiRequest | null {
  const item = findSaved(id)
  if (!item) return null
  const now = Date.now()
  const copy: SavedApiRequest = {
    ...item,
    id: uid(),
    name: `${item.name} 副本`.slice(0, MAX_NAME),
    createdAt: now,
    updatedAt: now,
  }
  const index = saved.value.findIndex(entry => entry.id === id)
  saved.value.splice(index >= 0 ? index + 1 : saved.value.length, 0, copy)
  return copy
}

/* ── 导入导出 ────────────────────────────────────────────────── */

/** 导出用的纯数据快照（目录 + 接口） */
export function storeSnapshot(): { version: number; folders: ApiFolder[]; items: SavedApiRequest[] } {
  return JSON.parse(JSON.stringify({ version: 2, folders: folders.value, items: saved.value }))
}

/** 批量导入请求配置（如多段 cURL）：返回新增与跳过数量 */
export function importSavedRequests(
  configs: RequestConfig[],
  folderId: string | null = null,
): { added: number; skipped: number } {
  const target = folderId && folderById(folderId) ? folderId : null
  const now = Date.now()
  let added = 0
  let skipped = 0
  for (const config of configs) {
    if (saved.value.length >= MAX_ITEMS) {
      skipped += 1
      continue
    }
    const normalized = normalizeRequestConfig(config)
    if (!normalized || !normalized.url) {
      skipped += 1
      continue
    }
    saved.value.push({
      ...normalized,
      id: uid(),
      folderId: target,
      createdAt: now,
      updatedAt: now,
    })
    added += 1
  }
  return { added, skipped }
}

/** 导入导出的 JSON 文件：目录与接口都重新分配 id，避免与现有数据冲突 */
export function importStoreData(raw: unknown): { items: number; folders: number } {
  const incoming = normalizeStoreData(raw)
  const folderIdMap = new Map<string, string>()
  for (const folder of incoming.folders) {
    if (folders.value.length >= MAX_FOLDERS) break
    folderIdMap.set(folder.id, uid())
  }
  let folderCount = 0
  for (const folder of incoming.folders) {
    const nextId = folderIdMap.get(folder.id)
    if (!nextId) continue
    folders.value.push({
      ...folder,
      id: nextId,
      parentId: folder.parentId ? (folderIdMap.get(folder.parentId) ?? null) : null,
    })
    folderCount += 1
  }
  const now = Date.now()
  let itemCount = 0
  for (const item of incoming.items) {
    if (saved.value.length >= MAX_ITEMS) break
    saved.value.push({
      ...item,
      id: uid(),
      folderId: item.folderId ? (folderIdMap.get(item.folderId) ?? null) : null,
      createdAt: now,
      updatedAt: now,
    })
    itemCount += 1
  }
  return { items: itemCount, folders: folderCount }
}

/** 删除接口；已打开的草稿会脱离关联保留内容，避免误删正在编辑的请求 */
export function removeSaved(id: string): boolean {
  const index = saved.value.findIndex(item => item.id === id)
  if (index < 0) return false
  saved.value.splice(index, 1)
  const draft = drafts.value.find(entry => entry.savedId === id)
  if (draft) {
    draft.savedId = ''
    draft.baseline = ''
  }
  return true
}
