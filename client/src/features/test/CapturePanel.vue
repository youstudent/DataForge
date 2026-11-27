<script setup lang="ts">
import {
  FileCode, FileJson, FileText, Film, Image, ListTodo, Pencil, Play, Plus,
  Search, ShieldAlert, ShieldCheck, Sparkles, Square, Trash2,
} from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useToast } from '@/composables/useToast'
import {
  captureCertExport, captureCertInfo, captureCertInstall, captureCertRegenerate, captureCertUninstall,
  captureClear, captureInfo, captureList, captureStart, captureStop, hasDesktopCapture, onCaptureEvent,
  type CaptureCertInfo, type CapturePayload, type CaptureRecord,
} from './capture'

const emit = defineEmits<{ 'open-request': [record: CaptureRecord] }>()
const { push } = useToast()

const running = ref(false)
const busy = ref(false)
const address = ref('127.0.0.1')
const port = ref(9000)
const portDraft = ref('9000')
const editingPort = ref(false)
const portInput = ref<HTMLInputElement>()
const search = ref('')
const filter = ref('all')
const records = ref<CaptureRecord[]>([])
const certOpen = ref(false)
const certInfo = ref<CaptureCertInfo | null>(null)
const certBusy = ref('')
/** 上游证书校验：默认开启，只有调试自签名/过期证书的环境时才建议关闭 */
const VERIFY_KEY = 'dataforge.capture.verifyUpstream'
const verifyUpstream = ref(readVerifyPreference())

function readVerifyPreference() {
  try {
    return localStorage.getItem(VERIFY_KEY) !== '0'
  } catch {
    return true
  }
}

function toggleVerifyUpstream() {
  verifyUpstream.value = !verifyUpstream.value
  try {
    localStorage.setItem(VERIFY_KEY, verifyUpstream.value ? '1' : '0')
  } catch {
    /* 忽略存储失败 */
  }
  push(
    verifyUpstream.value ? '已开启上游证书校验' : '已关闭上游证书校验：无法发现中间人，仅建议调试自签名环境时使用',
    verifyUpstream.value ? 'success' : 'warning',
  )
}
const detailOpen = ref(false)
const detailRecord = ref<CaptureRecord | null>(null)
const detailTab = ref('overview')

const detailTabs = [
  { id: 'overview', label: '概览' },
  { id: 'reqHeaders', label: '请求头' },
  { id: 'reqBody', label: '请求体' },
  { id: 'resHeaders', label: '响应头' },
  { id: 'resBody', label: '响应体' },
]

const filters = [
  { id: 'all', label: 'All' },
  { id: 'http', label: 'Http' },
  { id: 'https', label: 'Https' },
  { id: 'http1', label: 'HTTP1' },
  { id: 'http2', label: 'HTTP2' },
  { id: 'json', label: 'JSON' },
  { id: 'xml', label: 'XML' },
  { id: 'text', label: '文本' },
  { id: 'html', label: 'HTML' },
  { id: 'js', label: 'JS' },
  { id: 'image', label: '图片' },
  { id: 'media', label: '媒体' },
  { id: 'binary', label: '二进制' },
  { id: '1xx', label: '1xx' },
  { id: '2xx', label: '2xx' },
  { id: '3xx', label: '3xx' },
  { id: '4xx', label: '4xx' },
  { id: '5xx', label: '5xx' },
]

function matchFilter(record: CaptureRecord, id: string): boolean {
  switch (id) {
    case 'all':
      return true
    case 'http':
      return record.scheme === 'http'
    case 'https':
      return record.scheme === 'https'
    case 'http1':
      return /^HTTP\/1/i.test(record.protocol)
    case 'http2':
      return /HTTP\/2|^h2/i.test(record.protocol)
    case 'json':
    case 'xml':
    case 'text':
    case 'html':
    case 'js':
    case 'image':
    case 'media':
    case 'binary':
      return record.type === id
    default:
      return String(record.status).startsWith(id[0])
  }
}

const visibleRecords = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return records.value.filter(record => {
    if (!matchFilter(record, filter.value)) return false
    if (!keyword) return true
    return [record.url, record.host, record.method, record.app].some(value =>
      String(value || '').toLowerCase().includes(keyword),
    )
  })
})

function typeIcon(type: string) {
  if (type === 'json') return FileJson
  if (type === 'xml' || type === 'html' || type === 'js') return FileCode
  if (type === 'image') return Image
  if (type === 'media') return Film
  return FileText
}

function statusClass(status: number): string {
  if (status >= 500) return 'is-error'
  if (status >= 400) return 'is-warning'
  if (status >= 300) return 'is-muted'
  return 'is-success'
}

let offEvent: (() => void) | null = null

async function toggleCapture() {
  if (busy.value) return
  busy.value = true
  if (running.value) {
    const result = await captureStop()
    running.value = false
    push(
      result.ok ? '已停止抓包，系统代理已恢复' : '停止抓包失败',
      result.ok ? 'success' : 'error',
    )
  } else {
    const result = await captureStart(port.value, verifyUpstream.value)
    if (!result.ok) {
      if (!result.canceled) push(result.error ?? '启动抓包失败', 'error')
    } else {
      running.value = true
      if (result.address) address.value = result.address
      if (result.port) port.value = result.port
      portDraft.value = String(port.value)
      if (typeof result.verifyUpstream === 'boolean') {
        // 已在运行时会返回当前会话的真实设置
        verifyUpstream.value = result.verifyUpstream
      }
      const proxy = result.systemProxy
      if (proxy && proxy.ok) {
        push(`已开始抓包 · 系统代理已指向 ${address.value}:${port.value}`, 'success')
      } else if (proxy && !proxy.ok) {
        push(`已开始抓包，但系统代理设置失败：${proxy.error ?? '未知错误'}`, 'warning')
      } else {
        push(`已开始抓包 · ${address.value}:${port.value}`, 'success')
      }
    }
  }
  busy.value = false
}

function startEditPort() {
  portDraft.value = String(port.value)
  editingPort.value = true
  void nextTick(() => {
    portInput.value?.focus()
    portInput.value?.select()
  })
}

function cancelEditPort() {
  editingPort.value = false
  portDraft.value = String(port.value)
}

async function commitPort() {
  if (!editingPort.value) return
  const next = Number(portDraft.value.trim())
  editingPort.value = false
  if (!Number.isInteger(next) || next < 1024 || next > 65535) {
    push('监听端口需在 1024 - 65535 之间', 'warning')
    return
  }
  if (next === port.value) return
  const wasRunning = running.value
  if (wasRunning) {
    await captureStop()
    running.value = false
  }
  port.value = next
  portDraft.value = String(next)
  if (!wasRunning) return
  const result = await captureStart(next)
  if (!result.ok) {
    push(result.error ?? '使用新端口启动失败', 'error')
    return
  }
  running.value = true
  push(`监听端口已切换为 ${next}`, 'success')
}

async function clearRecords() {
  await captureClear()
  records.value = []
  push('已清空请求记录')
}

async function openCertDialog() {
  if (!hasDesktopCapture) {
    push('HTTPS 证书需在桌面端应用中配置', 'warning')
    return
  }
  certOpen.value = true
  certInfo.value = await captureCertInfo()
}

async function installCert() {
  if (certBusy.value) return
  certBusy.value = 'install'
  const result = await captureCertInstall()
  certBusy.value = ''
  if (result.canceled) return
  push(
    result.ok ? '根证书已安装到系统信任区，请重启浏览器后生效' : `证书安装失败：${result.error ?? '未知错误'}`,
    result.ok ? 'success' : 'error',
  )
}

async function exportCert() {
  if (certBusy.value) return
  certBusy.value = 'export'
  const result = await captureCertExport()
  certBusy.value = ''
  if (result.canceled) return
  push(
    result.ok ? `证书已导出到 ${result.path}` : `证书导出失败：${result.error ?? '未知错误'}`,
    result.ok ? 'success' : 'error',
  )
}

async function uninstallCert() {
  if (certBusy.value) return
  certBusy.value = 'uninstall'
  const result = await captureCertUninstall()
  certBusy.value = ''
  if (result.canceled) return
  if (!result.ok) {
    push(`证书卸载失败：${result.error ?? '未知错误'}`, 'error')
    return
  }
  push(result.missing ? '系统信任区中未找到该证书，可能已经卸载' : '根证书已从系统信任区移除', 'success')
  certInfo.value = await captureCertInfo()
}

async function regenerateCert() {
  if (certBusy.value) return
  certBusy.value = 'regenerate'
  const result = await captureCertRegenerate()
  certBusy.value = ''
  if (result.canceled) return
  if (!result.ok) {
    push(`重新生成失败：${result.error ?? '未知错误'}`, 'error')
    return
  }
  certInfo.value = result
  push('已生成新的根证书，需要重新「安装到系统」后 HTTPS 抓包才会生效', 'success')
}

function formatCertDate(value?: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (input: number) => String(input).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function openDetail(record: CaptureRecord) {
  detailRecord.value = record
  detailTab.value = 'overview'
  detailOpen.value = true
}

/** 把抓到的请求交给 API 请求页，转成可编辑的临时请求 */
function replay(record: CaptureRecord) {
  detailOpen.value = false
  emit('open-request', record)
}

function formatBytes(size: number) {
  if (!size) return '0 B'
  const units = ['B', 'KB', 'MB']
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`
}

function headersText(payload?: CapturePayload) {
  if (!payload || !payload.headers) return '（无数据）'
  const entries = Object.entries(payload.headers)
  if (!entries.length) return '（无请求头/响应头）'
  return entries.map(([key, value]) => `${key}: ${value}`).join('\n')
}

function bodyText(payload?: CapturePayload) {
  if (!payload) return '（无数据）'
  if (payload.binary) return `二进制内容（${formatBytes(payload.size ?? 0)}），不支持文本预览`
  const text = payload.text ?? ''
  const truncatedHint = payload.truncated
    ? `\n\n… 内容共 ${formatBytes(payload.size ?? 0)}，已截断，仅展示前 64KB`
    : ''
  if (!text) return `（无内容）${truncatedHint}`
  return text + truncatedHint
}

onMounted(async () => {
  const info = await captureInfo()
  running.value = info.running
  if (info.address) address.value = info.address
  if (info.port) port.value = info.port
  portDraft.value = String(port.value)
  if (info.running) {
    records.value = (await captureList()).slice().reverse()
  }
  offEvent = onCaptureEvent(record => {
    records.value = [record, ...records.value].slice(0, 500)
  })
})

onBeforeUnmount(() => {
  offEvent?.()
  offEvent = null
})
</script>

<template>
  <div class="cap-page">
    <div class="cap-toolbar">
      <div class="cap-target">
        <span class="cap-dot" :class="{ 'is-on': running }" />
        <span class="cap-status-text">{{ running ? '监听中' : '未开启' }}</span>
        <span v-if="running" class="cap-proxy-badge" title="系统代理已指向本机抓包端口">系统代理</span>
        <template v-if="editingPort">
          <span class="cap-host is-static">{{ address }}:</span>
          <input
            ref="portInput"
            v-model="portDraft"
            class="cap-host-input"
            inputmode="numeric"
            aria-label="监听端口"
            @blur="commitPort"
            @keydown.enter="commitPort"
            @keydown.esc.prevent="cancelEditPort"
          />
        </template>
        <button v-else class="cap-host" type="button" :title="`点击修改监听端口（当前 ${address}:${port}）`" @click="startEditPort">
          {{ address }}:{{ port }}
        </button>
        <button class="cap-edit" type="button" title="修改监听端口" @click="startEditPort">
          <Pencil :size="12" :stroke-width="1.8" />
        </button>
      </div>

      <div class="cap-actions">
        <button
          class="cap-verify-toggle"
          :class="{ 'is-off': !verifyUpstream }"
          type="button"
          :title="verifyUpstream
            ? '当前会校验上游证书，点击关闭（仅调试自签名 / 过期证书环境时使用）'
            : '当前不校验上游证书，点击恢复校验'"
          @click="toggleVerifyUpstream"
        >
          <ShieldCheck v-if="verifyUpstream" :size="12" :stroke-width="1.8" />
          <ShieldAlert v-else :size="12" :stroke-width="1.8" />
          <span>{{ verifyUpstream ? '上游校验' : '不校验证书' }}</span>
        </button>
        <button class="cap-icon-btn" type="button" title="HTTPS 证书" @click="openCertDialog">
          <ShieldCheck :size="15" :stroke-width="1.6" />
        </button>
        <span class="cap-divider" />
        <button class="cap-debug-btn" type="button" :disabled="busy" @click="toggleCapture">
          <Play v-if="!running" :size="12" :stroke-width="1.9" />
          <Square v-else :size="10" :stroke-width="2.2" />
          {{ running ? '停止' : '调试' }}
        </button>
        <button class="cap-tool-btn" type="button" title="AI 分析抓包结果" @click="push('抓包 AI 分析开发中', 'warning')">
          <Sparkles :size="13" :stroke-width="1.8" />
          <span>AI</span>
        </button>
        <button class="cap-icon-btn" type="button" title="清空请求" @click="clearRecords">
          <Trash2 :size="14" :stroke-width="1.6" />
        </button>
      </div>
    </div>

    <div class="cap-head">
      <h2 class="cap-title">请求数 ({{ records.length }})</h2>
      <label class="cap-search">
        <Search :size="13" :stroke-width="1.8" />
        <input v-model="search" spellcheck="false" placeholder="搜索网址、主机、方法..." />
      </label>
    </div>

    <div class="cap-filters">
      <button
        v-for="item in filters"
        :key="item.id"
        type="button"
        class="cap-filter"
        :class="{ 'is-active': filter === item.id }"
        :aria-pressed="filter === item.id"
        @click="filter = item.id"
      >
        {{ item.label }}
      </button>
    </div>

    <div class="cap-table">
      <div class="cap-table-head">
        <span>ID</span>
        <span>图标</span>
        <span>方法</span>
        <span>URL</span>
        <span>应用程序</span>
        <span>状态码</span>
        <span>主机</span>
      </div>

      <div v-if="visibleRecords.length" class="cap-rows">
        <div
          v-for="record in visibleRecords"
          :key="record.id"
          class="cap-row"
          :class="{ 'is-selected': detailOpen && detailRecord?.id === record.id }"
          @click="openDetail(record)"
        >
          <span class="cap-cell is-id">{{ record.id }}</span>
          <span class="cap-cell"><component :is="typeIcon(record.type)" :size="13" :stroke-width="1.6" /></span>
          <span class="cap-cell">
            <span class="cap-method" :class="'is-' + record.method.toLowerCase()">{{ record.method }}</span>
          </span>
          <span class="cap-cell is-url" :title="record.url">{{ record.url }}</span>
          <span class="cap-cell">{{ record.app }}</span>
          <span class="cap-cell">
            <span class="cap-status" :class="statusClass(record.status)">{{ record.status || '—' }}</span>
          </span>
          <span class="cap-cell is-host" :title="record.host">{{ record.host }}</span>
        </div>
      </div>

      <div v-else class="cap-empty">
        <div class="cap-empty-art">
          <ListTodo :size="34" :stroke-width="1.2" />
          <span class="cap-empty-badge"><Plus :size="10" :stroke-width="2.2" /></span>
        </div>
        <p v-if="search.trim() || filter !== 'all'">没有匹配的请求，试试调整筛选条件</p>
        <p v-else-if="!running">点右上角「调试」开始抓包</p>
        <p v-else-if="!hasDesktopCapture">抓包代理需在桌面端应用中启动</p>
        <p v-else>暂无请求，系统代理已指向 {{ address }}:{{ port }}</p>
      </div>
    </div>

    <Teleport to="body">
      <Transition name="fade">
        <div v-if="certOpen" class="dlg-scrim" @mousedown.self="certOpen = false">
          <div class="info-dlg is-narrow" role="dialog" aria-modal="true" aria-label="HTTPS 解密证书">
            <header class="dlg-header">
              <div class="dlg-heading">
                <span class="dlg-title">HTTPS 解密证书</span>
                <span class="dlg-subtitle">安装根证书到系统信任区后，才能解密并查看 HTTPS 请求内容</span>
              </div>
            </header>

            <div class="dlg-divider" />

            <div class="dlg-body">
              <div class="dlg-field">
                <span class="dlg-label">证书名称</span>
                <span class="cap-cert-value">{{ certInfo?.commonName || 'DataForge Capture CA' }}</span>
              </div>
              <div class="dlg-field">
                <span class="dlg-label">SHA-256 指纹</span>
                <code class="cap-cert-fingerprint">{{ certInfo?.fingerprint || '读取中…' }}</code>
              </div>
              <div class="cap-cert-meta">
                <span>有效期至 {{ formatCertDate(certInfo?.notAfter) }}<template v-if="certInfo?.remainingDays !== undefined">（剩余 {{ certInfo.remainingDays }} 天）</template></span>
                <span>{{ certInfo?.keyProtected ? '私钥已用系统凭据加密' : '私钥明文保存（当前环境不支持系统加密）' }}</span>
              </div>
              <p v-if="certInfo?.legacyPolicy" class="cap-cert-warning">
                当前根证书是旧版本签发的超长有效期证书，建议
                <button class="cap-cert-link" type="button" :disabled="Boolean(certBusy)" @click="regenerateCert">重新生成</button>
                后再安装；旧证书需要从系统信任区手动删除。
              </p>
              <p class="set-hint">
                安装时会弹出 Windows 安全警告，请选择「是」。证书仅用于本机抓包解密，不用时建议点击下方「卸载证书」清理。
              </p>
            </div>

            <div class="dlg-divider" />

            <footer class="dlg-footer">
              <span class="dlg-footer-hint">安装后建议重启浏览器</span>
              <div class="dlg-footer-actions">
                <button class="dlg-btn" type="button" :disabled="Boolean(certBusy)" @click="exportCert">
                  {{ certBusy === 'export' ? '导出中…' : '导出证书' }}
                </button>
                <button class="dlg-btn" type="button" :disabled="Boolean(certBusy)" @click="uninstallCert">
                  {{ certBusy === 'uninstall' ? '卸载中…' : '卸载证书' }}
                </button>
                <button class="dlg-btn is-primary" type="button" :disabled="Boolean(certBusy)" @click="installCert">
                  {{ certBusy === 'install' ? '安装中…' : '安装到系统' }}
                </button>
              </div>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>

    <Teleport to="body">
      <Transition name="fade">
        <div v-if="detailOpen && detailRecord" class="dlg-scrim" @mousedown.self="detailOpen = false">
          <div class="info-dlg is-cap-detail" role="dialog" aria-modal="true" aria-label="请求报文详情">
            <header class="dlg-header">
              <div class="dlg-heading">
                <span class="dlg-title cap-detail-title">
                  <span class="cap-method" :class="'is-' + detailRecord.method.toLowerCase()">{{ detailRecord.method }}</span>
                  <span class="cap-status" :class="statusClass(detailRecord.status)">{{ detailRecord.status || '—' }}</span>
                  <span class="cap-detail-host">{{ detailRecord.host }}</span>
                </span>
                <span class="dlg-subtitle cap-detail-url" :title="detailRecord.url">{{ detailRecord.url }}</span>
              </div>
              <button class="dlg-close" type="button" title="关闭" aria-label="关闭报文详情" @click="detailOpen = false">×</button>
            </header>

            <div class="dlg-divider" />

            <div class="dlg-body cap-detail-body">
              <div class="cap-detail-tabs" role="tablist" aria-label="报文详情">
                <button
                  v-for="tab in detailTabs"
                  :key="tab.id"
                  class="cap-detail-tab"
                  :class="{ 'is-active': detailTab === tab.id }"
                  type="button"
                  role="tab"
                  :aria-selected="detailTab === tab.id"
                  @click="detailTab = tab.id"
                >
                  {{ tab.label }}
                </button>
              </div>

              <div v-if="detailTab === 'overview'" class="cap-detail-grid">
                <span class="cap-detail-key">请求方法</span><span>{{ detailRecord.method }}</span>
                <span class="cap-detail-key">协议</span><span>{{ detailRecord.scheme.toUpperCase() }} · {{ detailRecord.protocol }}</span>
                <span class="cap-detail-key">主机</span><span class="is-mono">{{ detailRecord.host }}</span>
                <span class="cap-detail-key">应用程序</span><span>{{ detailRecord.app }}</span>
                <span class="cap-detail-key">耗时</span><span>{{ detailRecord.elapsed }} ms</span>
                <span class="cap-detail-key">响应类型</span><span>{{ detailRecord.type }}</span>
                <span class="cap-detail-key">请求大小</span><span>{{ formatBytes(detailRecord.request?.size ?? 0) }}</span>
                <span class="cap-detail-key">响应大小</span><span>{{ formatBytes(detailRecord.response?.size ?? 0) }}</span>
              </div>

              <pre v-else-if="detailTab === 'reqHeaders'" class="cap-detail-pre">{{ headersText(detailRecord.request) }}</pre>
              <pre v-else-if="detailTab === 'reqBody'" class="cap-detail-pre">{{ bodyText(detailRecord.request) }}</pre>
              <pre v-else-if="detailTab === 'resHeaders'" class="cap-detail-pre">{{ headersText(detailRecord.response) }}</pre>
              <pre v-else class="cap-detail-pre">{{ bodyText(detailRecord.response) }}</pre>
            </div>

            <div class="dlg-divider" />

            <footer class="dlg-footer">
              <span class="dlg-footer-hint">报文每侧最多采集 64KB，超出部分截断</span>
              <div class="dlg-footer-actions">
                <button class="dlg-btn" type="button" @click="replay(detailRecord)">在 API 请求中打开</button>
                <button class="dlg-btn" type="button" @click="detailOpen = false">关闭</button>
              </div>
            </footer>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>