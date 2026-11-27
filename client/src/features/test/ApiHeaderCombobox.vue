<script setup lang="ts">
import { Check } from 'lucide-vue-next'
import { computed, nextTick, ref } from 'vue'

const props = withDefaults(defineProps<{
  modelValue: string
  options: string[]
  /** 已存在于表格里的名称（用于标记「已添加」，避免重复插入） */
  used?: string[]
  placeholder?: string
}>(), {
  used: () => [],
  placeholder: '头名称',
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  /** 名称变化时通知父级（表格用它补空行） */
  input: []
}>()

const open = ref(false)
const highlight = ref(0)
const root = ref<HTMLElement>()
const input = ref<HTMLInputElement>()

const filtered = computed(() => {
  const keyword = props.modelValue.trim().toLowerCase()
  const base = keyword
    ? props.options.filter(option => option.toLowerCase().includes(keyword))
    : props.options
  return base.slice(0, 12)
})

function isUsed(option: string): boolean {
  const own = props.modelValue.trim().toLowerCase()
  return props.used.some(name => name.toLowerCase() === option.toLowerCase())
    && option.toLowerCase() !== own
}

function select() {
  const option = filtered.value[highlight.value]
  if (option && !isUsed(option)) choose(option)
}

function choose(option: string) {
  emit('update:modelValue', option)
  emit('input')
  open.value = false
  input.value?.focus()
}

function onInput() {
  emit('input')
  open.value = true
  highlight.value = 0
}

async function openPanel() {
  if (open.value) return
  open.value = true
  highlight.value = Math.max(0, filtered.value.findIndex(option => !isUsed(option)))
  await nextTick()
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    if (!open.value) { void openPanel(); return }
    highlight.value = Math.min(highlight.value + 1, filtered.value.length - 1)
    scrollHighlight()
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlight.value = Math.max(highlight.value - 1, 0)
    scrollHighlight()
    return
  }
  if (event.key === 'Enter') {
    if (open.value && filtered.value.length) {
      event.preventDefault()
      select()
    }
    return
  }
  if (event.key === 'Escape' && open.value) {
    event.preventDefault()
    event.stopPropagation()
    open.value = false
  }
}

function scrollHighlight() {
  void nextTick(() => {
    const panel = root.value?.querySelector('.api-combo-panel')
    panel?.querySelector('.is-highlight')?.scrollIntoView({ block: 'nearest' })
  })
}

function onBlur() {
  // 延迟关闭，避免面板内 mousedown 选中的瞬间输入框先失焦
  window.setTimeout(() => {
    open.value = false
  }, 120)
}
</script>

<template>
  <div ref="root" class="api-combo">
    <input
      ref="input"
      :value="modelValue"
      type="text"
      class="api-cell-input"
      spellcheck="false"
      :placeholder="placeholder"
      :aria-label="placeholder"
      autocomplete="off"
      @input="onInput(); emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @focus="openPanel"
      @click="openPanel"
      @keydown="onKeydown"
      @blur="onBlur"
    />
    <div v-if="open && filtered.length" class="api-combo-panel" role="listbox">
      <button
        v-for="(option, index) in filtered"
        :key="option"
        type="button"
        role="option"
        class="api-combo-option"
        :class="{ 'is-highlight': index === highlight, 'is-used': isUsed(option) }"
        :aria-selected="index === highlight"
        :disabled="isUsed(option)"
        @mousedown.prevent="choose(option)"
        @mousemove="highlight = index"
      >
        <span class="api-combo-name">{{ option }}</span>
        <span v-if="isUsed(option)" class="api-combo-used">已添加</span>
        <Check v-else-if="index === highlight" class="api-combo-check" :size="11" :stroke-width="2" />
      </button>
    </div>
  </div>
</template>
