<script setup lang="ts">
import { Download, Eraser, RefreshCw, Search } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { desktopOps, type OpsAuditRow } from './bridge'

const props = defineProps<{
  connections: { id: string; name: string; host: string }[]
}>()

const { push } = useToast()

const PAGE_SIZE = 50

const range = ref('7')
const connectionId = ref('')
const category = ref('')
const keyword = ref('')

const rows = ref<OpsAuditRow[]>([])
const total = ref(0)
const page = ref(0)
const loading = ref(false)
const error = ref('')
const exporting = ref(false)

const pageCount = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))
const canPrev = computed(() => page.value > 0 && !loading.value)
const canNext = computed(() => page.value + 1 < pageCount.value && !loading.value)

const CATEGORY_OPTIONS = [
  { value: '', label: '全部类别' },
  { value: 'session', label: '会话' },
  { value: 'command', label: '命令' },
  { value: 'sftp', label: '文件' },
  { value: 'hostkey', label: '主机指纹' },
]

const RANGE_OPTIONS = [
  { value: 'today', label: '今天' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '', label: '全部' },
]

const CATEGORY_LABELS: Record<string, string> = {
  session: '会话',
  command: '命令',
  sftp: '文件',
  hostkey: '指纹',
  ui: '界面',
}

const ACTION_LABELS: Record<string, string> = {
  connect: '建立连接',
  disconnect: '断开连接',
  exec: '执行命令',
  'danger-confirm': '危险命令确认',
  'danger-cancel': '危险命令取消',
  upload: '上传文件',
  download: '下载文件',
  delete: '删除文件',
  mkdir: '新建目录',
  trust: '信任主机指纹',
  forget: '删除主机指纹',
}

const RESULT_LABELS: Record<string, string> = {
  ok: '成功',
  failed: '失败',
  canceled: '已取消',
}

const RESULT_TONES: Record<string, string> = {
  ok: 'is-ok',
  failed: 'is-failed',
  canceled: 'is-canceled',
}

function rangeStart(value: string) {
  if (value === 'today') {
    const date = new Date()
    date.setHours(0, 0, 0, 0)
    return date.getTime()
  }
  if (value === '7') return Date.now() - 7 * 86400000
  if (value === '30') return Date.now() - 30 * 86400000
  return 0
}

function buildFilter() {
  return {
    from: rangeStart(range.value) || undefined,
    connectionId: connectionId.value || undefined,
    category: category.value || undefined,
    keyword: keyword.value.trim() || undefined,
  }
}

function formatTime(timestamp: number) {
  const date = new Date(Number(timestamp) || 0)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function serverLabel(row: OpsAuditRow) {
  if (row.connectionName) return row.connectionName
  // 没有连接名时（例如记录早于该连接被删除）退回主机信息，避免无法识别
  if (row.host) return `${row.host}:${row.port}`
  return '—'
}

async function load(reset = false) {
  if (loading.value) return
  if (!desktopOps?.ops?.auditQuery) {
    error.value = '当前环境不支持操作审计，请在桌面客户端使用'
    return
  }
  if (reset) page.value = 0
  loading.value = true
  error.value = ''
  const result = await desktopOps.ops.auditQuery({
    ...buildFilter(),
    limit: PAGE_SIZE,
    offset: page.value * PAGE_SIZE,
  })
  loading.value = false
  if (!result || !result.ok) {
    error.value = result?.error || '读取审计记录失败'
    rows.value = []
    total.value = 0
    return
  }
  rows.value = result.rows ?? []
  total.value = result.total ?? 0
  // 删完最后一页时回退一页
  if (!rows.value.length && page.value > 0) {
    page.value = Math.max(0, page.value - 1)
    void load()
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null
function scheduleSearch() {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    void load(true)
  }, 300)
}

function changePage(delta: number) {
  const next = page.value + delta
  if (next < 0 || next >= pageCount.value) return
  page.value = next
  void load()
}

async function exportCsv() {
  if (exporting.value) return
  if (!desktopOps?.ops?.auditExport) {
    push('当前环境不支持导出，请在桌面客户端使用', 'warning')
    return
  }
  exporting.value = true
  const result = await desktopOps.ops.auditExport(buildFilter())
  exporting.value = false
  if (!result || result.canceled) return
  if (!result.ok) {
    push(result.error || '导出失败', 'error')
    return
  }
  push(`已导出 ${result.count ?? 0} 条记录到 ${result.path}`, 'success')
}

async function clearAll() {
  const ok = await confirmDialog({
    title: '清空操作审计',
    description: '确定清空全部审计记录吗？该操作不可撤销。',
    detail: '审计记录仅保存在本机，清空后无法恢复。',
    confirmLabel: '清空记录',
    tone: 'danger',
  })
  if (!ok) return
  const result = await desktopOps?.ops?.auditClear?.()
  // 主进程的原生确认窗口里取消：保留记录，不提示成功
  if (result?.canceled) {
    push('已取消清空', 'warning')
    return
  }
  if (!result || !result.ok) {
    push(result?.error || '清空失败', 'error')
    return
  }
  rows.value = []
  total.value = 0
  page.value = 0
  push(`已清空操作审计（${result.removed ?? 0} 条）`, 'success')
}

onMounted(() => {
  void load(true)
})

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer)
})
</script>

<template>
  <section class="ops-audit" aria-label="操作审计">
    <div class="ops-audit-bar">
      <span class="ops-audit-title">操作审计</span>
      <span class="ops-audit-hint">仅保存在本机 · 默认保留 90 天</span>

      <div class="ops-audit-filters">
        <select v-model="range" class="ops-audit-select" aria-label="时间范围" @change="load(true)">
          <option v-for="item in RANGE_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>

        <select v-model="connectionId" class="ops-audit-select" aria-label="服务器" @change="load(true)">
          <option value="">全部服务器</option>
          <option v-for="conn in props.connections" :key="conn.id" :value="conn.id">
            {{ conn.name || conn.host }}
          </option>
        </select>

        <select v-model="category" class="ops-audit-select" aria-label="类别" @change="load(true)">
          <option v-for="item in CATEGORY_OPTIONS" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>

        <span class="ops-audit-search">
          <Search :size="11" :stroke-width="1.8" />
          <input
            v-model="keyword"
            type="text"
            placeholder="搜索命令、路径或主机"
            aria-label="搜索审计记录"
            @input="scheduleSearch"
            @keydown.enter="load(true)"
          />
        </span>

        <button
          class="icon-btn-24"
          type="button"
          title="刷新"
          aria-label="刷新审计记录"
          :disabled="loading"
          @click="load(true)"
        >
          <RefreshCw :size="13" :stroke-width="1.7" :class="{ 'is-spinning': loading }" />
        </button>
        <button class="ops-audit-action" type="button" :disabled="exporting || !total" @click="exportCsv">
          <Download :size="12" :stroke-width="1.7" />
          导出 CSV
        </button>
        <button class="ops-audit-action is-danger" type="button" :disabled="!total" @click="clearAll">
          <Eraser :size="12" :stroke-width="1.7" />
          清空
        </button>
      </div>
    </div>

    <div class="ops-audit-body">
      <div class="ops-audit-head">
        <span>时间</span>
        <span>服务器</span>
        <span>类别</span>
        <span>动作</span>
        <span>详情</span>
        <span>结果</span>
      </div>

      <p v-if="loading && !rows.length" class="ops-audit-empty">正在读取审计记录…</p>
      <p v-else-if="error" class="ops-audit-empty is-error">{{ error }}</p>
      <p v-else-if="!rows.length" class="ops-audit-empty">
        暂无审计记录。连接服务器并执行命令后会自动记录。
      </p>
      <div
        v-for="row in rows"
        :key="row.id"
        class="ops-audit-row"
      >
        <span class="ops-audit-time">{{ formatTime(row.createdAt) }}</span>
        <span class="ops-audit-server">{{ serverLabel(row) }}</span>
        <span class="ops-audit-category">{{ CATEGORY_LABELS[row.category] || row.category }}</span>
        <span class="ops-audit-action-cell">{{ ACTION_LABELS[row.action] || row.action }}</span>
        <span class="ops-audit-detail" :title="row.detail">{{ row.detail || '—' }}</span>
        <span class="ops-audit-result" :class="RESULT_TONES[row.result] || ''">
          {{ RESULT_LABELS[row.result] || row.result }}
        </span>
      </div>
    </div>

    <footer class="ops-audit-footer">
      <span>共 {{ total }} 条</span>
      <div class="ops-audit-pager">
        <button class="dlg-btn" type="button" :disabled="!canPrev" @click="changePage(-1)">上一页</button>
        <span class="ops-audit-page">{{ page + 1 }} / {{ pageCount }}</span>
        <button class="dlg-btn" type="button" :disabled="!canNext" @click="changePage(1)">下一页</button>
      </div>
    </footer>
  </section>
</template>
