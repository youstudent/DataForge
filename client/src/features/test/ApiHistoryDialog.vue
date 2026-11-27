<script setup lang="ts">
import { Clock, Trash2, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { apiHistory, clearHistory, removeHistoryEntry, type ApiHistoryEntry } from './history'
import { formatSize, statusTone } from './request'

const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ reuse: [entry: ApiHistoryEntry] }>()

const entries = computed(() => apiHistory.value)

function tone(entry: ApiHistoryEntry) {
  if (entry.error) return 'error'
  return statusTone(entry.status)
}

function timeText(at: number): string {
  const date = new Date(at)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  const time = date.toLocaleTimeString('zh-CN', { hour12: false })
  return sameDay ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`
}

function close() {
  open.value = false
}

function reuse(entry: ApiHistoryEntry) {
  emit('reuse', entry)
  close()
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value || event.key !== 'Escape') return
  event.preventDefault()
  close()
}

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="api-globals-scrim" @mousedown.self="close">
        <div class="api-globals api-history" role="dialog" aria-modal="true" aria-label="请求历史">
          <div class="api-globals-head">
            <h2>请求历史</h2>
            <p>最近 {{ entries.length }} 条发送记录，点任意一条即可把当时的方法、参数、请求头和请求体恢复成新的临时请求。</p>
            <button class="api-globals-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </div>

          <div class="api-globals-body api-history-body">
            <div v-if="!entries.length" class="api-history-empty">
              <Clock :size="28" :stroke-width="1.2" />
              <p>还没有发送记录</p>
              <span>发送一次请求后，这里会保留最近 20 条</span>
            </div>

            <div
              v-for="entry in entries"
              :key="entry.id"
              class="api-history-item"
              role="button"
              tabindex="0"
              :title="`${entry.method} ${entry.url}`"
              @click="reuse(entry)"
              @keydown.enter.prevent="reuse(entry)"
            >
              <span class="api-request-method" :class="'is-' + entry.method.toLowerCase()">{{ entry.method }}</span>
              <span class="api-history-main">
                <span class="api-history-name">{{ entry.name }}</span>
                <span class="api-history-url">{{ entry.url }}</span>
              </span>
              <span class="api-history-meta">
                <span v-if="entry.error" class="api-history-status" :class="'is-' + tone(entry)">失败</span>
                <span v-else class="api-history-status" :class="'is-' + tone(entry)">{{ entry.status }}</span>
                <span class="api-history-size">{{ entry.error ? entry.error : `${entry.elapsed} ms · ${formatSize(entry.size)}` }}</span>
              </span>
              <span class="api-history-time">{{ timeText(entry.at) }}</span>
              <button
                class="api-history-remove"
                type="button"
                title="删除这条记录"
                @click.stop="removeHistoryEntry(entry.id)"
              >
                <X :size="11" :stroke-width="1.8" />
              </button>
            </div>
          </div>

          <div class="api-globals-foot">
            <span>只记录发送结果与请求配置，不保存响应体；最多 20 条</span>
            <span class="api-history-actions">
              <button v-if="entries.length" class="dlg-btn" type="button" @click="clearHistory">
                <Trash2 :size="12" :stroke-width="1.8" />
                清空历史
              </button>
              <button class="dlg-btn is-primary" type="button" @click="close">完成</button>
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
