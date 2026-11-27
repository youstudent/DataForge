<script setup lang="ts">
import { ChevronDown, CircleHelp, FileClock, Sparkles } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PopoverMenu from '@/components/PopoverMenu.vue'
import type { MenuItem } from '@/components/menu'
import { useToast } from '@/composables/useToast'
import {
  EMPTY_SNAPSHOT, hasDesktopLoadTest, loadTestStart, loadTestState, loadTestStop,
  onLoadTestEvent, type LoadTestSnapshot,
} from './loadtest'
import {
  applyConfig, bodyOf, buildHeaders, buildUrl, createDraft, summarizeDraft, useApiRequests,
  type RequestDraft,
} from './requests'
import type { SavedApiRequest } from './request'
import { folderPathLabel, openSaved, useSavedRequests } from './saved'
import { mergeGlobalHeaders, withVariables } from './globals'

const emit = defineEmits<{ 'edit-request': [] }>()
const { push } = useToast()
const { drafts, activeId, draft } = useApiRequests()

interface Report {
  id: number
  at: string
  name: string
  method: string
  url: string
  snapshot: LoadTestSnapshot
}

const subTab = ref<'console' | 'history'>('console')
const reports = ref<Report[]>([])
const sceneId = ref('')
/** 目标请求：draft:12 是打开的请求，saved:xxx 是「全部接口」里的已保存接口 */
const targetKey = ref(`draft:${draft.value.id}`)
const targetMethod = ref(draft.value.method)
const targetUrl = ref(draft.value.url)
const snapshot = ref<LoadTestSnapshot | null>(null)
const busy = ref(false)
let offEvent: (() => void) | null = null

const { saved } = useSavedRequests()

const draftOptions = computed(() =>
  drafts.value.map(item => ({
    key: `draft:${item.id}`,
    label: `${item.method} · ${item.name || '未命名'}`,
  })),
)

const savedOptions = computed(() =>
  saved.value.map(item => {
    const path = folderPathLabel(item.folderId ?? '')
    return {
      key: `saved:${item.id}`,
      label: `${item.method} · ${item.name}${path ? `（${path}）` : ''}`,
    }
  }),
)

function parseTargetKey(key: string): { kind: 'draft' | 'saved'; id: string } {
  const index = key.indexOf(':')
  if (index < 0) return { kind: 'draft', id: key }
  return {
    kind: key.slice(0, index) === 'saved' ? 'saved' : 'draft',
    id: key.slice(index + 1),
  }
}

/** 已保存接口转成草稿结构，复用 buildUrl / buildHeaders / summarizeDraft */
function draftOfSaved(item: SavedApiRequest): RequestDraft {
  const prepared = createDraft()
  applyConfig(prepared, item, item.id)
  prepared.folderId = item.folderId ?? ''
  return prepared
}

const targetDraft = computed<RequestDraft>(() => {
  const { kind, id } = parseTargetKey(targetKey.value)
  if (kind === 'saved') {
    const item = saved.value.find(entry => entry.id === id)
    if (item) return draftOfSaved(item)
  }
  const found = drafts.value.find(entry => String(entry.id) === id)
  return found ?? drafts.value[0]
})

const summary = computed(() => summarizeDraft(targetDraft.value))
const stats = computed(() => snapshot.value ?? EMPTY_SNAPSHOT)
const running = computed(() => snapshot.value?.running ?? false)

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const methodItems = computed<MenuItem[]>(() =>
  methods.map(method => ({
    label: method,
    hint: targetMethod.value === method ? '当前' : '',
    action: () => {
      targetMethod.value = method
    },
  })),
)

const scenes = [
  { id: 'smoke', label: '冒烟', concurrency: 1, total: 10, rampSeconds: 0 },
  { id: 'light', label: '轻量', concurrency: 5, total: 100, rampSeconds: 1 },
  { id: 'standard', label: '标准', concurrency: 10, total: 100, rampSeconds: 3 },
  { id: 'stress', label: '压力', concurrency: 50, total: 1000, rampSeconds: 10 },
]

function applyScene(scene: (typeof scenes)[number]) {
  sceneId.value = scene.id
  config.value.mode = 'count'
  config.value.concurrency = scene.concurrency
  config.value.total = scene.total
  config.value.rampSeconds = scene.rampSeconds
}

type NumberKey = 'concurrency' | 'total' | 'duration' | 'rampSeconds' | 'interval' | 'timeout'

interface NumberField {
  key: NumberKey
  label: string
  min: number
  max: number
  step: number
  hint?: string
}

const config = ref({
  mode: 'count' as 'count' | 'duration',
  total: 100,
  duration: 30,
  concurrency: 10,
  rampSeconds: 3,
  interval: 0,
  timeout: 15000,
  successRule: '2xx' as '2xx' | '2xx-3xx' | 'all',
})

const numberFields = computed<NumberField[]>(() => [
  { key: 'concurrency', label: '并发', min: 1, max: 200, step: 1 },
  config.value.mode === 'count'
    ? { key: 'total', label: '总次数', min: 1, max: 100000, step: 10 }
    : { key: 'duration', label: '时长 (秒)', min: 1, max: 3600, step: 10 },
  { key: 'rampSeconds', label: '爬坡 (秒)', min: 0, max: 600, step: 1, hint: '并发数从 1 逐步增加到目标值所需的秒数' },
  { key: 'interval', label: '间隔 (ms)', min: 0, max: 60000, step: 100, hint: '同一个并发两次请求之间的等待时间' },
  { key: 'timeout', label: '超时 (ms)', min: 100, max: 120000, step: 1000 },
])

function clampField(field: NumberField) {
  const value = Number(config.value[field.key])
  if (!Number.isFinite(value)) config.value[field.key] = field.min
  else config.value[field.key] = Math.min(field.max, Math.max(field.min, Math.round(value)))
}

function stepField(field: NumberField, direction: number) {
  const current = Number(config.value[field.key]) || 0
  config.value[field.key] = Math.min(field.max, Math.max(field.min, current + direction * field.step))
}

watch(targetKey, () => {
  targetMethod.value = targetDraft.value.method
  targetUrl.value = targetDraft.value.url
})

/** 选中的请求被关闭或接口被删除时，回落到第一个打开的请求 */
watch([drafts, saved], () => {
  const { kind, id } = parseTargetKey(targetKey.value)
  const exists = kind === 'saved'
    ? saved.value.some(entry => entry.id === id)
    : drafts.value.some(entry => String(entry.id) === id)
  if (!exists && drafts.value.length) targetKey.value = `draft:${drafts.value[0].id}`
})

function editRequest() {
  const { kind, id } = parseTargetKey(targetKey.value)
  if (kind === 'saved') {
    const item = saved.value.find(entry => entry.id === id)
    if (item) openSaved(item)
  } else {
    const found = drafts.value.find(entry => String(entry.id) === id)
    if (found) activeId.value = found.id
  }
  emit('edit-request')
}

const series = computed(() => stats.value.series)

function axisMax(key: 'rps' | 'avg') {
  const values = series.value.map(point => point[key])
  const max = values.length ? Math.max(...values) : 0
  return max <= 1 ? 1 : Math.ceil(max)
}

const rpsMax = computed(() => axisMax('rps'))
const avgMax = computed(() => axisMax('avg'))

function pathOf(key: 'rps' | 'avg', max: number) {
  const points = series.value
  if (!points.length) return ''
  const limit = Math.max(1, max)
  const step = points.length > 1 ? 100 / (points.length - 1) : 0
  return points
    .map((point, index) => {
      const x = index * step
      const y = 100 - Math.min(100, (point[key] / limit) * 100)
      return `${index === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`
    })
    .join(' ')
}

const rpsPath = computed(() => pathOf('rps', rpsMax.value))
const avgPath = computed(() => pathOf('avg', avgMax.value))

function axisText(value: number) {
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1)
}

function formatCount(value: number) {
  return Number(value || 0).toLocaleString('zh-CN')
}

function formatElapsed(ms: number) {
  if (!ms) return '0'
  if (ms < 1000) return `${ms} ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`
  return `${(ms / 60000).toFixed(1)} min`
}

const metrics = computed(() => [
  { label: '总请求', value: formatCount(stats.value.total), tone: '' },
  { label: '成功', value: formatCount(stats.value.success), tone: 'success' },
  { label: '失败', value: formatCount(stats.value.failure), tone: 'error' },
  { label: 'RPS', value: stats.value.rps.toFixed(1), tone: '', hint: '每秒完成的请求数' },
  { label: 'QPS', value: stats.value.qps.toFixed(1), tone: '', hint: '每秒收到响应的请求数' },
  { label: 'TPS', value: stats.value.tps.toFixed(1), tone: '', hint: '每秒满足成功判定的请求数' },
  { label: 'min', value: formatCount(stats.value.min), tone: '' },
  { label: 'avg', value: formatCount(stats.value.avg), tone: '' },
  { label: 'p99', value: formatCount(stats.value.p99), tone: '', hint: '99% 的请求耗时低于该值' },
  { label: 'max', value: formatCount(stats.value.max), tone: '' },
  { label: '成功率', value: `${stats.value.successRate.toFixed(1)}%`, tone: '' },
  { label: '耗时', value: formatElapsed(stats.value.elapsed), tone: '' },
])

function statusClass(code: number) {
  if (code === 0 || code >= 500) return 'is-error'
  if (code >= 400) return 'is-warning'
  if (code >= 300) return 'is-muted'
  return 'is-success'
}

const statusTotal = computed(() => stats.value.statuses.reduce((sum, item) => sum + item.count, 0))

function statusWidth(count: number) {
  const total = statusTotal.value || 1
  return `${Math.max(3, Math.round((count / total) * 100))}%`
}

function reportPayload(report?: Report) {
  const data = report?.snapshot ?? stats.value
  return {
    request: {
      name: report?.name ?? (targetDraft.value.name || '未命名'),
      method: report?.method ?? targetMethod.value,
      url: report?.url ?? targetUrl.value,
    },
    config: config.value,
    result: {
      total: data.total,
      success: data.success,
      failure: data.failure,
      rps: data.rps,
      qps: data.qps,
      tps: data.tps,
      min: data.min,
      avg: data.avg,
      p99: data.p99,
      max: data.max,
      successRate: data.successRate,
      elapsed: data.elapsed,
      statuses: data.statuses,
      errors: data.errors,
    },
  }
}

async function copyReport() {
  if (!stats.value.total) {
    push('暂无压测数据', 'warning')
    return
  }
  try {
    await navigator.clipboard.writeText(JSON.stringify(reportPayload(), null, 2))
    push('已复制压测报告', 'success')
  } catch {
    push('复制失败，请手动选择文本', 'error')
  }
}

function downloadReport(payload: unknown) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = `loadtest-${stamp}.json`
  link.click()
  URL.revokeObjectURL(href)
}

function exportReport(report?: Report) {
  const data = report?.snapshot ?? stats.value
  if (!data.total) {
    push('暂无压测数据可导出', 'warning')
    return
  }
  downloadReport(reportPayload(report))
  push('已导出压测报告', 'success')
}

function reportTime() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false })
}

function finishRun() {
  const data = snapshot.value
  if (!data || !data.total) return
  reports.value = [
    {
      id: Date.now(),
      at: reportTime(),
      name: targetDraft.value.name || '未命名',
      method: targetMethod.value,
      url: targetUrl.value,
      snapshot: JSON.parse(JSON.stringify(data)) as LoadTestSnapshot,
    },
    ...reports.value,
  ].slice(0, 20)
  push(`压测完成 · 成功率 ${data.successRate.toFixed(1)}%`, data.successRate >= 99 ? 'success' : 'warning')
}

async function toggle() {
  if (busy.value) return
  if (running.value) {
    const result = await loadTestStop()
    if (!result.ok) push('停止压测失败', 'error')
    return
  }
  if (!hasDesktopLoadTest) {
    push('压测引擎需在桌面端应用中运行', 'warning')
    return
  }
  if (!targetUrl.value.trim()) {
    push('请先填写压测目标 URL', 'warning')
    return
  }

  // 压测与单次发送用同一套规则：先替换环境变量，再附加公共请求头
  const base = withVariables({ ...targetDraft.value, url: targetUrl.value, method: targetMethod.value })
  const url = buildUrl(base)
  if (!/^https?:\/\//i.test(url)) {
    push('URL 需以 http:// 或 https:// 开头', 'warning')
    return
  }

  busy.value = true
  const result = await loadTestStart({
    url,
    method: targetMethod.value,
    headers: mergeGlobalHeaders(buildHeaders(base)),
    body: bodyOf(base),
    mode: config.value.mode,
    total: config.value.total,
    duration: config.value.duration,
    concurrency: config.value.concurrency,
    rampSeconds: config.value.rampSeconds,
    interval: config.value.interval,
    timeout: config.value.timeout,
    successRule: config.value.successRule,
  })
  busy.value = false
  if (!result.ok) {
    push(result.error ?? '启动压测失败', 'error')
    return
  }
  snapshot.value = {
    ...EMPTY_SNAPSHOT,
    running: true,
    mode: config.value.mode,
    planned: config.value.mode === 'count' ? config.value.total : config.value.duration,
    concurrency: config.value.concurrency,
  }
  push(`压测已开始 · ${config.value.concurrency} 并发`, 'success')
}

onMounted(async () => {
  offEvent = onLoadTestEvent(payload => {
    const wasRunning = snapshot.value?.running ?? false
    snapshot.value = payload
    if (wasRunning && !payload.running) finishRun()
  })
  const current = await loadTestState()
  if (current) {
    snapshot.value = current
    if (!current.running && current.total > 0 && !reports.value.length) finishRun()
  }
})

onBeforeUnmount(() => {
  offEvent?.()
  offEvent = null
})
</script>

<template>
  <div class="lt-page">
    <div class="lt-subtabs">
      <div class="lt-subtab-group" role="tablist">
        <button
          type="button"
          role="tab"
          class="lt-subtab"
          :class="{ 'is-active': subTab === 'console' }"
          :aria-selected="subTab === 'console'"
          @click="subTab = 'console'"
        >
          压测台
        </button>
        <button
          type="button"
          role="tab"
          class="lt-subtab"
          :class="{ 'is-active': subTab === 'history' }"
          :aria-selected="subTab === 'history'"
          @click="subTab = 'history'"
        >
          历史报告 ({{ reports.length }})
        </button>
      </div>
      <button class="lt-ai-btn" type="button" title="AI 压测建议" @click="push('压测 AI 建议开发中', 'warning')">
        <Sparkles :size="13" :stroke-width="1.8" />
        <span>AI</span>
      </button>
    </div>

    <div v-if="subTab === 'console'" class="lt-body">
      <aside class="lt-side">
        <div class="lt-side-scroll">
          <div class="lt-block">
            <span class="lt-label">场景</span>
            <div class="lt-scenes">
              <button
                v-for="scene in scenes"
                :key="scene.id"
                type="button"
                class="lt-scene"
                :class="{ 'is-active': sceneId === scene.id }"
                @click="applyScene(scene)"
              >
                {{ scene.label }}
              </button>
            </div>
          </div>

          <div class="lt-block">
            <span class="lt-label">请求</span>
            <select v-model="targetKey" class="lt-select" aria-label="选择压测请求">
              <optgroup label="打开的请求">
                <option v-for="item in draftOptions" :key="item.key" :value="item.key">
                  {{ item.label }}
                </option>
              </optgroup>
              <optgroup v-if="savedOptions.length" label="全部接口">
                <option v-for="item in savedOptions" :key="item.key" :value="item.key">
                  {{ item.label }}
                </option>
              </optgroup>
            </select>
            <div class="lt-request">
              <PopoverMenu :items="methodItems" trigger-class="lt-method" align="start" title="请求方法">
                <span class="lt-method-text" :class="'is-' + targetMethod.toLowerCase()">{{ targetMethod }}</span>
                <ChevronDown :size="11" :stroke-width="1.8" />
              </PopoverMenu>
              <input
                v-model="targetUrl"
                class="lt-url"
                spellcheck="false"
                placeholder="https://example.com/api"
                aria-label="压测目标 URL"
              />
            </div>
            <div class="lt-request-meta">
              <span>{{ summary.params }} 参数 · {{ summary.headers }} 请求头 · {{ summary.body }}</span>
              <button class="lt-link" type="button" @click="editRequest">编辑</button>
            </div>
          </div>

          <div class="lt-block">
            <div class="lt-inline-field">
              <span class="lt-label">模式</span>
              <select v-model="config.mode" class="lt-select" aria-label="压测模式">
                <option value="count">按次数</option>
                <option value="duration">按时长</option>
              </select>
            </div>

            <div v-for="field in numberFields" :key="field.key" class="lt-field">
              <span class="lt-label">
                {{ field.label }}
                <CircleHelp v-if="field.hint" class="lt-help" :size="11" :stroke-width="1.7" :title="field.hint" />
              </span>
              <div class="lt-stepper">
                <input
                  v-model.number="config[field.key]"
                  class="lt-stepper-input"
                  type="number"
                  :min="field.min"
                  :max="field.max"
                  :aria-label="field.label"
                  @change="clampField(field)"
                />
                <button class="lt-step" type="button" title="减少" @click="stepField(field, -1)">−</button>
                <button class="lt-step" type="button" title="增加" @click="stepField(field, 1)">+</button>
              </div>
            </div>

            <div class="lt-inline-field is-last">
              <span class="lt-label">成功判定</span>
              <select v-model="config.successRule" class="lt-select" aria-label="成功判定">
                <option value="2xx">HTTP 2xx</option>
                <option value="2xx-3xx">HTTP 2xx-3xx</option>
                <option value="all">任意响应</option>
              </select>
            </div>
          </div>
        </div>

        <button class="lt-start" :class="{ 'is-running': running }" type="button" :disabled="busy" @click="toggle">
          {{ running ? '停止压测' : '开始压测' }}
        </button>
      </aside>

      <section class="lt-main">
        <div class="lt-metrics">
          <div v-for="metric in metrics" :key="metric.label" class="lt-metric">
            <strong class="lt-metric-value" :class="metric.tone ? 'is-' + metric.tone : ''">{{ metric.value }}</strong>
            <span class="lt-metric-label">
              {{ metric.label }}
              <CircleHelp v-if="metric.hint" class="lt-help" :size="11" :stroke-width="1.7" :title="metric.hint" />
            </span>
          </div>
        </div>

        <div class="lt-charts">
          <div class="lt-chart-card">
            <span class="lt-chart-title">RPS</span>
            <div class="lt-chart-canvas">
              <span class="lt-axis is-top">{{ axisText(rpsMax) }}</span>
              <span class="lt-axis is-mid">{{ axisText(rpsMax / 2) }}</span>
              <span class="lt-axis is-bottom">0</span>
              <div class="lt-chart-grid"><span /><span /><span /></div>
              <svg class="lt-chart-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <path
                  v-if="rpsPath"
                  :d="rpsPath"
                  fill="none"
                  stroke="var(--accent)"
                  stroke-width="1.4"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                  vector-effect="non-scaling-stroke"
                />
              </svg>
            </div>
          </div>

          <div class="lt-chart-card">
            <span class="lt-chart-title">平均延迟 ms</span>
            <div class="lt-chart-canvas">
              <span class="lt-axis is-top">{{ axisText(avgMax) }}</span>
              <span class="lt-axis is-mid">{{ axisText(avgMax / 2) }}</span>
              <span class="lt-axis is-bottom">0</span>
              <div class="lt-chart-grid"><span /><span /><span /></div>
              <svg class="lt-chart-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <path
                  v-if="avgPath"
                  :d="avgPath"
                  fill="none"
                  stroke="var(--accent)"
                  stroke-width="1.4"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                  vector-effect="non-scaling-stroke"
                />
              </svg>
            </div>
          </div>
        </div>

        <div class="lt-details">
          <div class="lt-detail">
            <h3>状态码</h3>
            <div v-if="stats.statuses.length" class="lt-status-list">
              <div v-for="item in stats.statuses" :key="item.code" class="lt-status-row">
                <span class="lt-status-code" :class="statusClass(item.code)">
                  {{ item.code === 0 ? '网络错误' : item.code }}
                </span>
                <span class="lt-status-bar"><span :style="{ width: statusWidth(item.count) }" /></span>
                <span class="lt-status-count">{{ item.count }}</span>
              </div>
            </div>
            <p v-else class="lt-detail-empty">运行后显示分布</p>
          </div>

          <div class="lt-detail">
            <h3>错误样例</h3>
            <div v-if="stats.errors.length" class="lt-error-list">
              <div v-for="(item, index) in stats.errors" :key="index" class="lt-error-row">
                <span class="lt-error-code">{{ item.status || 'ERR' }}</span>
                <span class="lt-error-text" :title="item.error">{{ item.error }}</span>
              </div>
            </div>
            <p v-else class="lt-detail-empty">暂无失败请求</p>
          </div>
        </div>

        <div class="lt-actions">
          <button class="lt-copy" type="button" :disabled="!stats.total" @click="copyReport">复制报告</button>
          <button class="lt-export" type="button" @click="exportReport()">导出</button>
        </div>
      </section>
    </div>

    <div v-else class="lt-history">
      <div v-if="!reports.length" class="lt-history-empty">
        <FileClock :size="34" :stroke-width="1.3" />
        <p>暂无历史报告，完成一次压测后自动生成</p>
      </div>
      <div v-else class="lt-report-list">
        <div v-for="report in reports" :key="report.id" class="lt-report">
          <div class="lt-report-main">
            <span class="lt-report-time">{{ report.at }}</span>
            <span class="lt-method-text" :class="'is-' + report.method.toLowerCase()">{{ report.method }}</span>
            <span class="lt-report-url" :title="report.url">{{ report.url }}</span>
          </div>
          <div class="lt-report-stats">
            <span>总请求 {{ report.snapshot.total }}</span>
            <span>成功率 {{ report.snapshot.successRate.toFixed(1) }}%</span>
            <span>avg {{ report.snapshot.avg }} ms</span>
            <span>p99 {{ report.snapshot.p99 }} ms</span>
            <span>RPS {{ report.snapshot.rps }}</span>
          </div>
          <button class="lt-report-export" type="button" @click="exportReport(report)">导出</button>
        </div>
      </div>
    </div>

    <footer class="lt-tip">抓到的请求可以回放到编辑器里再发一次</footer>
  </div>
</template>