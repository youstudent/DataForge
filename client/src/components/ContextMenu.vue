<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue'
import type { ContextItem } from './menu'

const props = withDefaults(defineProps<{
  open: boolean
  x: number
  y: number
  items: ContextItem[]
}>(), { x: 0, y: 0 })

const emit = defineEmits<{ close: [] }>()

const panel = ref<HTMLElement>()
const left = ref(0)
const top = ref(0)

function place() {
  const width = panel.value?.offsetWidth ?? 190
  const height = panel.value?.offsetHeight ?? 320
  const margin = 8
  left.value = Math.min(props.x, window.innerWidth - width - margin)
  top.value = Math.min(props.y, window.innerHeight - height - margin)
}

function menuButtons() {
  return Array.from(panel.value?.querySelectorAll<HTMLButtonElement>('.ctx-item:not(:disabled)') ?? [])
}

/** 方向键在可用菜单项之间循环移动焦点 */
function moveFocus(step: number) {
  const list = menuButtons()
  if (!list.length) return
  const current = list.indexOf(document.activeElement as HTMLButtonElement)
  const next = current === -1
    ? (step > 0 ? 0 : list.length - 1)
    : (current + step + list.length) % list.length
  list[next].focus()
}

function onKeydown(event: KeyboardEvent) {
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
    menuButtons()[0]?.focus()
    return
  }
  if (event.key === 'End') {
    event.preventDefault()
    const list = menuButtons()
    list[list.length - 1]?.focus()
    return
  }
  // Tab 保持焦点在菜单内，避免落到弹层背后的页面元素上
  if (event.key === 'Tab') {
    event.preventDefault()
    moveFocus(event.shiftKey ? -1 : 1)
  }
}

async function focusFirst() {
  await nextTick()
  menuButtons()[0]?.focus()
}

watch(() => [props.open, props.x, props.y], async () => {
  if (!props.open) return
  left.value = props.x
  top.value = props.y
  await nextTick()
  place()
  await focusFirst()
})

onMounted(() => {
  if (!props.open) return
  left.value = props.x
  top.value = props.y
  void nextTick(place).then(focusFirst)
})

function run(item: ContextItem) {
  if (item.disabled || item.divider) return
  emit('close')
  item.action?.()
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="ctx-layer"
      @mousedown.self="emit('close')"
      @contextmenu.prevent="emit('close')"
      @keydown.esc.prevent="emit('close')"
      @keydown="onKeydown"
    >
      <div ref="panel" class="ctx-menu" role="menu" :style="{ left: left + 'px', top: top + 'px' }">
        <template v-for="item in items" :key="item.key">
          <div v-if="item.divider" class="ctx-divider" role="separator" />
          <button
            v-else
            class="ctx-item"
            :class="item.tone ? 'is-' + item.tone : ''"
            type="button"
            role="menuitem"
            :disabled="item.disabled"
            @click="run(item)"
          >
            <component :is="item.icon" v-if="item.icon" :size="14" :stroke-width="1.7" class="ctx-icon" />
            <span class="ctx-label">{{ item.label }}</span>
          </button>
        </template>
      </div>
    </div>
  </Teleport>
</template>
