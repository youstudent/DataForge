<script setup lang="ts">
/**
 * 响应体的 JSON 树形视图：节点可逐层折叠/展开，超长内容按行数截断。
 * 只负责渲染，展开/折叠全部由父组件通过 ref 调用。
 */
import { ChevronRight } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  value: unknown
  /** 默认展开到第几层，更深的节点初始为折叠 */
  defaultDepth?: number
  /** 搜索关键字：只保留命中的分支并强制展开 */
  keyword?: string
}>(), { defaultDepth: 2, keyword: '' })

type ValueType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

interface Row {
  path: string
  depth: number
  label: string
  container: boolean
  type: ValueType
  text: string
  count: number
  expanded: boolean
}

/** 单次最多渲染的行数，避免超大响应卡住界面 */
const MAX_ROWS = 4000

const collapsed = ref<Set<string>>(new Set())

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null
}

function typeOf(value: unknown): ValueType {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  if (typeof value === 'object') return 'object'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return 'string'
}

function entriesOf(value: unknown): [string, unknown][] {
  if (Array.isArray(value)) return value.map((item, index) => [String(index), item])
  if (value && typeof value === 'object') return Object.entries(value as Record<string, unknown>)
  return []
}

function formatValue(value: unknown, type: ValueType): string {
  if (type === 'null') return 'null'
  if (type === 'string') return JSON.stringify(String(value))
  return String(value)
}

/** 节点路径：键名用 JSON 字符串包裹，避免键里含分隔符时两个节点撞成同一条路径 */
function childPath(path: string, key: string): string {
  const segment = `[${JSON.stringify(key)}]`
  return path ? path + segment : segment
}

/** 按默认展开深度初始化折叠状态 */
function resetCollapsed() {
  const next = new Set<string>()
  const walk = (node: unknown, path: string, depth: number) => {
    if (!isContainer(node)) return
    if (depth >= props.defaultDepth) {
      next.add(path)
      return
    }
    for (const [key, child] of entriesOf(node)) walk(child, childPath(path, key), depth + 1)
  }
  walk(props.value, '', 0)
  collapsed.value = next
}

resetCollapsed()
watch(() => props.value, resetCollapsed)

const keyword = computed(() => props.keyword.trim().toLowerCase())

const rows = computed<Row[]>(() => {
  const term = keyword.value
  const out: Row[] = []

  /** 返回该节点或其子树是否命中；搜索时只保留命中分支并强制展开 */
  const walk = (node: unknown, label: string, path: string, depth: number, target: Row[]): boolean => {
    if (target.length >= MAX_ROWS) return false
    const container = isContainer(node)
    const type = typeOf(node)
    const text = container ? '' : formatValue(node, type)

    if (!container) {
      const matched = !term || label.toLowerCase().includes(term) || text.toLowerCase().includes(term)
      if (!matched) return false
      target.push({ path, depth, label, container: false, type, text, count: 0, expanded: false })
      return true
    }

    const children: Row[] = []
    const expanded = term ? true : !collapsed.value.has(path)
    let childMatched = false
    if (expanded) {
      for (const [key, child] of entriesOf(node)) {
        if (walk(child, key, childPath(path, key), depth + 1, children)) childMatched = true
        if (children.length >= MAX_ROWS) break
      }
    }
    const selfMatched = term ? label.toLowerCase().includes(term) : true
    if (term && !selfMatched && !childMatched) return false

    target.push({
      path,
      depth,
      label,
      container: true,
      type,
      text: '',
      count: entriesOf(node).length,
      expanded,
    })
    target.push(...children)
    return true
  }

  walk(props.value, '', '', 0, out)
  return out.slice(0, MAX_ROWS)
})

const truncated = computed(() => rows.value.length >= MAX_ROWS)

const searching = computed(() => Boolean(keyword.value))

function toggle(row: Row) {
  // 搜索模式下所有命中分支强制展开，此时点击折叠没有意义
  if (!row.container || searching.value) return
  const next = new Set(collapsed.value)
  if (next.has(row.path)) next.delete(row.path)
  else next.add(row.path)
  collapsed.value = next
}

function expandAll() {
  collapsed.value = new Set()
}

function collapseAll() {
  const next = new Set<string>()
  const walk = (node: unknown, path: string) => {
    if (!isContainer(node) || next.size >= MAX_ROWS) return
    next.add(path)
    for (const [key, child] of entriesOf(node)) walk(child, childPath(path, key))
  }
  walk(props.value, '')
  collapsed.value = next
}

defineExpose({ expandAll, collapseAll })
</script>

<template>
  <div class="api-json-tree">
    <div
      v-for="row in rows"
      :key="row.path || 'root'"
      class="api-json-row"
      :class="{ 'is-container': row.container && !searching }"
      :style="{ paddingLeft: `${20 + row.depth * 14}px` }"
      @click="toggle(row)"
    >
      <span v-if="row.container && searching" class="api-json-toggle is-empty"></span>
      <button
        v-else-if="row.container"
        class="api-json-toggle"
        type="button"
        :class="{ 'is-open': row.expanded }"
        :title="row.expanded ? '折叠' : '展开'"
        :aria-label="row.expanded ? '折叠该节点' : '展开该节点'"
        :aria-expanded="row.expanded"
        @click.stop="toggle(row)"
      >
        <ChevronRight :size="11" :stroke-width="2" />
      </button>
      <span v-else class="api-json-toggle is-empty"></span>

      <span v-if="row.label" class="api-json-key">{{ row.label }}</span>
      <span v-if="row.label" class="api-json-colon">:</span>

      <template v-if="row.container">
        <span class="api-json-brace">{{ row.type === 'array' ? (row.expanded ? '[' : '[…]') : (row.expanded ? '{' : '{…}') }}</span>
        <span class="api-json-count">{{ row.count }} 项</span>
      </template>
      <span v-else class="api-json-value" :class="'is-' + row.type">{{ row.text }}</span>
    </div>
    <p v-if="keyword && !rows.length" class="api-json-empty">没有匹配的字段</p>
    <p v-if="truncated" class="api-json-truncated">内容过大，仅显示前 {{ MAX_ROWS }} 行，完整内容请切换到「原文」查看</p>
  </div>
</template>
