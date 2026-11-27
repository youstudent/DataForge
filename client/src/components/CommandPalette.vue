<script setup lang="ts">
import { ChevronRight, Search } from 'lucide-vue-next'
import { computed, nextTick, ref, watch } from 'vue'
import type { CommandItem } from './menu'

const props = defineProps<{ items: CommandItem[] }>()
const open = defineModel<boolean>('open', { required: true })

const keyword = ref('')
const cursor = ref(0)
const input = ref<HTMLInputElement>()

const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return props.items
  return props.items.filter(item =>
    `${item.label} ${item.hint ?? ''} ${item.group}`.toLowerCase().includes(query),
  )
})

watch(open, async value => {
  if (!value) return
  keyword.value = ''
  cursor.value = 0
  await nextTick()
  input.value?.focus()
})

watch(filtered, () => { cursor.value = 0 })

function move(step: number) {
  const total = filtered.value.length
  if (!total) return
  cursor.value = (cursor.value + step + total) % total
}

function accept(item?: CommandItem) {
  const target = item ?? filtered.value[cursor.value]
  if (!target) return
  open.value = false
  target.action()
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="palette-scrim" @mousedown.self="open = false">
        <div class="palette" role="dialog" aria-label="全局搜索">
          <div class="palette-input-row">
            <Search :size="14" :stroke-width="1.8" />
            <input
              ref="input"
              v-model="keyword"
              placeholder="搜索表、标签或命令"
              aria-label="搜索表、标签或命令"
              @keydown.down.prevent="move(1)"
              @keydown.up.prevent="move(-1)"
              @keydown.enter.prevent="accept()"
              @keydown.esc.prevent="open = false"
            />
            <kbd class="kbd">ESC</kbd>
          </div>
          <div class="palette-list">
            <button
              v-for="(item, index) in filtered"
              :key="item.id"
              type="button"
              class="palette-item"
              :class="{ 'is-cursor': index === cursor }"
              @mouseenter="cursor = index"
              @click="accept(item)"
            >
              <span class="palette-group">{{ item.group }}</span>
              <span class="palette-label">{{ item.label }}</span>
              <span v-if="item.hint" class="palette-hint">{{ item.hint }}</span>
              <ChevronRight :size="12" :stroke-width="1.8" class="palette-go" />
            </button>
            <p v-if="!filtered.length" class="palette-empty">没有匹配的对象或命令</p>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
