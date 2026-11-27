<script setup lang="ts">
import { Info, TriangleAlert, X } from 'lucide-vue-next'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const open = defineModel<boolean>('open', { required: true })

const props = withDefaults(defineProps<{
  title: string
  description: string
  detail?: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'default' | 'danger'
}>(), { detail: '', confirmLabel: '确认执行', cancelLabel: '取消', tone: 'danger' })

const emit = defineEmits<{ confirm: []; cancel: [] }>()

const confirmButton = ref<HTMLButtonElement>()
const dialog = ref<HTMLElement>()
/** 打开前的焦点位置，关闭后还原，键盘用户不会丢失上下文 */
let lastFocused: HTMLElement | null = null

function close() {
  open.value = false
  emit('cancel')
}

function confirm() {
  open.value = false
  emit('confirm')
}

function focusables() {
  return Array.from(dialog.value?.querySelectorAll<HTMLElement>(
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  ) ?? [])
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    return
  }
  // Tab 在弹框内循环，避免焦点跑到背后的页面上
  if (event.key === 'Tab') {
    const list = focusables()
    if (!list.length) return
    const first = list[0]
    const last = list[list.length - 1]
    const active = document.activeElement as HTMLElement | null
    const inside = Boolean(active && dialog.value?.contains(active))
    if (event.shiftKey && (!inside || active === first)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (!inside || active === last)) {
      event.preventDefault()
      first.focus()
    }
  }
}

watch(open, async value => {
  if (!value) {
    lastFocused?.focus?.()
    lastFocused = null
    return
  }
  lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  await new Promise(resolve => window.setTimeout(resolve, 20))
  confirmButton.value?.focus()
})

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="confirm-scrim" @mousedown.self="close">
        <div ref="dialog" class="confirm" role="alertdialog" aria-modal="true" :aria-label="props.title">
          <button class="confirm-close" type="button" title="关闭" aria-label="关闭" @click="close">
            <X :size="12" :stroke-width="1.9" />
          </button>
          <div class="confirm-head">
            <span class="confirm-icon" :class="props.tone === 'danger' ? 'is-danger' : 'is-info'">
              <TriangleAlert v-if="props.tone === 'danger'" :size="15" :stroke-width="1.8" />
              <Info v-else :size="15" :stroke-width="1.8" />
            </span>
            <div class="confirm-text">
              <h2>{{ props.title }}</h2>
              <p>{{ props.description }}</p>
            </div>
          </div>

          <pre v-if="props.detail" class="confirm-detail">{{ props.detail }}</pre>

          <div class="confirm-actions">
            <button class="dlg-btn" type="button" @click="close">{{ props.cancelLabel }}</button>
            <button
              ref="confirmButton"
              class="dlg-btn"
              :class="props.tone === 'danger' ? 'is-danger' : 'is-primary'"
              type="button"
              @click="confirm"
            >{{ props.confirmLabel }}</button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
