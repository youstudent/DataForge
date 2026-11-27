<script setup lang="ts">
import { Copy, Eraser, Play, Square, X } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import {
  dbRedisStreamStart, dbRedisStreamStop, onRedisStream,
  type DbRedisStreamBatch, type DbRedisStreamEvent, type DbRedisStreamMode,
} from './db'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
}>()

const emit = defineEmits<{ close: [] }>()
const { push } = useToast()

/** 单次会话保留的最大行数，超过后丢弃最早的行，避免 MONITOR 打爆内存 */
const MAX_LINES = 600
const MAX_TEXT = 4000

interface StreamLine {
  id: number
  time: string
  kind: 'message' | 'status' | 'log' | 'error'
  channel: string
  text: string
}

const mode = ref<DbRedisStreamMode>('subscribe')
const channelText = ref('')
const running = ref(false)
const lines = ref<StreamLine[]>([])
const dropped = ref(0)
const error = ref('')
const autoScroll = ref(true)
const logEl = ref<HTMLElement>()

let streamId = ''
let unsubscribe: (() => void) | null = null
let seq = 0

const canStart = computed(() => !running.value && Boolean(props.connectionId))

function timeLabel() {
  const date = new Date()
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

function append(rows: StreamLine[]) {
  if (!rows.length) return
  lines.value = [...lines.value, ...rows].slice(-MAX_LINES)
  if (autoScroll.value) void nextTick(scrollToEnd)
}

function scrollToEnd() {
  const element = logEl.value
  if (element) element.scrollTop = element.scrollHeight
}

function clip(text: string) {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '…（已截断）' : text
}

function lineOf(event: DbRedisStreamEvent): StreamLine {
  seq += 1
  const base = { id: seq, time: timeLabel() }
  if (event.kind === 'message') {
    const channel = event.pattern ? `${event.channel}（${event.pattern}）` : event.channel ?? ''
    const payload = typeof event.payload === 'string' ? event.payload : JSON.stringify(event.payload)
    return { ...base, kind: 'message', channel, text: clip(payload ?? '') }
  }
  if (event.kind === 'log') {
    return { ...base, kind: 'log', channel: 'MONITOR', text: clip(event.text ?? '') }
  }
  if (event.kind === 'error') {
    return { ...base, kind: 'error', channel: '', text: clip(event.text ?? '未知错误') }
  }
  return { ...base, kind: 'status', channel: '', text: clip(event.text ?? '') }
}

function onBatch(batch: DbRedisStreamBatch) {
  if (!batch || batch.streamId !== streamId) return
  if (batch.type === 'closed') {
    append([lineOf({ kind: 'status', text: batch.reason ?? '实时流已关闭' })])
    cleanup()
    running.value = false
    return
  }
  if (batch.dropped) dropped.value += batch.dropped
  append((batch.events ?? []).map(lineOf))
}

function cleanup() {
  unsubscribe?.()
  unsubscribe = null
}

async function start() {
  if (running.value) return
  error.value = ''
  const channels = channelText.value.split(/[\s,]+/).map(item => item.trim()).filter(Boolean)
  if (mode.value !== 'monitor' && !channels.length) {
    error.value = '请填写至少一个频道名'
    return
  }
  seq += 1
  streamId = `redis-stream-${Date.now()}-${seq}`
  unsubscribe = onRedisStream(onBatch)
  running.value = true
  const result = await dbRedisStreamStart({
    connectionId: props.connectionId,
    streamId,
    mode: mode.value,
    channels,
  })
  if (!result.ok) {
    cleanup()
    running.value = false
    error.value = result.error ?? '开启实时流失败'
    return
  }
  append([lineOf({ kind: 'status', text: result.message ?? '已开启实时流' })])
  push(result.message ?? '已开启实时流', 'success')
}

async function stop() {
  const id = streamId
  const wasRunning = running.value
  cleanup()
  running.value = false
  if (!id) return
  await dbRedisStreamStop(id)
  if (wasRunning) append([lineOf({ kind: 'status', text: '已停止接收' })])
}

function clear() {
  lines.value = []
  dropped.value = 0
}

async function copyLog() {
  if (!lines.value.length) {
    push('当前没有可复制的日志', 'error')
    return
  }
  const text = lines.value
    .map(line => `${line.time} ${line.channel ? `[${line.channel}] ` : ''}${line.text}`)
    .join('\n')
  try {
    await navigator.clipboard.writeText(text)
    push('已复制实时流日志', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function close() {
  void stop()
  emit('close')
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && props.open) close()
}

watch(() => props.open, value => {
  if (value) {
    window.addEventListener('keydown', onKeydown)
    return
  }
  window.removeEventListener('keydown', onKeydown)
  void stop()
}, { immediate: true })

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  void stop()
})
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="close">
        <div class="info-dlg is-redis-stream" role="dialog" aria-modal="true" aria-label="Redis 实时流">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">实时流</span>
              <span class="dlg-subtitle">{{ database }} · 只读</span>
            </div>
            <button class="dlg-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.8" />
            </button>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <div class="redis-stream-modes" role="group" aria-label="实时流模式">
              <button
                class="dlg-btn redis-key-view-toggle"
                :class="{ 'is-primary': mode === 'subscribe' }"
                type="button"
                :disabled="running"
                @click="mode = 'subscribe'"
              >订阅频道</button>
              <button
                class="dlg-btn redis-key-view-toggle"
                :class="{ 'is-primary': mode === 'psubscribe' }"
                type="button"
                :disabled="running"
                @click="mode = 'psubscribe'"
              >模式订阅</button>
              <button
                class="dlg-btn redis-key-view-toggle"
                :class="{ 'is-primary': mode === 'monitor' }"
                type="button"
                :disabled="running"
                @click="mode = 'monitor'"
              >MONITOR</button>
              <span v-if="running" class="redis-stream-live">
                <span class="status-dot" /> 接收中
              </span>
            </div>

            <div v-if="mode !== 'monitor'" class="redis-edit-row">
              <input
                v-model="channelText"
                class="redis-edit-input"
                type="text"
                spellcheck="false"
                :placeholder="mode === 'psubscribe' ? '模式，如 news.*（逗号分隔）' : '频道名，如 order.created（逗号分隔）'"
                :disabled="running"
                @keydown.enter.prevent="start"
              >
              <button class="dlg-btn is-primary" type="button" :disabled="!canStart" @click="start">
                <Play :size="12" :stroke-width="1.8" />
                开始
              </button>
            </div>
            <div v-else class="redis-edit-row">
              <span class="dlg-hint">MONITOR 会回显该实例收到的全部命令，输出量可能很大，仅在排查问题时短时开启。</span>
              <button class="dlg-btn is-primary" type="button" :disabled="!canStart" @click="start">
                <Play :size="12" :stroke-width="1.8" />
                开始
              </button>
            </div>

            <p v-if="error" class="dlg-warning">{{ error }}</p>

            <div class="redis-stream-tools">
              <span class="dlg-hint">
                {{ lines.length }} 行{{ dropped ? ` · 因积压丢弃 ${dropped} 条` : '' }}
              </span>
              <label class="redis-stream-check">
                <input v-model="autoScroll" type="checkbox">
                自动滚动
              </label>
              <button class="dlg-btn" type="button" :disabled="!running" @click="stop">
                <Square :size="11" :stroke-width="2" />
                停止
              </button>
              <button class="dlg-btn" type="button" @click="clear">
                <Eraser :size="12" :stroke-width="1.8" />
                清空
              </button>
              <button class="dlg-btn" type="button" @click="copyLog">
                <Copy :size="12" :stroke-width="1.8" />
                复制
              </button>
            </div>

            <div ref="logEl" class="redis-stream-log" role="log" aria-live="polite">
              <p v-if="!lines.length" class="redis-key-empty">
                选择模式后点击「开始」；订阅/监控期间写入的数据不会回传，仅展示服务端推送。
              </p>
              <div v-for="line in lines" :key="line.id" class="redis-stream-line" :class="'is-' + line.kind">
                <span class="redis-stream-time">{{ line.time }}</span>
                <span v-if="line.channel" class="redis-stream-channel">{{ line.channel }}</span>
                <span class="redis-stream-text">{{ line.text }}</span>
              </div>
            </div>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">SUBSCRIBE / PSUBSCRIBE / MONITOR 均为只读命令，由主进程独立连接执行</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" @click="close">关闭</button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
