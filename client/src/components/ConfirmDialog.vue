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

function close() {
  open.value = false
  emit('cancel')
}

function confirm() {
  open.value = false
  emit('confirm')
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  }
}

watch(open, async value => {
  if (!value) return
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
        <div class="confirm" role="alertdialog" aria-modal="true" :aria-label="props.title">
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
