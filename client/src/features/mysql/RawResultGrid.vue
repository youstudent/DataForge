<script setup lang="ts">
import { ArrowUpDown, ChevronDown, ChevronUp } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { DbColumn } from './db'
import type { RawResult } from './workspace'

const props = withDefaults(defineProps<{
  result: RawResult
  selectedIndex: number
  offset?: number
  sortable?: boolean
  sort?: Array<{ column: string; direction: 'asc' | 'desc' }> | null
  keyword?: string
}>(), { offset: 0, sortable: false, sort: null, keyword: '' })

const emit = defineEmits<{ select: [index: number]; sort: [column: string] }>()

const ROW_HEIGHT = 32
const OVERSCAN = 6

const viewport = ref<HTMLElement>()
const scrollTop = ref(0)
const viewportHeight = ref(360)

const total = computed(() => props.result.rows.length)
const start = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN))
const visibleCount = computed(() => Math.ceil(viewportHeight.value / ROW_HEIGHT) + OVERSCAN * 2)
const end = computed(() => Math.min(total.value, start.value + visibleCount.value))
const windowRows = computed(() => props.result.rows.slice(start.value, end.value))

const gridStyle = computed(() => ({
  gridTemplateColumns: `36px repeat(${Math.max(props.result.columns.length, 1)}, minmax(140px, 1fr))`,
}))

const NUMERIC = new Set(['INT', 'BIGINT', 'TINYINT', 'SMALLINT', 'MEDIUMINT', 'DECIMAL', 'FLOAT', 'DOUBLE', 'BIT'])

function isNumeric(column: DbColumn) {
  return NUMERIC.has(column.type.toUpperCase())
}

function sortIcon(column: DbColumn) {
  const match = props.sort?.find(order => order.column === column.name)
  if (!match) return ArrowUpDown
  return match.direction === 'asc' ? ChevronUp : ChevronDown
}

function onScroll(event: Event) {
  scrollTop.value = (event.target as HTMLElement).scrollTop
}

/** 把单元格文本按关键字切成普通片段与命中片段，供模板高亮 */
const segmentsCache = computed(() => {
  const needle = props.keyword.trim().toLowerCase()
  return (value: string) => {
    if (!needle) return [{ text: value, hit: false }]
    const lower = value.toLowerCase()
    const parts: Array<{ text: string; hit: boolean }> = []
    let cursor = 0
    while (cursor < value.length) {
      const found = lower.indexOf(needle, cursor)
      if (found === -1) break
      if (found > cursor) parts.push({ text: value.slice(cursor, found), hit: false })
      parts.push({ text: value.slice(found, found + needle.length), hit: true })
      cursor = found + needle.length
    }
    if (cursor < value.length) parts.push({ text: value.slice(cursor), hit: false })
    return parts
  }
})

let observer: ResizeObserver | null = null

onMounted(() => {
  if (!viewport.value) return
  viewportHeight.value = viewport.value.clientHeight
  observer = new ResizeObserver(() => {
    if (viewport.value) viewportHeight.value = viewport.value.clientHeight
  })
  observer.observe(viewport.value)
})

onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div class="vgrid">
    <div class="vgrid-head" :style="gridStyle" role="row">
      <div class="cell is-gutter" role="columnheader">#</div>
      <div
        v-for="(column, columnIndex) in result.columns"
        :key="column.name + '-' + columnIndex"
        class="cell"
        :class="{ 'is-right': isNumeric(column), 'is-sortable': sortable }"
        role="columnheader"
        :title="`${column.name} · ${column.type}${sortable ? ' · 点击排序' : ''}`"
        @click="sortable && emit('sort', column.name)"
      >
        <span class="raw-col">{{ column.name }}</span>
        <component
          :is="sortIcon(column)"
          v-if="sortable"
          :size="10"
          :stroke-width="2"
          class="sort-icon"
          :class="{ 'is-active': sort?.some(order => order.column === column.name) }"
        />
      </div>
    </div>

    <div ref="viewport" class="vgrid-viewport" @scroll="onScroll">
      <div v-if="!total && keyword.trim()" class="vgrid-empty" role="status">没有匹配“{{ keyword.trim() }}”的行</div>
      <div class="vgrid-canvas" :style="{ height: total * 32 + 'px' }">
        <div class="vgrid-window" :style="{ transform: `translateY(${start * 32}px)` }">
          <div
            v-for="(row, index) in windowRows"
            :key="start + index"
            class="grid-row is-data"
            :class="{ 'is-selected': start + index === selectedIndex }"
            :style="gridStyle"
            role="row"
            :aria-selected="start + index === selectedIndex"
            @click="emit('select', start + index)"
          >
            <div class="cell is-gutter" role="cell">
              <span class="cell-index">{{ start + index + offset + 1 }}</span>
            </div>
            <div
              v-for="(column, columnIndex) in result.columns"
              :key="column.name + '-' + columnIndex"
              class="cell"
              :class="{ 'is-right': isNumeric(column) }"
              role="cell"
            >
              <span v-if="row[columnIndex] === null" class="raw-null">NULL</span>
              <span v-else class="raw-value" :class="{ 'is-num': isNumeric(column) }">
                <template v-for="(part, partIndex) in segmentsCache(String(row[columnIndex]))" :key="partIndex">
                  <mark v-if="part.hit" class="raw-hit">{{ part.text }}</mark>
                  <template v-else>{{ part.text }}</template>
                </template>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
