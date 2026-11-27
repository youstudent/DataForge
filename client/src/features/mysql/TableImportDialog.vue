<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { cancelTask, createTaskId } from '@/lib/tasks'
import {
  importTableCsv, onCsvImportProgress, pickCsvFile, previewCsvFile, releaseCsvFile,
  type CsvConflictMode, type CsvImportProgress, type ImportFormat,
} from './csv'
import type { DbTableColumnMeta } from './db'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
  table: string
  columns: DbTableColumnMeta[]
}>()

const emit = defineEmits<{ close: []; applied: [payload: { inserted: number }] }>()
const { push } = useToast()

const fileToken = ref('')
const fileName = ref('')
const rows = ref<string[][]>([])
const format = ref<ImportFormat>('csv')
const formatLabel = computed(() => ({ csv: 'CSV', xlsx: 'Excel', json: 'JSON' })[format.value])
const delimiter = ref(',')
const header = ref(true)
const nullAsEmpty = ref(true)
/** 撞主键 / 唯一键时的处理：默认报错终止，与旧行为一致 */
const conflictMode = ref<CsvConflictMode>('insert')
const mapping = ref<string[]>([])
const loading = ref(false)
const importing = ref(false)
const error = ref('')
const taskId = ref('')
const progress = ref({ phase: 'reading' as CsvImportProgress['phase'], rows: 0, inserted: 0 })
const cancelling = ref(false)
let previewToken = 0
let unsubscribeProgress: (() => void) | null = null

const importableColumns = computed(() => props.columns.filter(column => (
  !/(VIRTUAL|STORED) GENERATED/i.test(String(column.extra || ''))
)))

const columnCount = computed(() => rows.value.reduce((max, row) => Math.max(max, row.length), 0))

const labels = computed(() => {
  const head = header.value ? rows.value[0] || [] : []
  return Array.from({ length: columnCount.value }, (_, index) => (
    String(head[index] || '').trim() || `列 ${index + 1}`
  ))
})

const sampleRows = computed(() => rows.value.slice(header.value ? 1 : 0, header.value ? 9 : 8))

const duplicateTargets = computed(() => {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const value of mapping.value) {
    if (!value) continue
    const key = value.toLowerCase()
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  return duplicates
})

const selectedCount = computed(() => mapping.value.filter(Boolean).length)

const hasDataRows = computed(() => rows.value.length > (header.value ? 1 : 0))

const canImport = computed(() => Boolean(
  fileToken.value
  && hasDataRows.value
  && selectedCount.value > 0
  && duplicateTargets.value.size === 0
  && !loading.value
  && !importing.value,
))

function reset() {
  if (fileToken.value) void releaseCsvFile(fileToken.value)
  previewToken += 1
  taskId.value = ''
  cancelling.value = false
  progress.value = { phase: 'reading', rows: 0, inserted: 0 }
  fileToken.value = ''
  fileName.value = ''
  rows.value = []
  format.value = 'csv'
  delimiter.value = ','
  header.value = true
  nullAsEmpty.value = true
  mapping.value = []
  loading.value = false
  importing.value = false
  error.value = ''
}

function rebuildMapping() {
  const count = columnCount.value
  const next = Array.from({ length: count }, () => '')
  if (header.value && rows.value.length) {
    const targets = new Map(importableColumns.value.map(column => [column.name.toLowerCase(), column.name]))
    const selected = new Set<string>()
    for (let index = 0; index < count; index += 1) {
      const name = String(rows.value[0]?.[index] || '').trim().toLowerCase()
      const target = targets.get(name)
      if (!target || selected.has(target.toLowerCase())) continue
      selected.add(target.toLowerCase())
      next[index] = target
    }
  }
  mapping.value = next
}

async function loadPreview() {
  if (!fileToken.value) return
  const token = ++previewToken
  loading.value = true
  error.value = ''
  const result = await previewCsvFile(fileToken.value, delimiter.value, format.value)
  if (token !== previewToken || !props.open) return
  loading.value = false
  if (!result.ok) {
    rows.value = []
    mapping.value = []
    error.value = result.error || '读取文件失败'
    return
  }
  rows.value = result.rows ?? []
  if (!rows.value.length) {
    error.value = '文件没有数据行'
    mapping.value = []
    return
  }
  // JSON 对象数组的第一行是自动生成的字段名，必须按表头处理
  if (result.headerLocked) header.value = true
  rebuildMapping()
}

/** 切换文件格式后旧令牌与预览都不再有效，需要重新选择文件 */
function changeFormat(next: ImportFormat) {
  if (next === format.value) return
  format.value = next
  if (fileToken.value) void releaseCsvFile(fileToken.value)
  fileToken.value = ''
  fileName.value = ''
  rows.value = []
  mapping.value = []
  error.value = ''
  header.value = true
}

async function chooseFile() {
  const picked = await pickCsvFile(format.value)
  if (!picked.ok) {
    if (!picked.canceled) error.value = picked.error || '选择文件失败'
    return
  }
  if (fileToken.value) void releaseCsvFile(fileToken.value)
  fileToken.value = picked.token || ''
  fileName.value = picked.fileName || ''
  rows.value = []
  mapping.value = []
  error.value = ''
  await loadPreview()
}

function onDelimiterChange() {
  mapping.value = []
  void loadPreview()
}

function onHeaderChange() {
  rebuildMapping()
}

const progressText = computed(() => {
  const { phase, rows, inserted } = progress.value
  if (phase === 'committing') return `已读取 ${rows.toLocaleString('en-US')} 行 · 正在提交事务`
  if (phase === 'writing') return `已读取 ${rows.toLocaleString('en-US')} 行 · 已写入 ${inserted.toLocaleString('en-US')} 行`
  return `已读取 ${rows.toLocaleString('en-US')} 行 · 已写入 ${inserted.toLocaleString('en-US')} 行`
})

async function cancelImport() {
  if (!taskId.value || cancelling.value) return
  cancelling.value = true
  const result = await cancelTask(taskId.value)
  if (!result.ok) {
    cancelling.value = false
    push(result.error || '取消失败，请稍候', 'warning')
  }
}

async function submit() {
  if (!canImport.value) {
    if (duplicateTargets.value.size) error.value = '同一个目标字段不能被多个文件列映射'
    else if (!selectedCount.value) error.value = '至少映射一个目标字段'
    return
  }
  importing.value = true
  error.value = ''
  cancelling.value = false
  taskId.value = createTaskId('csv-import')
  progress.value = { phase: 'reading', rows: 0, inserted: 0 }
  try {
    const result = await importTableCsv({
      connectionId: props.connectionId,
      database: props.database,
      table: props.table,
      token: fileToken.value,
      requestId: taskId.value,
      mapping: mapping.value.map(value => value || null),
      header: header.value,
      delimiter: delimiter.value,
      nullAsEmpty: nullAsEmpty.value,
      format: format.value,
      batchSize: 500,
      conflictMode: conflictMode.value,
    })
    if (!result.ok) {
      error.value = result.error || '数据导入失败'
      push(error.value, result.canceled ? 'warning' : 'error')
      return
    }
    const inserted = result.inserted ?? 0
    const suffix = conflictMode.value === 'upsert'
      ? '（冲突行已按文件值更新）'
      : conflictMode.value === 'ignore'
        ? '（重复行已跳过）'
        : ''
    push(`已导入 ${inserted.toLocaleString('en-US')} 行${suffix}`, 'success')
    emit('applied', { inserted })
    emit('close')
  } finally {
    importing.value = false
    taskId.value = ''
    cancelling.value = false
  }
}

onMounted(() => {
  unsubscribeProgress = onCsvImportProgress(payload => {
    if (!taskId.value || payload.taskId !== taskId.value) return
    progress.value = { phase: payload.phase, rows: payload.rows ?? 0, inserted: payload.inserted ?? 0 }
  })
})

onBeforeUnmount(() => {
  unsubscribeProgress?.()
  unsubscribeProgress = null
})

watch(() => props.open, value => {
  if (value) reset()
}, { immediate: true })
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="!importing && emit('close')">
        <div class="info-dlg is-import-csv" role="dialog" aria-modal="true" aria-label="导入数据">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">导入数据</span>
              <span class="dlg-subtitle">{{ database }}.{{ table }} · 支持 CSV / Excel / JSON · 逐批写入，单事务提交</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <div class="csv-import-file">
              <label class="csv-import-option">
                <span>格式</span>
                <select
                  class="designer-select"
                  :value="format"
                  :disabled="loading || importing"
                  aria-label="导入文件格式"
                  @change="changeFormat(($event.target as HTMLSelectElement).value as ImportFormat)"
                >
                  <option value="csv">CSV / TSV</option>
                  <option value="xlsx">Excel（.xlsx）</option>
                  <option value="json">JSON</option>
                </select>
              </label>
              <button class="tool-btn" type="button" :disabled="loading || importing" @click="chooseFile">选择 {{ formatLabel }} 文件</button>
              <span v-if="fileName" class="csv-import-file-name" :title="fileName">{{ fileName }}</span>
              <span v-else class="set-hint">CSV 读取 UTF-8 文本；Excel 读取第一个工作表；JSON 支持对象数组</span>
              <span v-if="loading" class="set-hint">正在读取预览…</span>
            </div>

            <div class="csv-import-options">
              <label v-if="format === 'csv'" class="csv-import-option">
                <span>分隔符</span>
                <select v-model="delimiter" class="designer-select" :disabled="loading || importing" @change="onDelimiterChange">
                  <option value=",">逗号 ,</option>
                  <option value=";">分号 ;</option>
                  <option value="tab">制表符 Tab</option>
                  <option value="|">竖线 |</option>
                </select>
              </label>
              <label v-if="format !== 'json'" class="designer-check">
                <input v-model="header" type="checkbox" :disabled="loading || importing" @change="onHeaderChange" />
                <span>首行是列名</span>
              </label>
              <label class="designer-check">
                <input v-model="nullAsEmpty" type="checkbox" :disabled="loading || importing" />
                <span>空单元格写入 NULL</span>
              </label>
              <label class="csv-import-option">
                <span>主键冲突</span>
                <select v-model="conflictMode" class="designer-select" :disabled="loading || importing">
                  <option value="insert">报错终止</option>
                  <option value="ignore">跳过重复行</option>
                  <option value="upsert">覆盖更新</option>
                </select>
              </label>
            </div>

            <p v-if="error" class="dlg-warning">{{ error }}</p>
            <p v-else-if="rows.length && !hasDataRows" class="set-hint">文件只有表头，没有可导入的数据行。</p>

            <div v-if="importing" class="task-progress" role="status" aria-live="polite">
              <div class="task-progress-head">
                <span class="task-progress-text">{{ progressText }}</span>
                <span class="set-hint">{{ cancelling ? '正在取消…' : '单事务写入，取消会整体回滚' }}</span>
              </div>
              <div class="task-progress-bar is-indeterminate"><span /></div>
            </div>

            <template v-if="rows.length">
              <div class="csv-import-section-head">
                <span class="dlg-label">字段映射</span>
                <span class="set-hint">已映射 {{ selectedCount }} / {{ columnCount }} 列</span>
              </div>
              <div class="csv-import-map">
                <label
                  v-for="(label, index) in labels"
                  :key="index"
                  class="csv-map-item"
                  :class="{ 'is-error': duplicateTargets.has(String(mapping[index] || '').toLowerCase()) }"
                >
                  <span class="csv-map-label" :title="label">{{ label }}</span>
                  <select v-model="mapping[index]" class="designer-select" :disabled="importing" :aria-label="`${label} 对应字段`">
                    <option value="">跳过</option>
                    <option v-for="column in importableColumns" :key="column.name" :value="column.name">
                      {{ column.name }} · {{ column.columnType }}
                    </option>
                  </select>
                </label>
              </div>
              <p v-if="duplicateTargets.size" class="dlg-warning">同一个目标字段只能映射一次，请调整重复项。</p>

              <div class="csv-import-section-head">
                <span class="dlg-label">数据预览</span>
                <span class="set-hint">仅展示前 {{ sampleRows.length }} 行，导入会读取整个文件</span>
              </div>
              <div class="csv-import-samples">
                <table class="csv-sample">
                  <thead>
                    <tr>
                      <th v-for="(label, index) in labels" :key="index">{{ label }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, rowIndex) in sampleRows" :key="rowIndex">
                      <td v-for="(label, index) in labels" :key="index" :title="row[index] || ''">{{ row[index] ?? '' }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <p class="set-hint">
                导入使用参数化 INSERT 分批写入并在单个事务中提交，失败会整体回滚，并会触发目标表的触发器和外键检查。目标表非空字段如果没有默认值，空单元格写入 NULL 时可能失败。
              </p>
            </template>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">
              {{ format === 'csv'
                ? '导入前请确认文件编码为 UTF-8，避免中文乱码'
                : format === 'xlsx'
                  ? 'Excel 只读取第一个工作表，建议首行是列名'
                  : 'JSON 字段名会自动映射到同名列，可在上方字段映射中调整' }}
            </span>
            <div class="dlg-footer-actions">
              <button v-if="importing" class="dlg-btn" type="button" :disabled="cancelling" @click="cancelImport">
                {{ cancelling ? '取消中…' : '取消导入' }}
              </button>
              <button v-else class="dlg-btn" type="button" @click="emit('close')">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="!canImport" @click="submit">
                {{ importing ? '导入中…' : '开始导入' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>