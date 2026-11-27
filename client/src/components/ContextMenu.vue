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

watch(() => [props.open, props.x, props.y], async () => {
  if (!props.open) return
  left.value = props.x
  top.value = props.y
  await nextTick()
  place()
})

onMounted(() => {
  if (!props.open) return
  left.value = props.x
  top.value = props.y
  void nextTick(place)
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
      @keydown.esc="emit('close')"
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
