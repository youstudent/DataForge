<script setup lang="ts">
/**
 * 下拉菜单：键盘可达性与右键菜单保持一致（方向键 / Home / End / Tab 循环），
 * 关闭后焦点回到触发按钮，避免键盘用户丢失位置。
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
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
const trigger = ref<HTMLButtonElement>()
const panel = ref<HTMLElement>()

function toggle() {
  open.value = !open.value
}

function close(restoreFocus = false) {
  if (!open.value) return
  open.value = false
  if (restoreFocus) trigger.value?.focus()
}

function choose(item: MenuItem) {
  if (item.disabled) return
  close(true)
  item.action?.()
}

function onPointerDown(event: MouseEvent) {
  if (!open.value) return
  if (root.value && !root.value.contains(event.target as Node)) close()
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close(true)
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveFocus(1)
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveFocus(-1)
    return
  }
  if (event.key === 'Home') {
    event.preventDefault()
    menuItems()[0]?.focus()
    return
  }
  if (event.key === 'End') {
    event.preventDefault()
    const list = menuItems()
    list[list.length - 1]?.focus()
  }
}

function menuItems() {
  return Array.from(panel.value?.querySelectorAll<HTMLButtonElement>('.popmenu-item:not(:disabled)') ?? [])
}

/** 方向键在可用菜单项之间循环，焦点不在菜单内时从首项开始 */
function moveFocus(step: number) {
  const list = menuItems()
  if (!list.length) return
  const current = list.indexOf(document.activeElement as HTMLButtonElement)
  const next = current === -1
    ? (step > 0 ? 0 : list.length - 1)
    : (current + step + list.length) % list.length
  list[next].focus()
}

/** 展开后把焦点送进菜单，Tab / Shift+Tab 也只在菜单项间移动 */
function onItemKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab') return
  event.preventDefault()
  moveFocus(event.shiftKey ? -1 : 1)
}

watch(open, async value => {
  if (!value) return
  await nextTick()
  menuItems()[0]?.focus()
})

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
      ref="trigger"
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

    <div
      v-if="open"
      ref="panel"
      class="popmenu-panel"
      :class="['is-' + props.align, props.panelClass]"
      role="menu"
      @keydown="onItemKeydown"
    >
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
