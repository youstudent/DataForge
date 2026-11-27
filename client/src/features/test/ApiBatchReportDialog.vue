<script setup lang="ts">
/**
 * 集合批量运行的汇总报告：总数 / 通过 / 失败 / 耗时 + 每条请求的明细。
 * 报告可复制为 Markdown，方便贴到工单或群里。
 */
import { Check, CircleX, Copy, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { useToast } from '@/composables/useToast'
import { reportMarkdown, summarizeRun, type BatchRun } from './batch'

const open = defineModel<boolean>('open', { required: true })
const props = defineProps<{ run: BatchRun | null }>()

const { push } = useToast()
const summary = computed(() => summarizeRun(props.run))

function copyReport() {
  void navigator.clipboard.writeText(reportMarkdown(props.run))
    .then(() => push('报告已复制为 Markdown', 'success'))
    .catch(() => push('复制失败，请检查剪贴板权限', 'error'))
}

function close() {
  open.value = false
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
        <div class="api-globals api-batch" role="dialog" aria-modal="true" aria-label="批量运行报告">
          <div class="api-globals-head">
            <h2>批量运行报告</h2>
            <p>
              {{ props.run?.folderName ?? '' }} ·
              {{ summary.canceled ? '已取消，以下为已完成的部分' : '按目录顺序依次发送' }}
              · 当前环境的变量与公共请求头均已生效
            </p>
            <button class="api-globals-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </div>

          <div class="api-batch-summary">
            <span class="api-batch-chip">共 {{ summary.total }} 条</span>
            <span class="api-batch-chip is-pass">
              <Check :size="11" :stroke-width="2.2" />通过 {{ summary.passed }}
            </span>
            <span class="api-batch-chip" :class="{ 'is-fail': summary.failed > 0 }">
              <CircleX :size="11" :stroke-width="2.2" />失败 {{ summary.failed }}
            </span>
            <span class="api-batch-chip">耗时 {{ (summary.duration / 1000).toFixed(1) }}s</span>
          </div>

          <div class="api-globals-body api-batch-body">
            <div
              v-for="(item, index) in props.run?.items ?? []"
              :key="item.savedId"
              class="api-batch-row"
              :class="{ 'is-fail': !item.pass }"
            >
              <span class="api-batch-index">{{ index + 1 }}</span>
              <span class="api-request-method" :class="'is-' + item.method.toLowerCase()">{{ item.method }}</span>
              <span class="api-batch-name" :title="item.url">{{ item.name }}</span>
              <span class="api-batch-status" :class="{ 'is-error': Boolean(item.error) || (item.status ?? 0) >= 400 }">
                {{ item.error || item.status || '—' }}
              </span>
              <span class="api-batch-elapsed">{{ item.elapsed }} ms</span>
              <span class="api-batch-assert">
                {{ item.assertions.length
                  ? `断言 ${item.assertions.filter(entry => entry.pass).length}/${item.assertions.length}`
                  : '无断言' }}
              </span>
              <span class="api-batch-verdict" :class="item.pass ? 'is-pass' : 'is-fail'">
                {{ item.pass ? '通过' : '失败' }}
              </span>
            </div>
            <p v-if="!props.run?.items.length" class="api-globals-hint">没有可运行的接口。</p>
          </div>

          <div class="api-globals-foot">
            <span>报告包含每条请求的状态、耗时与断言结果</span>
            <span class="api-history-actions">
              <button class="dlg-btn" type="button" @click="copyReport">
                <Copy :size="11" :stroke-width="1.9" />
                复制报告
              </button>
              <button class="dlg-btn is-primary" type="button" @click="close">完成</button>
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
