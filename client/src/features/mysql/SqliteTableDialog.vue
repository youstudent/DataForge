<script setup lang="ts">
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import {
  dbSqliteDesignApply,
  dbSqliteDesignPreview,
  dbTableStructure,
  type DbSqliteDesignPayload,
} from './db'

const props = withDefaults(defineProps<{
  connectionId: string
  database: string
  table?: string
  isNew?: boolean
}>(), { table: '', isNew: false })

const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ applied: [payload: { table: string; renamed: boolean; isNew: boolean }] }>()
const { push } = useToast()

interface EditableColumn {
  key: string
  originalName: string | null
  name: string
  type: string
  notNull: boolean
  primaryKey: boolean
  autoIncrement: boolean
  unique: boolean
  defaultValue: string
}

/** SQLite 常用类型；输入框也允许手写 VARCHAR(255) 等 */
const TYPE_SUGGESTIONS = [
  'INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'BOOLEAN',
  'DATE', 'DATETIME', 'VARCHAR(255)', 'DECIMAL(10,2)',
]
const MAX_COLUMNS = 200

const tableName = ref('')
const rows = ref<EditableColumn[]>([])
const loading = ref(false)
const loadFailed = ref(false)
const busy = ref(false)
const errorText = ref('')
const warnings = ref<string[]>([])
const previewSql = ref('')
const previewing = ref(false)
const rebuild = ref(false)

let seq = 0
let previewTimer: ReturnType<typeof setTimeout> | null = null

const isNew = computed(() => Boolean(props.isNew))

/** 表单快照：只收集会影响 DDL 的字段，忽略临时 key */
function formSnapshot() {
  return JSON.stringify({
    table: tableName.value.trim(),
    columns: rows.value.map(row => [
      row.originalName, row.name.trim(), row.type.trim(),
      row.notNull, row.primaryKey, row.autoIncrement, row.unique, row.defaultValue,
    ]),
  })
}

const baselineSnapshot = ref('')
/** 新建表始终可执行；编辑已有表需要先产生实际修改 */
const dirty = computed(() => (
  isNew.value || (baselineSnapshot.value !== '' && formSnapshot() !== baselineSnapshot.value)
))

const canAutoIncrement = computed(() => {
  const pk = rows.value.filter(row => row.primaryKey)
  return pk.length === 1 && /^integer$/i.test(pk[0].type.trim())
})

function newKey() {
  seq += 1
  return 'sqlite-col-' + seq
}

function emptyRow(overrides: Partial<EditableColumn> = {}): EditableColumn {
  return {
    key: newKey(),
    originalName: null,
    name: '',
    type: 'TEXT',
    notNull: false,
    primaryKey: false,
    autoIncrement: false,
    unique: false,
    defaultValue: '',
    ...overrides,
  }
}

function close() {
  if (busy.value) return
  open.value = false
}

async function load() {
  loading.value = true
  loadFailed.value = false
  errorText.value = ''
  warnings.value = []
  previewSql.value = ''
  rebuild.value = false
  tableName.value = props.table
  baselineSnapshot.value = ''

  if (isNew.value) {
    rows.value = [
      emptyRow({ name: 'id', type: 'INTEGER', notNull: true, primaryKey: true, autoIncrement: true }),
      emptyRow({ name: 'name', type: 'TEXT' }),
      emptyRow({ name: 'created_at', type: 'TEXT', defaultValue: 'CURRENT_TIMESTAMP' }),
    ]
    loading.value = false
    await refreshPreview()
    return
  }

  const result = await dbTableStructure(props.connectionId, props.database, props.table)
  loading.value = false
  if (!result.ok || !result.structure) {
    loadFailed.value = true
    errorText.value = result.error ?? '读取表结构失败'
    return
  }

  const structure = result.structure
  const primary = new Set(
    structure.indexes.find(index => index.primary)?.columns.map(column => column.name) ?? [],
  )
  // 只有约束自动索引（没有独立 DDL）才能用列级 UNIQUE 表达，显式唯一索引会被原样重放
  const uniqueSingle = new Set(
    structure.indexes
      .filter(index => index.unique && !index.primary && index.columns.length === 1 && !index.sql)
      .map(index => index.columns[0].name),
  )

  rows.value = structure.columns
    .filter(column => !column.generated)
    .map(column => ({
      key: newKey(),
      originalName: column.name,
      name: column.name,
      type: column.columnType || column.dataType.toUpperCase() || 'TEXT',
      notNull: !column.nullable || column.autoIncrement,
      primaryKey: primary.has(column.name),
      autoIncrement: column.autoIncrement,
      unique: uniqueSingle.has(column.name),
      defaultValue: column.defaultValue === null || column.defaultValue === undefined
        ? ''
        : String(column.defaultValue),
    }))

  // 记录基线；编辑模式下未修改前不生成 SQL
  baselineSnapshot.value = formSnapshot()
  await refreshPreview()
}

function addColumn() {
  if (rows.value.length >= MAX_COLUMNS) {
    push(`单表最多 ${MAX_COLUMNS} 个字段`, 'warning')
    return
  }
  rows.value.push(emptyRow())
}

function removeColumn(index: number) {
  if (rows.value.length <= 1) {
    push('至少保留一个字段', 'warning')
    return
  }
  rows.value.splice(index, 1)
}

function moveColumn(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= rows.value.length) return
  const list = rows.value
  const [item] = list.splice(index, 1)
  list.splice(target, 0, item)
}

function onPrimaryChange(row: EditableColumn) {
  if (row.primaryKey) {
    row.unique = false
    row.notNull = true
  } else {
    row.autoIncrement = false
  }
  if (!canAutoIncrement.value) {
    for (const item of rows.value) item.autoIncrement = false
  }
}

function localError() {
  if (!tableName.value.trim()) return '请填写表名'
  if (!rows.value.length) return '至少需要一个字段'
  const seen = new Set<string>()
  for (const row of rows.value) {
    const name = row.name.trim()
    if (!name) return '字段名不能为空'
    if (seen.has(name.toLowerCase())) return `字段名 ${name} 重复`
    seen.add(name.toLowerCase())
    if (!row.type.trim()) return `字段 ${name} 缺少类型`
  }
  return ''
}

function buildPayload(): DbSqliteDesignPayload {
  return {
    connectionId: props.connectionId,
    database: props.database,
    table: tableName.value.trim(),
    isNew: isNew.value,
    columns: rows.value.map(row => ({
      originalName: isNew.value ? null : row.originalName,
      name: row.name.trim(),
      type: row.type.trim(),
      notNull: row.notNull || row.primaryKey,
      primaryKey: row.primaryKey,
      autoIncrement: row.autoIncrement,
      unique: row.unique && !row.primaryKey,
      defaultValue: row.defaultValue.trim(),
    })),
  }
}

function schedulePreview() {
  if (!open.value || loading.value || loadFailed.value) return
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = setTimeout(() => {
    previewTimer = null
    void refreshPreview()
  }, 320)
}

async function refreshPreview() {
  // 编辑已有表但没有任何修改：不生成 SQL，也不把「无变化」渲染成一段 DDL
  if (!isNew.value && !dirty.value) {
    errorText.value = ''
    previewSql.value = ''
    warnings.value = []
    rebuild.value = false
    return true
  }
  const invalid = localError()
  if (invalid) {
    errorText.value = invalid
    previewSql.value = ''
    warnings.value = []
    rebuild.value = false
    return false
  }

  previewing.value = true
  const result = await dbSqliteDesignPreview(buildPayload())
  previewing.value = false

  if (!result.ok) {
    errorText.value = result.error ?? '生成预览失败'
    previewSql.value = ''
    warnings.value = []
    rebuild.value = false
    return false
  }

  errorText.value = ''
  previewSql.value = result.sql ?? ''
  warnings.value = result.warnings ?? []
  rebuild.value = Boolean(result.rebuild)
  return true
}

async function apply() {
  if (!isNew.value && !dirty.value) {
    push('没有任何修改，无需执行变更', 'warning')
    return
  }
  const valid = await refreshPreview()
  if (!valid) {
    push(errorText.value || '请先修正字段定义', 'error')
    return
  }
  if (!previewSql.value.trim()) {
    push('表结构没有变化', 'warning')
    return
  }

  const ok = await confirmDialog({
    title: isNew.value ? '创建表' : (rebuild.value ? '重建表结构' : '修改表结构'),
    description: isNew.value
      ? `将在 ${props.database} 中创建表 ${tableName.value}。`
      : rebuild.value
        ? `将重建表 ${props.table} 并复制数据，索引与触发器会自动重建。`
        : `将修改表 ${props.table} 的结构。`,
    detail: previewSql.value,
    confirmLabel: isNew.value ? '创建表' : '执行变更',
    tone: rebuild.value ? 'danger' : 'default',
  })
  if (!ok) return

  busy.value = true
  const result = await dbSqliteDesignApply(buildPayload())
  busy.value = false
  if (!result.ok) {
    errorText.value = result.error ?? '执行失败'
    push(result.error ?? '执行失败', 'error')
    return
  }

  push(isNew.value ? `已创建表 ${tableName.value}` : '表结构已更新', 'success')
  emit('applied', { table: tableName.value, renamed: false, isNew: isNew.value })
  open.value = false
}

watch(open, value => {
  if (value) void load()
})

watch(rows, schedulePreview, { deep: true })
watch(tableName, schedulePreview)

onBeforeUnmount(() => {
  if (previewTimer) clearTimeout(previewTimer)
})

// 首屏（父组件默认打开）时主动加载
if (open.value) void load()
</script>

<template>
  <div v-if="open" class="designer-scrim" @mousedown.self="close">
    <div
      class="designer-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="isNew ? '新建表' : '编辑表结构'"
    >
      <header class="designer-head">
        <div class="designer-heading">
          <span class="designer-title">{{ isNew ? '新建表' : '编辑表结构' }}</span>
          <span class="designer-subtitle">{{ database }}{{ isNew ? '' : '.' + (tableName || table) }} · SQLite · {{ isNew ? '创建表与字段' : '修改字段会按需重建表' }}</span>
        </div>
        <button class="designer-close" type="button" title="关闭" aria-label="关闭" :disabled="busy" @click="close">
          <X :size="13" :stroke-width="1.8" />
        </button>
      </header>

      <div class="designer-body">
        <div v-if="loading" class="designer-empty">正在读取表结构…</div>
        <div v-else-if="loadFailed" class="designer-error">
          {{ errorText }}
          <button class="tool-btn" type="button" @click="load">重试</button>
        </div>

        <template v-else>
          <div class="designer-basics">
            <label class="designer-field">
              <span>表名</span>
              <input
                v-model="tableName"
                class="designer-input"
                type="text"
                spellcheck="false"
                :disabled="busy || !isNew"
                placeholder="user"
              />
            </label>
            <label class="designer-field is-grow">
              <span>字段数</span>
              <input class="designer-input" type="text" :value="`${rows.length} 个字段`" disabled />
            </label>
          </div>

          <p v-if="!isNew" class="designer-hint">表名重命名请使用对象树的「重命名表」，这里只调整字段结构。</p>

          <section class="designer-section">
            <header class="designer-section-head">
              <h3>字段 <span class="designer-count">{{ rows.length }}</span></h3>
              <button class="tool-btn" type="button" :disabled="busy" @click="addColumn">
                <Plus :size="12" :stroke-width="1.8" />
                添加字段
              </button>
            </header>

            <div class="designer-columns">
              <div v-for="(row, index) in rows" :key="row.key" class="designer-column">
                <div class="designer-column-main">
                  <span class="designer-order">{{ index + 1 }}</span>
                  <input
                    v-model="row.name"
                    class="designer-input is-name"
                    type="text"
                    spellcheck="false"
                    placeholder="字段名"
                    aria-label="字段名"
                    :disabled="busy"
                  />
                  <input
                    v-model="row.type"
                    class="designer-input is-type"
                    type="text"
                    list="sqlite-column-types"
                    spellcheck="false"
                    placeholder="INTEGER"
                    aria-label="字段类型"
                    :disabled="busy"
                    @change="onPrimaryChange(row)"
                  />
                  <label class="designer-check">
                    <input v-model="row.primaryKey" type="checkbox" :disabled="busy" @change="onPrimaryChange(row)" />
                    <span>主键</span>
                  </label>
                  <button
                    class="designer-icon-btn"
                    type="button"
                    title="上移字段"
                    aria-label="上移字段"
                    :disabled="busy || index === 0"
                    @click="moveColumn(index, -1)"
                  ><ArrowUp :size="12" :stroke-width="1.8" /></button>
                  <button
                    class="designer-icon-btn"
                    type="button"
                    title="下移字段"
                    aria-label="下移字段"
                    :disabled="busy || index === rows.length - 1"
                    @click="moveColumn(index, 1)"
                  ><ArrowDown :size="12" :stroke-width="1.8" /></button>
                  <button
                    class="designer-icon-btn"
                    type="button"
                    title="删除字段"
                    aria-label="删除字段"
                    :disabled="busy"
                    @click="removeColumn(index)"
                  ><Trash2 :size="12" :stroke-width="1.8" /></button>
                </div>

                <div class="designer-column-flags">
                  <label class="designer-check">
                    <input v-model="row.notNull" type="checkbox" :disabled="busy || row.primaryKey" />
                    <span>非空</span>
                  </label>
                  <label class="designer-check">
                    <input v-model="row.unique" type="checkbox" :disabled="busy || row.primaryKey" />
                    <span>唯一</span>
                  </label>
                  <label class="designer-check">
                    <input
                      v-model="row.autoIncrement"
                      type="checkbox"
                      :disabled="busy || !row.primaryKey || !canAutoIncrement"
                    />
                    <span>自增</span>
                  </label>
                  <label class="designer-check is-default">
                    <span>默认</span>
                    <input
                      v-model="row.defaultValue"
                      class="designer-input is-default-value"
                      type="text"
                      spellcheck="false"
                      placeholder="留空表示无"
                    />
                  </label>
                  <span v-if="row.autoIncrement" class="designer-badge">INTEGER 主键</span>
                </div>
              </div>
            </div>
          </section>

          <p class="designer-hint">
            默认值可填数字、'字符串'、CURRENT_TIMESTAMP 或 (表达式)；主键自动按非空处理，自增仅支持单个 INTEGER 主键。
          </p>

          <p v-if="errorText" class="designer-hint is-warn">{{ errorText }}</p>
          <p v-for="warn in warnings" :key="warn" class="designer-hint is-warn">{{ warn }}</p>

          <section class="designer-section">
            <header class="designer-section-head">
              <h3>变更 SQL</h3>
              <span class="designer-muted">{{ previewing ? '生成中…' : (rebuild ? '将重建表' : '增量修改') }}</span>
            </header>
            <pre v-if="previewSql" class="designer-preview">{{ previewSql }}</pre>
            <p v-else class="designer-empty is-small">
              {{ !isNew && !dirty ? '没有任何修改，执行已禁用' : '字段或表名修改后会自动生成 SQL' }}
            </p>
          </section>

          <datalist id="sqlite-column-types">
            <option v-for="type in TYPE_SUGGESTIONS" :key="type" :value="type" />
          </datalist>
        </template>
      </div>

      <footer class="designer-foot">
        <span class="designer-hint">
          {{ !isNew && !loading && !dirty ? '没有任何修改，执行已禁用。' : (isNew ? '创建后会自动加入对象树' : '执行前会重新校验结构与已有数据') }}
        </span>
        <div class="designer-actions">
          <button class="dlg-btn" type="button" :disabled="busy" @click="close">取消</button>
          <button
            class="dlg-btn"
            type="button"
            :disabled="busy || loading || loadFailed || (!isNew && !dirty)"
            @click="refreshPreview"
          >
            刷新预览
          </button>
          <button
            class="dlg-btn is-primary"
            type="button"
            :disabled="busy || loading || loadFailed || !previewSql || (!isNew && !dirty)"
            :title="!isNew && !dirty ? '没有任何修改，无需执行变更' : ''"
            @click="apply"
          >{{ busy ? '执行中…' : (isNew ? '创建表' : '执行变更') }}</button>
        </div>
      </footer>
    </div>
  </div>
</template>
