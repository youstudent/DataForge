<script setup lang="ts">
import {
  ArrowUp, Check, Copy, Download, FileText, Folder, FolderOpen, FolderPlus, Loader2, RefreshCw, Trash2, Upload, X,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ContextMenu from '@/components/ContextMenu.vue'
import type { ContextItem } from '@/components/menu'
import { useToast } from '@/composables/useToast'
import { desktopOps, type OpsFileEntry, type OpsTransferProgress } from './bridge'

const props = defineProps<{ connectionId: string; active: boolean; status?: string }>()
const emit = defineEmits<{ reconnect: [] }>()
const { push } = useToast()

const path = ref('')
const entries = ref<OpsFileEntry[]>([])
const loading = ref(false)
const error = ref('')
const selectedName = ref('')
const mkdirOpen = ref(false)
const mkdirName = ref('')
const mkdirInput = ref<HTMLInputElement>()
const busy = ref('')
const transfer = ref<OpsTransferProgress | null>(null)
const isTransferring = computed(() => busy.value === 'download' || busy.value === 'upload')
/** 会话未连通时，错误提示里给出重连入口 */
const canReconnect = computed(() => props.status !== 'connected')
let unsubscribeTransfer: (() => void) | null = null

let loaded = false
let requestToken = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

const breadcrumbs = computed(() => {
  const current = path.value || '/'
  if (current === '/') return [{ label: '/', path: '/' }]
  const parts = current.split('/').filter(Boolean)
  const list = [{ label: '/', path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc += '/' + part
    list.push({ label: part, path: acc })
  }
  return list
})

function parentOf(current: string) {
  if (!current || current === '/') return '/'
  const trimmed = current.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  return index <= 0 ? '/' : trimmed.slice(0, index)
}

function joinPath(dir: string, name: string) {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

function formatSize(size: number) {
  if (!size) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

function formatTime(mtime: number) {
  if (!mtime) return '—'
  const date = new Date(mtime * 1000)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function load(target: string) {
  const token = ++requestToken
  loading.value = true
  error.value = ''
  selectedName.value = ''
  const result = await desktopOps?.ops?.sftpList?.(props.connectionId, target)
  if (token !== requestToken) return
  loading.value = false
  if (!result || !result.ok) {
    error.value = result?.error || '读取远程目录失败'
    return
  }
  path.value = result.path || target
  entries.value = result.entries ?? []
  loaded = true
}

async function init() {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (loaded) {
    void load(path.value)
    return
  }
  loading.value = true
  error.value = ''
  const home = await desktopOps?.ops?.sftpHome?.(props.connectionId)
  if (!home || !home.ok || !home.path) {
    loading.value = false
    error.value = home?.error || '无法获取远程目录，请确认 SSH 会话已连接'
    // SSH 握手尚未完成时自动重试一次
    if (props.active && !loaded && error.value.includes('未连接')) {
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (props.active && !loaded) void init()
      }, 1500)
    }
    return
  }
  await load(home.path)
}

function openEntry(entry: OpsFileEntry) {
  if (entry.type === 'directory' || entry.type === 'link') {
    void load(joinPath(path.value, entry.name))
  }
}

function selectEntry(entry: OpsFileEntry) {
  selectedName.value = entry.name
}

const ctxOpen = ref(false)
const ctxX = ref(0)
const ctxY = ref(0)
const ctxEntry = ref<OpsFileEntry | null>(null)

const ctxItems = computed<ContextItem[]>(() => {
  const entry = ctxEntry.value
  if (!entry) return []
  const isDir = entry.type === 'directory' || entry.type === 'link'
  return [
    {
      key: 'open',
      label: isDir ? '打开目录' : '下载到本地',
      icon: isDir ? FolderOpen : Download,
      action: () => { if (isDir) void openEntry(entry); else void download(entry) },
    },
    {
      key: 'copy-path',
      label: '复制远程路径',
      icon: Copy,
      action: () => void copyPath(entry),
    },
    { key: 'divider-remove', label: '', divider: true },
    {
      key: 'remove',
      label: isDir ? '删除目录' : '删除文件',
      icon: Trash2,
      tone: 'danger',
      action: () => void removeEntry(entry),
    },
  ]
})

function openEntryContext(event: MouseEvent, entry: OpsFileEntry) {
  event.preventDefault()
  event.stopPropagation()
  selectedName.value = entry.name
  ctxEntry.value = entry
  ctxX.value = event.clientX
  ctxY.value = event.clientY
  ctxOpen.value = true
}

async function copyPath(entry: OpsFileEntry) {
  try {
    await navigator.clipboard.writeText(joinPath(path.value, entry.name))
    push('已复制远程路径', 'success')
  } catch {
    push('复制失败，剪贴板不可用', 'error')
  }
}

/** 取消正在进行的上传/下载（由主进程中断 SFTP 通道） */
async function cancelTransfer() {
  if (!isTransferring.value) return
  const result = await desktopOps?.ops?.sftpCancel?.(props.connectionId)
  if (result && result.ok === false) push(result.error || '取消失败', 'error')
}

async function download(entry: OpsFileEntry) {
  if (busy.value) return
  busy.value = 'download'
  transfer.value = null
  const result = await desktopOps?.ops?.sftpDownload?.(props.connectionId, joinPath(path.value, entry.name))
  busy.value = ''
  transfer.value = null
  if (!result || result.canceled) return
  if (!result.ok) {
    push(result.error || '下载失败', 'error')
    return
  }
  push(`已下载 ${entry.name} 到 ${result.path}`, 'success')
}

async function upload() {
  if (busy.value) return
  busy.value = 'upload'
  transfer.value = null
  const result = await desktopOps?.ops?.sftpUpload?.(props.connectionId, path.value)
  busy.value = ''
  transfer.value = null
  if (!result || result.canceled) return
  if (!result.ok) {
    push(result.error || '上传失败', 'error')
    return
  }
  push(`已上传 ${result.count ?? 0} 个文件`, 'success')
  void load(path.value)
}

async function removeEntry(entry: OpsFileEntry) {
  if (busy.value) return
  const isDir = entry.type === 'directory'
  // 删除确认由主进程原生弹窗负责，渲染层确认框不能作为安全边界
  busy.value = 'remove'
  const result = await desktopOps?.ops?.sftpRemove?.(props.connectionId, joinPath(path.value, entry.name), isDir)
  busy.value = ''
  if (result && (result as { canceled?: boolean }).canceled) return
  if (!result || !result.ok) {
    push(result?.error || '删除失败', 'error')
    return
  }
  push(`已删除 ${entry.name}`, 'success')
  void load(path.value)
}

function openMkdir() {
  mkdirName.value = ''
  mkdirOpen.value = true
  void nextTick(() => mkdirInput.value?.focus())
}

async function submitMkdir() {
  const name = mkdirName.value.trim()
  if (!name) return
  if (name.includes('/') || name.includes('\\')) {
    push('文件夹名称不能包含斜杠', 'error')
    return
  }
  const result = await desktopOps?.ops?.sftpMkdir?.(props.connectionId, joinPath(path.value, name))
  if (!result || !result.ok) {
    push(result?.error || '创建文件夹失败', 'error')
    return
  }
  mkdirOpen.value = false
  push(`已创建文件夹 ${name}`, 'success')
  void load(path.value)
}

watch(() => props.active, active => {
  if (active) void init()
}, { immediate: true })

// 会话重连成功后自动刷新当前目录，避免停留在「SSH 会话未连接」
watch(() => props.status, (next, prev) => {
  if (next === 'connected' && prev !== 'connected' && props.active) void init()
})

onMounted(() => {
  unsubscribeTransfer = desktopOps?.ops?.onTransferProgress?.(payload => {
    if (payload.connectionId !== props.connectionId) return
    transfer.value = payload
  }) ?? null
})

onBeforeUnmount(() => {
  requestToken += 1
  unsubscribeTransfer?.()
  unsubscribeTransfer = null
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
})
</script>

<template>
  <div class="ops-files">
    <div class="ops-files-toolbar">
      <button
        class="icon-btn-24"
        type="button"
        title="返回上级目录"
        aria-label="返回上级目录"
        :disabled="!path || path === '/'"
        @click="load(parentOf(path))"
      >
        <ArrowUp :size="13" :stroke-width="1.7" />
      </button>

      <div class="ops-files-path">
        <template v-for="(crumb, index) in breadcrumbs" :key="crumb.path">
          <span v-if="index" class="ops-path-sep">/</span>
          <button class="ops-path-seg" type="button" @click="load(crumb.path)">{{ crumb.label }}</button>
        </template>
      </div>

      <div class="ops-files-actions">
        <button class="icon-btn-24" type="button" title="刷新" aria-label="刷新" @click="load(path)">
          <RefreshCw :size="13" :stroke-width="1.7" :class="{ 'is-spinning': loading }" />
        </button>
        <button class="icon-btn-24" type="button" title="上传文件" aria-label="上传文件" :disabled="!path" @click="upload">
          <Loader2 v-if="busy === 'upload'" class="is-spinning" :size="13" :stroke-width="1.7" />
          <Upload v-else :size="13" :stroke-width="1.7" />
        </button>
        <button class="icon-btn-24" type="button" title="新建文件夹" aria-label="新建文件夹" :disabled="!path" @click="openMkdir">
          <FolderPlus :size="13" :stroke-width="1.7" />
        </button>
      </div>
    </div>

    <div v-if="transfer || isTransferring" class="ops-transfer" role="status" aria-live="polite">
      <div class="ops-transfer-head">
        <span class="ops-transfer-name">
          {{ (transfer?.direction === 'download' ? '下载' : '上传') }} · {{ transfer?.name || '准备中…' }}
        </span>
        <span class="ops-transfer-side">
          <span class="ops-transfer-meta">
            <template v-if="transfer">
              {{ transfer.percent }}%<template v-if="transfer.files"> · {{ transfer.index }}/{{ transfer.files }}</template>
              · {{ formatSize(transfer.transferred) }} / {{ formatSize(transfer.total) }}
            </template>
            <template v-else>等待响应…</template>
          </span>
          <button v-if="isTransferring" class="ops-transfer-cancel" type="button" @click="cancelTransfer">
            取消
          </button>
        </span>
      </div>
      <div class="task-progress-bar"><span :style="{ width: Math.max(transfer?.percent ?? 2, 2) + '%' }" /></div>
    </div>

    <div v-if="mkdirOpen" class="ops-mkdir-bar">
      <input
        ref="mkdirInput"
        v-model="mkdirName"
        class="ops-mkdir-input"
        type="text"
        placeholder="文件夹名称"
        aria-label="文件夹名称"
        @keydown.enter="submitMkdir"
        @keydown.esc.prevent="mkdirOpen = false"
      />
      <button class="mini-btn" type="button" title="确定" @click="submitMkdir"><Check :size="12" :stroke-width="1.8" /></button>
      <button class="mini-btn" type="button" title="取消" @click="mkdirOpen = false"><X :size="12" :stroke-width="1.8" /></button>
    </div>

    <div class="ops-files-body">
      <p v-if="loading" class="ops-files-empty">正在读取目录…</p>
      <div v-else-if="error" class="ops-files-empty is-error">
        <span>{{ error }}</span>
        <button v-if="canReconnect" class="ops-files-retry" type="button" @click="emit('reconnect')">
          重新连接
        </button>
      </div>
      <p v-else-if="!entries.length" class="ops-files-empty">空目录</p>
      <template v-else>
        <div
          v-for="entry in entries"
          :key="entry.name"
          class="ops-file-row"
          :class="{ 'is-selected': selectedName === entry.name }"
          @click="selectEntry(entry)"
          @dblclick="openEntry(entry)"
          @contextmenu="openEntryContext($event, entry)"
        >
          <component
            :is="entry.type === 'directory' || entry.type === 'link' ? Folder : FileText"
            class="ops-file-icon"
            :size="14"
            :stroke-width="1.6"
          />
          <span class="ops-file-name" :title="entry.name">{{ entry.name }}</span>
          <span class="ops-file-size">{{ entry.type === 'directory' ? '—' : formatSize(entry.size) }}</span>
          <span class="ops-file-time">{{ formatTime(entry.modified) }}</span>
          <span class="ops-file-actions">
            <button
              v-if="entry.type !== 'directory'"
              class="ops-file-action"
              type="button"
              title="下载"
              :aria-label="'下载 ' + entry.name"
              @click.stop="download(entry)"
            >
              <Download :size="12" :stroke-width="1.7" />
            </button>
            <button
              class="ops-file-action"
              type="button"
              title="删除"
              :aria-label="'删除 ' + entry.name"
              @click.stop="removeEntry(entry)"
            >
              <Trash2 :size="12" :stroke-width="1.7" />
            </button>
          </span>
        </div>
      </template>
    </div>

    <ContextMenu :open="ctxOpen" :x="ctxX" :y="ctxY" :items="ctxItems" @close="ctxOpen = false" />
  </div>
</template>