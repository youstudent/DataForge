<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { MenuItem } from './menu'

const props = withDefaults(defineProps<{
  items: MenuItem[]
  align?: 'start' | 'end' | 'right'
  triggerClass?: string
  /** 追加到面板上的类名，用于个别菜单加宽（.popmenu-panel.is-wide） */
  panelClass?: string
  title?: string
  ariaLabel?: string
}>(), { align: 'end', triggerClass: 'icon-btn-24', panelClass: '' })

const open = ref(false)
const root = ref<HTMLElement>()

function toggle() {
  open.value = !open.value
}

function choose(item: MenuItem) {
  if (item.disabled) return
  open.value = false
  item.action?.()
}

function onPointerDown(event: MouseEvent) {
  if (!open.value) return
  if (root.value && !root.value.contains(event.target as Node)) open.value = false
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') open.value = false
}

onMounted(() => {
  document.addEventListener('mousedown', onPointerDown)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onPointerDown)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div ref="root" class="popmenu">
    <button
      type="button"
      :class="props.triggerClass"
      :title="props.title"
      :aria-label="props.ariaLabel ?? props.title"
      :aria-expanded="open"
      aria-haspopup="menu"
      @click.stop="toggle"
    >
      <slot />
    </button>

    <div v-if="open" class="popmenu-panel" :class="['is-' + props.align, props.panelClass]" role="menu">
      <button
        v-for="item in props.items"
        :key="item.label"
        type="button"
        role="menuitem"
        class="popmenu-item"
        :class="{ 'is-danger': item.danger }"
        :disabled="item.disabled"
        @click.stop="choose(item)"
      >
        <span class="popmenu-label">{{ item.label }}</span>
        <span v-if="item.hint" class="popmenu-hint">{{ item.hint }}</span>
      </button>
    </div>
  </div>
</template>
