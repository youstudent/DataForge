<script setup lang="ts">
import {
  Activity, ChevronDown, ChevronRight, FileDown, FileUp, Fingerprint, FolderClosed, KeyRound, Pencil,
  Plus, Power, Search, Server, Sparkles, Terminal, Trash2, Type, X, Zap,
} from 'lucide-vue-next'
import type { Component } from 'vue'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import ContextMenu from '@/components/ContextMenu.vue'
import type { ContextItem } from '@/components/menu'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { reportStorageFailure } from '@/lib/storage'
import {
  desktopOps, hasDesktopOps, hasDesktopTerminal, type OpsAuthType, type OpsHostKeyInfo,
} from './bridge'
import OpsAudit from './OpsAudit.vue'
import OpsFiles from './OpsFiles.vue'
import OpsOverview from './OpsOverview.vue'
import OpsTerminal from './OpsTerminal.vue'

interface OpsConnection {
  id: string
  name: string
  host: string
  port: number
  user: string
  group?: string
  authType?: OpsAuthType
  keyPath?: string
}

type SessionState = 'connecting' | 'connected' | 'closed' | 'error' | ''

const STORE_KEY = 'dataforge.opsConnections'
const { push } = useToast()

// 「网站部署」「SSL 证书」两个入口暂未实现，先不放出来：空壳标签比缺功能更伤信任。
// 真做的时候在这里加回 { id: 'deploy' } / { id: 'ssl' }，并补对应的内容分支。
const topTabs = [
  { id: 'servers', label: '服务器' },
  { id: 'audit', label: '操作审计' },
] as const
type TopTab = typeof topTabs[number]['id']

const sessionModes: { id: 'overview' | 'terminal' | 'files' | 'ai'; label: string; icon: Component }[] = [
  { id: 'overview', label: '概览', icon: Activity },
  { id: 'terminal', label: '终端', icon: Terminal },
  { id: 'files', label: '文件', icon: FolderClosed },
  { id: 'ai', label: 'AI', icon: Sparkles },
]
type SessionMode = typeof sessionModes[number]['id']

function readConnections(): OpsConnection[] {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .filter(item => typeof item.host === 'string' && item.host)
      .map(item => ({
        id: String(item.id ?? ''),
        name: String(item.name || item.host),
        host: String(item.host),
        port: Number(item.port) || 22,
        user: String(item.user || 'root'),
        group: String(item.group || '').trim(),
        authType: item.authType === 'key' ? 'key' as const : 'password' as const,
        keyPath: String(item.keyPath || ''),
      }))
      .filter(item => item.id)
  } catch {
    return []
  }
}

const tab = ref<TopTab>('servers')
const connections = ref<OpsConnection[]>(readConnections())
/** 已打开的会话（标签）顺序 */
const openIds = ref<string[]>([])
/** 当前激活的会话 */
const activeId = ref('')
/** 每个会话独立记忆视图模式与连接状态 */
const modes = reactive<Record<string, SessionMode>>({})
const statuses = reactive<Record<string, SessionState>>({})
/** 终端组件实例（不参与渲染，用普通对象避免被 Vue 代理包裹） */
const terminalRefs: Record<string, InstanceType<typeof OpsTerminal> | undefined> = {}
const connectionQuery = ref('')
const collapsedGroups = reactive<Record<string, boolean>>({})

const authOptions: { id: OpsAuthType; label: string }[] = [
  { id: 'password', label: '密码' },
  { id: 'key', label: 'SSH 私钥' },
]

const dialogOpen = ref(false)
const editingId = ref('')
const form = reactive({
  name: '',
  host: '',
  port: 22,
  user: 'root',
  password: '',
  group: '',
  authType: 'password' as OpsAuthType,
  keyPath: '',
  passphrase: '',
})
const formError = ref('')
const hostInvalid = ref(false)
const passwordInvalid = ref(false)
const saving = ref(false)
const hostInput = ref<HTMLInputElement>()
/** 刚选择私钥时主进程返回的元信息（名称/类型/是否加密） */
const keyInfo = ref<{ name: string; type: string; encrypted: boolean } | null>(null)
let submitToken = 0

const keyLabel = computed(() => {
  const target = form.keyPath.trim()
  if (!target) return ''
  if (keyInfo.value) {
    const parts = [keyInfo.value.name]
    if (keyInfo.value.type) parts.push(keyInfo.value.type)
    if (keyInfo.value.encrypted) parts.push('已加密')
    return parts.filter(Boolean).join(' · ')
  }
  return target.split(/[\\/]/).pop() || target
})

const isEditing = computed(() => Boolean(editingId.value))

const ctxOpen = ref(false)
const ctxX = ref(0)
const ctxY = ref(0)
const contextTarget = ref<OpsConnection | null>(null)

const renamingId = ref('')
const renameValue = ref('')
const renameInput = ref<HTMLInputElement>()

function setRenameInput(el: unknown) {
  renameInput.value = (el as HTMLInputElement | null) ?? undefined
}

const ctxItems = computed<ContextItem[]>(() => {
  const target = contextTarget.value
  if (!target) return []
  return [
    {
      key: 'rename',
      label: '重命名',
      icon: Type,
      action: () => startRename(target),
    },
    {
      key: 'edit',
      label: '编辑连接',
      icon: Pencil,
      action: () => openEditDialog(target),
    },
    {
      key: 'host-key',
      label: '主机指纹…',
      icon: Fingerprint,
      action: () => void openHostKeyDialog(target),
    },
    { key: 'divider-remove', label: '', divider: true },
    {
      key: 'remove',
      label: '删除连接',
      icon: Trash2,
      tone: 'danger',
      action: () => void removeConnection(target.id),
    },
  ]
})

function openConnContext(event: MouseEvent, conn: OpsConnection) {
  event.preventDefault()
  event.stopPropagation()
  ctxOpen.value = false
  renamingId.value = ''
  contextTarget.value = conn
  ctxX.value = event.clientX
  ctxY.value = event.clientY
  ctxOpen.value = true
}

async function startRename(conn: OpsConnection) {
  renamingId.value = conn.id
  renameValue.value = conn.name
  await nextTick()
  renameInput.value?.focus()
  renameInput.value?.select()
}

function commitRename() {
  const id = renamingId.value
  if (!id) return
  const target = connections.value.find(item => item.id === id)
  const name = renameValue.value.trim()
  renamingId.value = ''
  if (!target || !name || name === target.name) return
  connections.value = connections.value.map(item =>
    item.id === id ? { ...item, name } : item,
  )
  persist()
  push(`已重命名为 ${name}`, 'success')
}

function cancelRename() {
  renamingId.value = ''
}

const activeConnection = computed(() =>
  connections.value.find(item => item.id === activeId.value) ?? null,
)

/** 已打开的会话对应的连接对象（保持标签顺序） */
const openSessions = computed(() =>
  openIds.value
    .map(id => connections.value.find(item => item.id === id))
    .filter((item): item is OpsConnection => Boolean(item)),
)

const activeMode = computed<SessionMode>(() => modes[activeId.value] || 'terminal')
const activeStatus = computed<SessionState>(() => statuses[activeId.value] || '')

function modeOf(id: string): SessionMode {
  return modes[id] || 'terminal'
}

function statusClass(id: string) {
  return 'is-' + (statuses[id] || 'idle')
}

/** 侧栏筛选结果 */
const filteredConnections = computed(() => {
  const keyword = connectionQuery.value.trim().toLowerCase()
  if (!keyword) return connections.value
  return connections.value.filter(item =>
    item.name.toLowerCase().includes(keyword)
    || item.host.toLowerCase().includes(keyword)
    || item.user.toLowerCase().includes(keyword)
    || (item.group || '').toLowerCase().includes(keyword),
  )
})

/** 按分组聚合，未分组的排在最后 */
const groupedConnections = computed(() => {
  const buckets = new Map<string, OpsConnection[]>()
  for (const item of filteredConnections.value) {
    const key = item.group || ''
    const list = buckets.get(key)
    if (list) list.push(item)
    else buckets.set(key, [item])
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => {
      if (a === b) return 0
      if (!a) return 1
      if (!b) return -1
      return a.localeCompare(b, 'zh-CN')
    })
    .map(([group, items]) => ({ group, items }))
})

function toggleGroup(group: string) {
  collapsedGroups[group] = !collapsedGroups[group]
}

const tabsEl = ref<HTMLElement>()

/** 标签可能在横向滚动区之外，激活后滚动到可见位置 */
async function scrollTabIntoView(id: string) {
  await nextTick()
  const target = tabsEl.value?.querySelector<HTMLElement>(`[data-session-id="${id}"]`)
  target?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function selectConnection(id: string) {
  if (!openIds.value.includes(id)) {
    openIds.value = [...openIds.value, id]
    if (!modes[id]) modes[id] = 'terminal'
  }
  activeId.value = id
  void scrollTabIntoView(id)
}

function setSessionMode(id: string, mode: SessionMode) {
  modes[id] = mode
}

function setTerminalRef(id: string, instance: unknown) {
  terminalRefs[id] = (instance as InstanceType<typeof OpsTerminal> | null) ?? undefined
}

function setStatus(id: string, next: SessionState) {
  const prev = statuses[id] || ''
  statuses[id] = next
  if (next === 'connected' && prev === 'connecting') {
    push('SSH 连接成功', 'success')
    return
  }
  if (next === 'closed' && (prev === 'connected' || prev === 'connecting')) {
    push('SSH 连接已关闭', 'success')
  }
}

/** 重新建立该会话的 SSH 连接 */
function connectSession(id = activeId.value) {
  terminalRefs[id]?.reconnect()
}

/** 仅断开 SSH 连接，标签保留，可再次连接 */
function disconnectSession(id = activeId.value) {
  terminalRefs[id]?.close()
}

/** 关闭标签：断开连接并移除该会话 */
async function closeSession(id: string) {
  const index = openIds.value.indexOf(id)
  if (index < 0) return
  const wasConnected = statuses[id] === 'connected' || statuses[id] === 'connecting'
  const rest = openIds.value.filter(item => item !== id)
  openIds.value = rest
  if (activeId.value === id) {
    activeId.value = rest[index] ?? rest[index - 1] ?? ''
    if (activeId.value) void scrollTabIntoView(activeId.value)
  }
  delete modes[id]
  delete statuses[id]
  delete terminalRefs[id]
  await desktopOps?.ops?.disconnect?.(id)
  if (wasConnected) push('已关闭会话', 'success')
}

/* ── 主机指纹管理 ─────────────────────────────────────────────── */

const hostKeyOpen = ref(false)
const hostKeyTarget = ref<OpsConnection | null>(null)
const hostKeyInfo = ref<OpsHostKeyInfo | null>(null)
const hostKeyBusy = ref('')
const hostKeyError = ref('')

const hostKeyStatus = computed(() => {
  const info = hostKeyInfo.value
  if (!info || !info.ok) return { text: '未检测', tone: 'idle' }
  if (info.status === 'match') return { text: '已信任', tone: 'ok' }
  if (info.status === 'mismatch') return { text: '指纹不一致', tone: 'danger' }
  return { text: '未记录', tone: 'warn' }
})

async function openHostKeyDialog(conn: OpsConnection) {
  hostKeyTarget.value = conn
  hostKeyInfo.value = null
  hostKeyError.value = ''
  hostKeyBusy.value = ''
  hostKeyOpen.value = true
  await refreshHostKey()
}

async function refreshHostKey() {
  const target = hostKeyTarget.value
  if (!target) return
  if (!desktopOps?.ops?.hostKeyInspect) {
    hostKeyError.value = '当前环境不支持查看主机指纹，请在桌面客户端使用'
    return
  }
  hostKeyBusy.value = 'inspect'
  hostKeyError.value = ''
  const result = await desktopOps.ops.hostKeyInspect({ host: target.host, port: target.port })
  hostKeyBusy.value = ''
  if (!result) {
    hostKeyError.value = '无法获取主机指纹'
    return
  }
  hostKeyInfo.value = result
  if (!result.ok) hostKeyError.value = result.error || '无法获取主机指纹'
}

async function trustHostKey() {
  const target = hostKeyTarget.value
  if (!target) return
  hostKeyBusy.value = 'trust'
  const result = await desktopOps?.ops?.hostKeyTrust?.({ host: target.host, port: target.port })
  hostKeyBusy.value = ''
  if (!result || result.canceled) return
  if (!result.ok) {
    push(result.error || '写入主机指纹失败', 'error')
    return
  }
  push('已更新主机指纹记录', 'success')
  await refreshHostKey()
}

async function forgetHostKey() {
  const target = hostKeyTarget.value
  if (!target) return
  const ok = await confirmDialog({
    title: '删除主机指纹记录',
    description: `确定删除 ${target.host}:${target.port} 的本地指纹记录吗？`,
    detail: '删除后下次连接会重新要求确认主机身份。',
    confirmLabel: '删除记录',
    tone: 'danger',
  })
  if (!ok) return
  hostKeyBusy.value = 'forget'
  const result = await desktopOps?.ops?.hostKeyForget?.({ host: target.host, port: target.port })
  hostKeyBusy.value = ''
  if (!result || !result.ok) {
    push(result?.error || '删除指纹记录失败', 'error')
    return
  }
  push(result.removed ? `已删除 ${result.removed} 条记录` : '本地没有该主机的记录', 'success')
  await refreshHostKey()
}

function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(connections.value))
  } catch {
    // SSH 连接配置没落盘时提示一次，避免重启后以为配置丢失
    reportStorageFailure()
  }
}

watch(dialogOpen, async open => {
  if (!open) {
    submitToken += 1
    saving.value = false
    return
  }
  await nextTick()
  hostInput.value?.focus()
})

function openDialog() {
  editingId.value = ''
  form.name = ''
  form.host = ''
  form.port = 22
  form.user = 'root'
  form.password = ''
  form.group = ''
  form.authType = 'password'
  form.keyPath = ''
  form.passphrase = ''
  keyInfo.value = null
  formError.value = ''
  hostInvalid.value = false
  passwordInvalid.value = false
  dialogOpen.value = true
}

function openEditDialog(conn: OpsConnection) {
  editingId.value = conn.id
  form.name = conn.name === conn.host ? '' : conn.name
  form.host = conn.host
  form.port = conn.port
  form.user = conn.user
  form.password = ''
  form.group = conn.group || ''
  form.authType = conn.authType === 'key' ? 'key' : 'password'
  form.keyPath = conn.keyPath || ''
  form.passphrase = ''
  keyInfo.value = null
  formError.value = ''
  hostInvalid.value = false
  passwordInvalid.value = false
  dialogOpen.value = true
}

/** 通过主进程原生对话框选择私钥（私钥内容不进入渲染层） */
async function chooseKey() {
  if (!desktopOps?.ops?.pickKey) {
    push('当前环境不支持选择私钥，请在桌面客户端使用', 'warning')
    return
  }
  const result = await desktopOps.ops.pickKey()
  if (!result || result.canceled) return
  if (!result.ok) {
    formError.value = result.error || '私钥不可用'
    return
  }
  form.keyPath = result.path || ''
  keyInfo.value = {
    name: result.name || '',
    type: result.type || '',
    encrypted: Boolean(result.encrypted),
  }
  formError.value = ''
}

async function submit() {
  if (saving.value) return
  const editing = editingId.value
    ? connections.value.find(item => item.id === editingId.value) ?? null
    : null
  const host = form.host.trim()
  const user = form.user.trim() || 'root'
  const port = Number(form.port) || 22
  const authType = form.authType
  const password = form.password
  const passphrase = form.passphrase
  const keyPath = form.keyPath.trim()
  const useKey = authType === 'key'

  hostInvalid.value = !host
  passwordInvalid.value = !useKey && !password && !editing
  if (!host) {
    formError.value = '请填写主机地址'
    return
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    formError.value = '端口需为 1-65535 之间的整数'
    return
  }
  if (useKey && !keyPath) {
    formError.value = '请选择 SSH 私钥文件'
    return
  }
  if (!useKey && !password && !editing) {
    formError.value = '请填写登录密码'
    return
  }

  formError.value = ''
  const token = ++submitToken
  let verified = false
  // 密码认证仅在新填密码时验证；私钥认证每次都验证（口令可能留空沿用旧值）
  const canVerify = useKey ? Boolean(keyPath) : Boolean(password)
  if (hasDesktopOps && canVerify) {
    saving.value = true
    const verdict = await desktopOps?.ops?.test?.({
      id: editing?.id,
      host,
      port,
      user,
      authType,
      password: useKey ? undefined : password,
      keyPath: useKey ? keyPath : undefined,
      passphrase: useKey ? passphrase : undefined,
    })
    if (token !== submitToken) return
    saving.value = false
    if (!verdict || !verdict.ok) {
      formError.value = verdict?.error || '连接验证失败，请检查配置'
      return
    }
    verified = true
  }

  const authFields = {
    authType,
    keyPath: useKey ? keyPath : '',
  }

  if (editing) {
    const updated: OpsConnection = {
      ...editing,
      name: form.name.trim() || host,
      host,
      port,
      user,
      group: form.group.trim(),
      ...authFields,
    }
    connections.value = connections.value.map(item => item.id === editing.id ? updated : item)
    persist()
    dialogOpen.value = false

    if (hasDesktopOps && (password || passphrase)) {
      // 密钥口令复用凭据库的 sshPassword 槽位，与登录密码一起加密保存；
      // 同时登记目标主机，之后只有连同一台机器才会复用这份密码
      const stored = await desktopOps?.credentials?.set?.(
        editing.id,
        password,
        passphrase,
        { ssh: { host, port, user } },
      )
      if (stored && stored.ok === false) {
        push(`已更新 ${updated.name}，但凭据未能加密保存：${stored.error || '系统加密服务不可用'}`, 'warning')
        return
      }
    }
    const changed = useKey || Boolean(password)
    push(
      changed
        ? (verified ? `连接验证通过，已更新 ${updated.name}` : `当前环境无法验证连接，已更新 ${updated.name}`)
        : `已更新 ${updated.name}（登录凭据未变更）`,
      changed && verified ? 'success' : 'warning',
    )
    return
  }

  const connection: OpsConnection = {
    id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `ops-${Date.now()}`,
    name: form.name.trim() || host,
    host,
    port,
    user,
    group: form.group.trim(),
    ...authFields,
  }
  connections.value = [...connections.value, connection]
  selectConnection(connection.id)
  persist()
  dialogOpen.value = false

  if (hasDesktopOps) {
    const stored = await desktopOps?.credentials?.set?.(
      connection.id,
      password,
      passphrase,
      { ssh: { host, port, user } },
    )
    if (stored && stored.ok === false) {
      push(`已保存 ${connection.name}，但凭据未能加密保存：${stored.error || '系统加密服务不可用'}`, 'warning')
      return
    }
  }
  push(
    verified
      ? `SSH 连接验证通过，已保存 ${connection.name}`
      : `当前环境无法验证连接，已保存 ${connection.name}`,
    verified ? 'success' : 'warning',
  )
}

async function removeConnection(id: string) {
  const target = connections.value.find(item => item.id === id)
  if (!target) return
  const ok = await confirmDialog({
    title: '删除连接',
    description: `确定要删除「${target.name}」吗？保存的登录密码会一并清除。`,
    detail: `${target.user}@${target.host}:${target.port}`,
    confirmLabel: '删除连接',
    tone: 'danger',
  })
  if (!ok) return
  // 先移除标签（触发终端卸载），再断开该连接上的 SSH 会话，最后移除配置与凭据
  const index = openIds.value.indexOf(id)
  if (index >= 0) {
    const rest = openIds.value.filter(item => item !== id)
    openIds.value = rest
    if (activeId.value === id) activeId.value = rest[index] ?? rest[index - 1] ?? ''
    delete modes[id]
    delete statuses[id]
    delete terminalRefs[id]
  }
  await desktopOps?.ops?.disconnect?.(id)
  connections.value = connections.value.filter(item => item.id !== id)
  persist()
  void desktopOps?.credentials?.clear?.(id)
  push(`已关闭连接并删除 ${target.name}`, 'success')
}

/* ── 连接导入 / 导出 ───────────────────────────────────────────── */

async function exportConnections() {
  if (!connections.value.length) {
    push('还没有可导出的连接', 'warning')
    return
  }
  if (!desktopOps?.ops?.exportConnections) {
    push('当前环境不支持导出，请在桌面客户端使用', 'warning')
    return
  }
  const result = await desktopOps.ops.exportConnections({
    connections: connections.value.map(item => ({
      name: item.name,
      host: item.host,
      port: item.port,
      user: item.user,
      group: item.group || '',
      authType: item.authType || 'password',
      keyPath: item.keyPath || '',
    })),
  })
  if (!result || result.canceled) return
  if (!result.ok) {
    push(result.error || '导出失败', 'error')
    return
  }
  push(`已导出 ${result.count ?? connections.value.length} 个连接（不含登录密码）`, 'success')
}

async function importConnections() {
  if (!desktopOps?.ops?.importConnections) {
    push('当前环境不支持导入，请在桌面客户端使用', 'warning')
    return
  }
  const result = await desktopOps.ops.importConnections()
  if (!result || result.canceled) return
  if (!result.ok) {
    push(result.error || '导入失败', 'error')
    return
  }
  const incoming = result.connections ?? []
  const seen = new Set(connections.value.map(item => `${item.user}@${item.host}:${item.port}`))
  const added: OpsConnection[] = []
  let duplicated = 0
  for (const item of incoming) {
    const key = `${item.user}@${item.host}:${item.port}`
    if (seen.has(key)) {
      duplicated += 1
      continue
    }
    seen.add(key)
    added.push({
      id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `ops-${Date.now()}-${added.length}`,
      name: item.name || item.host,
      host: item.host,
      port: item.port,
      user: item.user,
      group: item.group || '',
      authType: item.authType === 'key' ? 'key' : 'password',
      keyPath: item.keyPath || '',
    })
  }
  if (!added.length) {
    push(duplicated ? `导入的 ${duplicated} 个连接都已存在` : '没有可导入的连接', 'warning')
    return
  }
  connections.value = [...connections.value, ...added]
  persist()
  const skipped = result.skipped ? `，跳过 ${result.skipped} 条无效数据` : ''
  const dup = duplicated ? `，${duplicated} 个已存在` : ''
  push(`已导入 ${added.length} 个连接${dup}${skipped}；请补填登录密码后再连接`, 'success')
}
</script>

<template>
  <div class="ops-page">
    <div class="ops-tabs" role="tablist" aria-label="运维功能">
      <button
        v-for="item in topTabs"
        :key="item.id"
        class="ops-tab"
        :class="{ 'is-active': tab === item.id }"
        type="button"
        role="tab"
        :aria-selected="tab === item.id"
        @click="tab = item.id"
      >
        {{ item.label }}
      </button>
    </div>

    <div v-if="tab === 'servers'" class="ops-body">
      <aside class="ops-sidebar" aria-label="连接列表">
        <div class="ops-sidebar-header">
          <span class="ops-sidebar-title">连接列表</span>
          <div class="ops-sidebar-actions">
            <button
              class="mini-btn"
              type="button"
              title="从 JSON 文件导入连接"
              aria-label="导入连接"
              @click="importConnections"
            >
              <FileDown :size="12" :stroke-width="1.8" />
            </button>
            <button
              class="mini-btn"
              type="button"
              title="导出连接为 JSON（不含登录密码）"
              aria-label="导出连接"
              :disabled="!connections.length"
              @click="exportConnections"
            >
              <FileUp :size="12" :stroke-width="1.8" />
            </button>
            <button class="mini-btn" type="button" title="添加远程连接" aria-label="添加远程连接" @click="openDialog">
              <Plus :size="12" :stroke-width="1.8" />
            </button>
          </div>
        </div>

        <div v-if="connections.length" class="ops-conn-search">
          <Search :size="11" :stroke-width="1.8" />
          <input
            v-model="connectionQuery"
            type="text"
            placeholder="搜索名称、主机或分组"
            aria-label="搜索连接"
          />
          <button
            v-if="connectionQuery"
            class="ops-conn-search-clear"
            type="button"
            aria-label="清空搜索"
            @click="connectionQuery = ''"
          >
            <X :size="10" :stroke-width="2" />
          </button>
        </div>

        <div class="ops-conn-list">
          <template v-if="filteredConnections.length">
            <template v-for="section in groupedConnections" :key="section.group || '__default__'">
              <button
                v-if="section.group"
                class="ops-group-head"
                type="button"
                :aria-expanded="!collapsedGroups[section.group]"
                @click="toggleGroup(section.group)"
              >
                <component
                  :is="collapsedGroups[section.group] ? ChevronRight : ChevronDown"
                  :size="11"
                  :stroke-width="1.9"
                />
                <span class="ops-group-name">{{ section.group }}</span>
                <span class="ops-group-count">{{ section.items.length }}</span>
              </button>
              <template v-if="!section.group || !collapsedGroups[section.group]">
                <div
                  v-for="conn in section.items"
                  :key="conn.id"
                  class="ops-conn-item"
                  :class="{ 'is-active': conn.id === activeId }"
                  :title="conn.name + ' · 右键可编辑连接'"
                  role="button"
                  tabindex="0"
                  @click="selectConnection(conn.id)"
                  @keydown.enter="selectConnection(conn.id)"
                  @contextmenu="openConnContext($event, conn)"
                >
                  <span class="ops-conn-icon"><Server :size="14" :stroke-width="1.6" /></span>
                  <span class="ops-conn-meta">
                    <input
                      v-if="conn.id === renamingId"
                      :ref="el => setRenameInput(el)"
                      v-model="renameValue"
                      class="ops-conn-rename"
                      type="text"
                      aria-label="重命名连接"
                      @click.stop
                      @dblclick.stop
                      @keydown.enter.prevent="commitRename"
                      @keydown.esc.prevent="cancelRename"
                      @blur="commitRename"
                    />
                    <span
                      v-else
                      class="ops-conn-name"
                      :title="conn.name + ' · 双击重命名'"
                      @dblclick.stop="startRename(conn)"
                    >{{ conn.name }}</span>
                    <span class="ops-conn-host">
                      {{ conn.user }}@{{ conn.host }}:{{ conn.port }}
                      <KeyRound
                        v-if="conn.authType === 'key'"
                        class="ops-conn-key"
                        :size="9"
                        :stroke-width="1.9"
                        aria-label="使用私钥认证"
                      />
                    </span>
                  </span>
                  <button
                    class="ops-conn-remove"
                    type="button"
                    :aria-label="'删除连接 ' + conn.name"
                    :title="'删除连接 ' + conn.name"
                    @click.stop="removeConnection(conn.id)"
                  >
                    <X :size="11" :stroke-width="1.8" />
                  </button>
                </div>
              </template>
            </template>
          </template>
          <p v-else-if="connections.length" class="ops-conn-empty">没有匹配的连接</p>
          <button v-else class="ops-add-card" type="button" @click="openDialog">
            点击 + 添加远程连接
          </button>
        </div>
      </aside>

      <main class="ops-main">
        <div class="ops-session-bar">
          <div ref="tabsEl" class="ops-session-tabs" role="tablist" aria-label="已打开的会话">
            <div
              v-for="session in openSessions"
              :key="session.id"
              class="ops-session-tab"
              :data-session-id="session.id"
              :class="{ 'is-active': session.id === activeId }"
              role="tab"
              tabindex="0"
              :aria-selected="session.id === activeId"
              :title="session.user + '@' + session.host + ':' + session.port + ' · 中键可关闭'"
              @click="selectConnection(session.id)"
              @keydown.enter="selectConnection(session.id)"
              @auxclick.middle.prevent="closeSession(session.id)"
            >
              <span class="ops-session-dot" :class="statusClass(session.id)" />
              <span class="ops-session-name">{{ session.name }}</span>
              <button
                class="ops-session-close"
                type="button"
                :aria-label="'关闭会话 ' + session.name"
                :title="'关闭会话 ' + session.name"
                @click.stop="closeSession(session.id)"
              >
                <X :size="10" :stroke-width="2" />
              </button>
            </div>
            <span v-if="!openSessions.length" class="ops-session-placeholder">连接后在此显示会话标签</span>
          </div>

          <div v-if="activeConnection" class="ops-session-tools">
            <template v-if="hasDesktopTerminal">
              <button
                v-if="activeStatus === 'connected' || activeStatus === 'connecting'"
                class="ops-session-btn"
                type="button"
                title="断开 SSH 连接（标签保留）"
                @click="disconnectSession()"
              >
                <Power :size="12" :stroke-width="1.8" />
                <span>断开</span>
              </button>
              <button
                v-else
                class="ops-session-btn is-accent"
                type="button"
                title="建立 SSH 连接"
                @click="connectSession()"
              >
                <Zap :size="12" :stroke-width="1.8" />
                <span>连接</span>
              </button>
            </template>

            <div class="ops-segment" role="tablist" aria-label="会话视图">
              <button
                v-for="mode in sessionModes"
                :key="mode.id"
                class="ops-segment-btn"
                :class="{ 'is-active': activeMode === mode.id }"
                type="button"
                role="tab"
                :aria-selected="activeMode === mode.id"
                @click="setSessionMode(activeId, mode.id)"
              >
                <component :is="mode.icon" :size="12" :stroke-width="1.7" />
                <span>{{ mode.label }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="ops-content" :class="{ 'has-terminal': activeConnection && activeMode !== 'ai' }">
          <div v-if="!activeConnection" class="ops-void">
            点击左侧连接，开始远程操作
          </div>
          <template v-else>
            <div
              v-for="session in openSessions"
              v-show="session.id === activeId"
              :key="'view-' + session.id"
              class="ops-session-view"
            >
              <OpsOverview
                v-if="hasDesktopTerminal"
                v-show="modeOf(session.id) === 'overview'"
                :connection-id="session.id"
                :active="session.id === activeId && modeOf(session.id) === 'overview'"
                :status="statuses[session.id] || ''"
                @reconnect="connectSession(session.id)"
              />
              <OpsTerminal
                v-if="hasDesktopTerminal"
                v-show="modeOf(session.id) === 'terminal'"
                :ref="el => setTerminalRef(session.id, el)"
                :key="'term-' + session.id"
                :connection-id="session.id"
                :connection-name="session.name"
                :host="session.host"
                :port="session.port"
                :user="session.user"
                :auth-type="session.authType || 'password'"
                :key-path="session.keyPath || ''"
                @status-change="setStatus(session.id, $event)"
              />
              <OpsFiles
                v-if="hasDesktopTerminal"
                v-show="modeOf(session.id) === 'files'"
                :key="'files-' + session.id"
                :connection-id="session.id"
                :active="session.id === activeId && modeOf(session.id) === 'files'"
                :status="statuses[session.id] || ''"
                @reconnect="connectSession(session.id)"
              />
              <div v-if="!hasDesktopTerminal || modeOf(session.id) === 'ai'" class="ops-void is-console">
                <template v-if="modeOf(session.id) === 'terminal'">
                  <code class="ops-void-cmd">$ ssh {{ session.user }}@{{ session.host }} -p {{ session.port }}</code>
                  <p class="ops-void-hint">当前环境不支持 SSH 终端，请在桌面客户端使用</p>
                </template>
                <template v-else-if="modeOf(session.id) === 'files'">
                  <p class="ops-void-title">文件管理</p>
                  <p class="ops-void-hint">当前环境不支持远程文件管理，请在桌面客户端使用</p>
                </template>
                <template v-else-if="modeOf(session.id) === 'overview'">
                  <p class="ops-void-title">服务器概览</p>
                  <p class="ops-void-hint">当前环境不支持采集服务器信息，请在桌面客户端使用</p>
                </template>
                <template v-else>
                  <p class="ops-void-title">AI 运维助手即将上线</p>
                  <p class="ops-void-hint">将基于当前登录会话协助排查与执行命令</p>
                </template>
              </div>
            </div>
          </template>
        </div>
      </main>
    </div>

    <div v-else-if="tab === 'audit'" class="ops-body">
      <OpsAudit :connections="connections" />
    </div>

    <Teleport to="body">
      <Transition name="fade">
        <div v-if="dialogOpen" class="dlg-scrim" @mousedown.self="dialogOpen = false">
          <div class="info-dlg is-narrow" role="dialog" aria-modal="true" :aria-label="isEditing ? '编辑远程连接' : '添加远程连接'">
            <header class="dlg-header">
              <div class="dlg-heading">
                <span class="dlg-title">{{ isEditing ? '编辑远程连接' : '添加远程连接' }}</span>
                <span class="dlg-subtitle">{{ isEditing ? '修改连接信息，用于终端、文件与部署操作' : '保存服务器连接信息，用于终端、文件与部署操作' }}</span>
              </div>
            </header>

            <div class="dlg-divider" />

            <div class="dlg-body">
              <label class="dlg-field">
                <span class="dlg-label">连接名称</span>
                <span class="dlg-input">
                  <input v-model="form.name" type="text" placeholder="例如：生产服务器（留空则使用主机地址）" aria-label="连接名称" />
                </span>
              </label>

              <label class="dlg-field">
                <span class="dlg-label">分组</span>
                <span class="dlg-input">
                  <input
                    v-model="form.group"
                    type="text"
                    list="ops-group-options"
                    placeholder="例如：生产环境（可留空）"
                    aria-label="分组"
                  />
                  <datalist id="ops-group-options">
                    <option
                      v-for="name in [...new Set(connections.map(item => item.group).filter(Boolean))]"
                      :key="name"
                      :value="name"
                    />
                  </datalist>
                </span>
              </label>

              <label class="dlg-field">
                <span class="dlg-label dlg-label-row">主机地址<span class="dlg-required">*</span></span>
                <span class="dlg-input is-mono" :class="{ 'is-invalid': hostInvalid }">
                  <input
                    ref="hostInput"
                    v-model="form.host"
                    type="text"
                    placeholder="例如：192.168.1.10 或 example.com"
                    aria-label="主机地址"
                    @keydown.enter="submit"
                    @input="hostInvalid = false; formError = ''"
                  />
                </span>
              </label>

              <label class="dlg-field">
                <span class="dlg-label">端口</span>
                <span class="dlg-input is-mono">
                  <input v-model.number="form.port" type="number" min="1" max="65535" aria-label="端口" @keydown.enter="submit" />
                </span>
              </label>

              <label class="dlg-field">
                <span class="dlg-label">登录用户</span>
                <span class="dlg-input is-mono">
                  <input v-model="form.user" type="text" placeholder="root" aria-label="登录用户" @keydown.enter="submit" />
                </span>
              </label>

              <div class="dlg-field">
                <span class="dlg-label">认证方式</span>
                <div class="ops-auth-switch" role="tablist" aria-label="认证方式">
                  <button
                    v-for="option in authOptions"
                    :key="option.id"
                    class="ops-auth-option"
                    :class="{ 'is-active': form.authType === option.id }"
                    type="button"
                    role="tab"
                    :aria-selected="form.authType === option.id"
                    @click="form.authType = option.id; formError = ''; passwordInvalid = false"
                  >
                    {{ option.label }}
                  </button>
                </div>
              </div>

              <label v-if="form.authType === 'password'" class="dlg-field">
                <span class="dlg-label dlg-label-row">登录密码<span v-if="!isEditing" class="dlg-required">*</span></span>
                <span class="dlg-input is-mono" :class="{ 'is-invalid': passwordInvalid }">
                  <input
                    v-model="form.password"
                    type="password"
                    :placeholder="isEditing ? '留空则不修改密码' : 'SSH 登录密码'"
                    aria-label="登录密码"
                    autocomplete="new-password"
                    @keydown.enter="submit"
                    @input="passwordInvalid = false; formError = ''"
                  />
                </span>
              </label>

              <template v-else>
                <div class="dlg-field">
                  <span class="dlg-label dlg-label-row">私钥文件<span class="dlg-required">*</span></span>
                  <div class="ops-key-row">
                    <span class="dlg-input is-mono ops-key-path">
                      <input
                        :value="keyLabel || form.keyPath"
                        type="text"
                        readonly
                        :placeholder="form.keyPath ? '' : '尚未选择私钥文件'"
                        aria-label="私钥文件"
                      />
                    </span>
                    <button class="dlg-btn" type="button" :disabled="saving" @click="chooseKey">选择…</button>
                  </div>
                </div>

                <label class="dlg-field">
                  <span class="dlg-label">密钥口令</span>
                  <span class="dlg-input is-mono">
                    <input
                      v-model="form.passphrase"
                      type="password"
                      :placeholder="isEditing ? '留空则沿用已保存口令' : '私钥未加密时留空'"
                      aria-label="密钥口令"
                      autocomplete="new-password"
                      @keydown.enter="submit"
                      @input="formError = ''"
                    />
                  </span>
                </label>
              </template>

              <p v-if="formError" class="set-hint is-danger">{{ formError }}</p>
              <p class="set-hint">连接信息仅保存在本地，不会上传到任何服务器</p>
            </div>

            <div class="dlg-divider" />

            <footer class="dlg-footer">
              <span class="dlg-footer-hint">{{ isEditing
                ? (form.authType === 'key'
                  ? '保存前将使用私钥验证连接'
                  : (form.password && hasDesktopOps ? '保存前将验证新的 SSH 连接' : '密码留空则保持原密码不变'))
                : (hasDesktopOps ? '保存前将验证 SSH 连接' : '当前环境无法验证 SSH 连接') }}</span>
              <div class="dlg-footer-actions">
                <button class="dlg-btn" type="button" :disabled="saving" @click="dialogOpen = false">取消</button>
                <button class="dlg-btn is-primary" type="button" :disabled="saving" @click="submit">
                  {{ saving ? '验证中…' : (isEditing ? '保存修改' : '保存') }}
                </button>
              </div>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="fade">
        <div v-if="hostKeyOpen" class="dlg-scrim" @mousedown.self="hostKeyOpen = false">
          <div class="info-dlg is-narrow" role="dialog" aria-modal="true" aria-label="主机指纹">
            <header class="dlg-header">
              <div class="dlg-heading">
                <span class="dlg-title">主机指纹</span>
                <span class="dlg-subtitle">校验对端身份，防止中间人攻击</span>
              </div>
              <span class="hk-badge" :class="'is-' + hostKeyStatus.tone">{{ hostKeyStatus.text }}</span>
            </header>

            <div class="dlg-divider" />

            <div class="dlg-body">
              <div class="hk-row">
                <span class="dlg-label">目标主机</span>
                <span class="hk-value is-mono">{{ hostKeyTarget?.user }}@{{ hostKeyTarget?.host }}:{{ hostKeyTarget?.port }}</span>
              </div>
              <div class="hk-row">
                <span class="dlg-label">服务器指纹</span>
                <span class="hk-value is-mono">{{ hostKeyInfo?.fingerprint || (hostKeyBusy === 'inspect' ? '探测中…' : '—') }}</span>
              </div>
              <div class="hk-row">
                <span class="dlg-label">密钥类型</span>
                <span class="hk-value is-mono">{{ hostKeyInfo?.type || '—' }}</span>
              </div>
              <div class="hk-row is-column">
                <span class="dlg-label">本地记录</span>
                <div v-if="hostKeyInfo?.recorded?.length" class="hk-records">
                  <span v-for="(record, index) in hostKeyInfo.recorded" :key="index" class="hk-record is-mono">
                    {{ record.type || '未知类型' }} · {{ record.fingerprint || '无法计算指纹' }}
                    <em v-if="record.revoked" class="hk-revoked">已吊销</em>
                  </span>
                </div>
                <span v-else class="hk-value">没有该主机的记录</span>
              </div>

              <p v-if="hostKeyError" class="set-hint is-danger">{{ hostKeyError }}</p>
              <p v-if="hostKeyInfo?.status === 'mismatch'" class="set-hint is-danger">
                服务器公钥与本地记录不一致。请先与服务器管理员核对指纹，确认确实换过密钥再覆盖。
              </p>
              <p class="set-hint">记录写入 ~/.ssh/known_hosts；覆盖操作会在系统弹窗中再次确认。</p>
            </div>

            <div class="dlg-divider" />

            <footer class="dlg-footer">
              <span class="dlg-footer-hint">{{ hostKeyBusy ? '处理中…' : '' }}</span>
              <div class="dlg-footer-actions">
                <button class="dlg-btn" type="button" :disabled="Boolean(hostKeyBusy)" @click="forgetHostKey">
                  删除本地记录
                </button>
                <button class="dlg-btn" type="button" :disabled="Boolean(hostKeyBusy)" @click="refreshHostKey">
                  重新校验
                </button>
                <button class="dlg-btn is-primary" type="button" :disabled="Boolean(hostKeyBusy)" @click="trustHostKey">
                  信任当前公钥
                </button>
              </div>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>

    <ContextMenu :open="ctxOpen" :x="ctxX" :y="ctxY" :items="ctxItems" @close="ctxOpen = false" />
  </div>
</template>