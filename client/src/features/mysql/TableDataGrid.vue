<script setup lang="ts">
import { ArrowDown, ArrowUp, Check, ChevronDown, Hash, KeyRound, RotateCcw, Trash2, Undo2, X } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ContextMenu from '@/components/ContextMenu.vue'
import PopoverMenu from '@/components/PopoverMenu.vue'
import type { ContextItem, MenuItem } from '@/components/menu'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import CellEditorDialog from './CellEditorDialog.vue'
import type { DbCell, DbColumn } from './db'
import { useWorkspace, type CellValue, type DraftInsert, type TableOrder } from './workspace'

const workspace = useWorkspace()
const { push } = useToast()

const tab = computed(() => workspace.activeTableTab)
const result = computed(() => workspace.rawResult)
const meta = computed(() => tab.value?.meta)
const rows = computed(() => result.value?.rows ?? [])
const columns = computed(() => result.value?.columns ?? [])
const visibleColumns = computed(() => {
  const hidden = new Set(tab.value?.hiddenColumns ?? [])
  return columns.value
    .map((column, index) => ({ column, index }))
    .filter(entry => !hidden.has(entry.column.name))
})
const identifierIndexes = computed(() => {
  const names = meta.value?.identifier?.columns ?? []
  return names.map(name => columns.value.findIndex(column => column.name === name))
})
const canEdit = computed(() => Boolean(
  tab.value
  && meta.value?.editable
  && identifierIndexes.value.length > 0
  && identifierIndexes.value.every(index => index >= 0),
))
const draftCount = computed(() => workspace.tableDraftSummary(tab.value?.id).total)
const sortList = computed(() => tab.value?.orderBy ?? [])
/** 列名 -> 排序位置与方向，表头每个单元格查询 O(1) */
const sortMap = computed(() => {
  const map = new Map<string, { direction: TableOrder['direction']; position: number; total: number }>()
  sortList.value.forEach((order, index) => {
    map.set(order.column, {
      direction: order.direction,
      position: index + 1,
      total: sortList.value.length,
    })
  })
  return map
})
/** 某列在多列排序中的位置（1 起）与方向；未参与排序返回 null */
function sortOf(column: string) {
  return sortMap.value.get(column) ?? null
}
/** 提交冲突行按集合判断，避免模板里逐行 includes */
const conflictRowSet = computed(() => new Set(tab.value?.conflictRows ?? []))
const container = ref<HTMLElement>()
const viewportWidth = ref(0)
let resizeObserver: ResizeObserver | null = null

/** 未手动拖动过的列按字段名、类型、备注估算基础宽度 */
const baseWidths = computed<Record<string, number>>(() => {
  const result: Record<string, number> = {}
  for (const { column } of visibleColumns.value) {
    const info = infoOf(column)
    const textWidth = Math.max(
      column.name.length * 8,
      info.type.length * 7,
      info.comment.length * 12,
    )
    result[column.name] = Math.max(180, Math.min(360, textWidth + 76))
  }
  return result
})

/** 容器比列宽总和宽时，把剩余空间按比例分给尚未手动拖动的列 */
const effectiveWidths = computed<Record<string, number>>(() => {
  const result: Record<string, number> = {}
  const custom = tab.value?.columnWidths ?? {}
  const flexible = visibleColumns.value.filter(({ column }) => custom[column.name] === undefined)
  const flexibleBase = flexible.reduce((sum, entry) => sum + (baseWidths.value[entry.column.name] ?? 180), 0)

  let baseTotal = 36 + (canEdit.value ? 30 : 0)
  for (const { column } of visibleColumns.value) {
    baseTotal += custom[column.name] ?? baseWidths.value[column.name] ?? 180
  }
  const extra = Math.max(0, viewportWidth.value - baseTotal)

  for (const { column } of visibleColumns.value) {
    const base = baseWidths.value[column.name] ?? 180
    if (custom[column.name] !== undefined) {
      result[column.name] = custom[column.name]
    } else if (extra > 0 && flexibleBase > 0) {
      result[column.name] = base + (extra * base) / flexibleBase
    } else {
      result[column.name] = base
    }
  }
  return result
})

function columnWidth(column: DbColumn) {
  return effectiveWidths.value[column.name] ?? 180
}

const minWidth = computed(() => 48
  + visibleColumns.value.reduce((sum, entry) => sum + columnWidth(entry.column), 0)
  + (canEdit.value ? 46 : 0))

const NUMERIC = new Set(['INT', 'BIGINT', 'TINYINT', 'SMALLINT', 'MEDIUMINT', 'DECIMAL', 'FLOAT', 'DOUBLE', 'BIT'])

/** 按列类型归类，表头类型标签与单元格对齐方式共用 */
function toneOfType(type: string) {
  const lower = type.toLowerCase()
  if (/^(tinyint|smallint|mediumint|int|bigint|decimal|numeric|float|double|bit|year)/.test(lower)) return 'is-number'
  if (/^(char|varchar|tinytext|text|mediumtext|longtext|binary|varbinary|tinyblob|blob|mediumblob|longblob|json)/.test(lower)) return 'is-string'
  if (/^(date|datetime|timestamp|time)/.test(lower)) return 'is-date'
  if (/^(enum|set)/.test(lower)) return 'is-enum'
  return 'is-other'
}

interface ColumnInfo {
  /** 优先展示 information_schema 的完整类型，例如 varchar(255) */
  type: string
  comment: string
  writable: boolean
  autoIncrement: boolean
  numeric: boolean
  flag: 'primary' | 'unique' | ''
  tone: string
}

/**
 * 列元信息按列名缓存：每个单元格都要读类型、备注、是否可写，
 * 直接在模板里查 meta.columns 会退化成 行 × 列 次线性查找。
 */
const columnInfos = computed(() => {
  const map = new Map<string, ColumnInfo>()
  const metaColumns = meta.value?.columns ?? []
  const primaryKey = meta.value?.primaryKey ?? []
  const uniqueKeys = meta.value?.uniqueKeys ?? []
  for (const column of columns.value) {
    const metaColumn = metaColumns.find(item => item.name === column.name)
    const type = metaColumn?.columnType || column.type
    map.set(column.name, {
      type,
      comment: metaColumn?.comment?.trim() || '',
      writable: Boolean(metaColumn) && !/(VIRTUAL|STORED) GENERATED/i.test(metaColumn?.extra || ''),
      autoIncrement: /auto_increment/i.test(metaColumn?.extra || ''),
      numeric: NUMERIC.has(column.type.toUpperCase()),
      flag: primaryKey.includes(column.name)
        ? 'primary'
        : uniqueKeys.some(key => key.columns.includes(column.name)) ? 'unique' : '',
      tone: toneOfType(type),
    })
  }
  return map
})

/** 元信息缺失（结构还没加载完）时按列本身兜底 */
function infoOf(column: DbColumn): ColumnInfo {
  return columnInfos.value.get(column.name) ?? {
    type: column.type,
    comment: '',
    writable: false,
    autoIncrement: false,
    numeric: NUMERIC.has(column.type.toUpperCase()),
    flag: '',
    tone: toneOfType(column.type),
  }
}

function isNumeric(column: DbColumn) {
  return infoOf(column).numeric
}

function columnType(column: DbColumn) {
  return infoOf(column).type
}

/** 字段备注（COLUMN_COMMENT），为空时不显示 */
function columnComment(column: DbColumn) {
  return infoOf(column).comment
}

/** 主键 / 唯一键标记 */
function columnFlag(column: DbColumn) {
  return infoOf(column).flag
}

function isWritable(column: DbColumn) {
  return infoOf(column).writable
}

function isAutoIncrement(column: DbColumn) {
  return infoOf(column).autoIncrement
}

function typeTone(column: DbColumn) {
  return infoOf(column).tone
}

interface DisplayRow {
  key: string
  kind: 'existing' | 'insert'
  index: number
  row?: DbCell[]
  rowKey: string
  insert?: DraftInsert
  deleted: boolean
  dirty: boolean
  /** 与 columns 对齐的展示值，模板按列序号直接读取，不再逐格计算 */
  cells: CellValue[]
  /** 有草稿改动的列名，用于 is-draft 样式判断 */
  changedColumns: Set<string>
}

const NULL_CELL: CellValue = { kind: 'null' }
const DEFAULT_CELL: CellValue = { kind: 'default' }

function existingCells(row: DbCell[], changes?: Record<string, CellValue>): CellValue[] {
  return columns.value.map((column, index) => {
    const change = changes?.[column.name]
    if (change) return change
    const value = row[index] ?? null
    return value === null ? NULL_CELL : { kind: 'value', value }
  })
}

function insertCells(values?: Record<string, CellValue>) {
  return columns.value.map(column => values?.[column.name] ?? DEFAULT_CELL)
}

function originalOf(row: DbCell[]) {
  const map: Record<string, DbCell> = {}
  columns.value.forEach((column, index) => { map[column.name] = row[index] ?? null })
  return map
}

function rowKeyOf(row: DbCell[]) {
  return JSON.stringify(identifierIndexes.value.map(index => row[index] ?? null))
}

const displayRows = computed<DisplayRow[]>(() => {
  const list: DisplayRow[] = []
  rows.value.forEach((row, index) => {
    const rowKey = canEdit.value ? rowKeyOf(row) : 'row-' + index
    const draft = tab.value?.draft.rows[rowKey]
    const changedColumns = new Set(Object.keys(draft?.changes ?? {}))
    list.push({
      key: rowKey,
      kind: 'existing',
      index,
      row,
      rowKey,
      deleted: Boolean(draft?.deleted),
      dirty: Boolean(draft && (draft.deleted || changedColumns.size)),
      cells: existingCells(row, draft?.changes),
      changedColumns,
    })
  })
  for (const insert of tab.value?.draft.inserts ?? []) {
    list.push({
      key: insert.id,
      kind: 'insert',
      index: -1,
      rowKey: '',
      insert,
      deleted: false,
      dirty: true,
      cells: insertCells(insert.values),
      changedColumns: new Set(),
    })
  }
  return list
})

function cellOf(row: DisplayRow, index: number): CellValue {
  return row.cells[index] ?? NULL_CELL
}

function isDraft(row: DisplayRow, column: string) {
  return row.changedColumns.has(column)
}

interface EditingState {
  rowKey: string
  insertId?: string
  column: string
  kind: 'existing' | 'insert'
}

const editing = ref<EditingState | null>(null)
const editingValue = ref('')
const editingKind = ref<CellValue['kind']>('value')

/** 大文本 / JSON 编辑：走弹窗，避免在一行输入框里改 JSON */
const bigEditorOpen = ref(false)
const bigEditor = ref<{
  rowKey: string
  insertId?: string
  kind: 'existing' | 'insert'
  column: string
  columnType: string
  isJson: boolean
  value: string
} | null>(null)

interface CellPoint {
  rowKey: string
  column: string
}

const cellAnchor = ref<CellPoint | null>(null)
const cellFocus = ref<CellPoint | null>(null)
const selectedRowKey = ref<string | null>(null)
const cellMenu = ref<{ open: boolean; x: number; y: number; items: ContextItem[] }>({
  open: false,
  x: 0,
  y: 0,
  items: [],
})

/** 当前选区按行列序号归一化，单元格渲染时直接比较序号 */
const selectedRange = computed(() => {
  const anchor = cellAnchor.value
  const focus = cellFocus.value
  if (!anchor || !focus) return null
  const r1 = displayRows.value.findIndex(row => row.key === anchor.rowKey)
  const r2 = displayRows.value.findIndex(row => row.key === focus.rowKey)
  const c1 = columns.value.findIndex(column => column.name === anchor.column)
  const c2 = columns.value.findIndex(column => column.name === focus.column)
  if ([r1, r2, c1, c2].some(index => index < 0)) return null
  return {
    r1: Math.min(r1, r2),
    r2: Math.max(r1, r2),
    c1: Math.min(c1, c2),
    c2: Math.max(c1, c2),
  }
})

const editorPlaceholder = computed(() => {
  if (editingKind.value === 'null') return 'NULL'
  if (editingKind.value === 'default') return 'DEFAULT'
  return ''
})

function isEditing(row: DisplayRow, column: string) {
  const state = editing.value
  if (!state || state.column !== column) return false
  return row.kind === 'insert' ? state.insertId === row.insert?.id : state.rowKey === row.rowKey
}

function isJsonColumn(column: DbColumn) {
  return /^json$/i.test(String(columnType(column) || ''))
}

/** JSON 列、含换行或超长的文本直接开大编辑器；其余仍用单行内联编辑 */
function shouldUseBigEditor(row: DisplayRow, column: DbColumn, columnIndex: number) {
  if (isJsonColumn(column)) return true
  const cell = cellOf(row, columnIndex)
  const text = cell.kind === 'value' ? String(cell.value ?? '') : ''
  return text.length > 240 || text.includes('\n')
}

function openBigEditor(row: DisplayRow, column: DbColumn, columnIndex: number) {
  if (!canEdit.value || !tab.value || tab.value.committing || row.deleted) return
  if (tab.value.commitUnknown) {
    push('提交结果未知，请先刷新核对数据', 'warning')
    return
  }
  if (!isWritable(column)) {
    push('生成列不可编辑', 'warning')
    return
  }
  const cell = cellOf(row, columnIndex)
  bigEditor.value = {
    rowKey: row.rowKey,
    insertId: row.insert?.id,
    kind: row.kind === 'insert' ? 'insert' : 'existing',
    column: column.name,
    columnType: columnType(column),
    isJson: isJsonColumn(column),
    value: cell.kind === 'value' ? String(cell.value ?? '') : '',
  }
  bigEditorOpen.value = true
}

function saveBigEditor(value: string) {
  const state = bigEditor.value
  const current = tab.value
  bigEditor.value = null
  if (!state || !current) return
  const cell: CellValue = { kind: 'value', value }
  if (state.kind === 'insert' && state.insertId) {
    workspace.setDraftInsertCell(current.id, state.insertId, state.column, cell)
    return
  }
  const row = displayRows.value.find(item => item.kind === 'existing' && item.rowKey === state.rowKey)
  if (row?.row) {
    workspace.setDraftCell(current.id, state.rowKey, state.column, cell, originalOf(row.row))
  }
}

function startEdit(row: DisplayRow, column: DbColumn, columnIndex: number) {
  if (!canEdit.value || !tab.value || tab.value.committing || row.deleted) return
  if (tab.value.commitUnknown) {
    push('提交结果未知，请先刷新核对数据', 'warning')
    return
  }
  if (!isWritable(column)) {
    push('生成列不可编辑', 'warning')
    return
  }
  if (shouldUseBigEditor(row, column, columnIndex)) {
    openBigEditor(row, column, columnIndex)
    return
  }
  const value = cellOf(row, columnIndex)
  editing.value = {
    rowKey: row.rowKey,
    insertId: row.insert?.id,
    column: column.name,
    kind: row.kind,
  }
  editingKind.value = value.kind
  editingValue.value = value.kind === 'value' ? String(value.value ?? '') : ''
  void nextTick(() => {
    document.querySelector<HTMLInputElement>('.tdg-editor input')?.focus()
  })
}

function onEditorInput() {
  editingKind.value = 'value'
}

function commitEdit() {
  const state = editing.value
  const current = tab.value
  if (!state || !current) return
  if (current.committing) {
    editing.value = null
    return
  }

  const value: CellValue = editingKind.value === 'null'
    ? { kind: 'null' }
    : editingKind.value === 'default'
      ? { kind: 'default' }
      : { kind: 'value', value: editingValue.value }

  if (state.kind === 'insert' && state.insertId) {
    workspace.setDraftInsertCell(current.id, state.insertId, state.column, value)
  } else {
    const row = displayRows.value.find(item => item.kind === 'existing' && item.rowKey === state.rowKey)
    if (row?.row) {
      workspace.setDraftCell(current.id, state.rowKey, state.column, value, originalOf(row.row))
    }
  }
  editing.value = null
}

function saveSpecial(kind: 'null' | 'default') {
  editingKind.value = kind
  commitEdit()
}

function cancelEdit() {
  editing.value = null
}

async function requestSort(column: string, event?: MouseEvent, additive?: boolean) {
  if (!await guardDraftForSort()) return
  editing.value = null
  workspace.sortTable(column, additive ?? Boolean(event?.shiftKey))
}

async function guardDraftForSort() {
  const current = tab.value
  if (!current || current.committing) return false
  if (draftCount.value === 0) return true
  const ok = await confirmDialog({
    title: '排序前放弃修改',
    description: '当前页有未提交的修改，排序将放弃这些修改。',
    detail: `共 ${draftCount.value} 处未提交修改`,
    confirmLabel: '放弃并排序',
    tone: 'danger',
  })
  if (!ok) return false
  workspace.discardDraft(current.id)
  return true
}

async function requestSortDirection(column: string, direction: 'asc' | 'desc') {
  if (!await guardDraftForSort()) return
  editing.value = null
  workspace.setTableSort(column, direction)
}

function columnMenu(column: DbColumn): MenuItem[] {
  return [
    { label: '升序排序', hint: '↑', action: () => requestSortDirection(column.name, 'asc') },
    { label: '降序排序', hint: '↓', action: () => requestSortDirection(column.name, 'desc') },
    { label: '追加到排序（Shift+点击表头）', action: () => void requestSort(column.name, undefined, true) },
    { label: '清除全部排序', disabled: sortList.value.length === 0, action: () => workspace.clearTableSort() },
    { label: '复制列名', action: () => void copyColumnName(column.name) },
    {
      label: '隐藏此列',
      disabled: visibleColumns.value.length <= 1,
      action: () => {
        const current = tab.value
        if (current) workspace.setTableColumnHidden(current.id, column.name, true)
      },
    },
  ]
}

async function copyColumnName(name: string) {
  try {
    await navigator.clipboard.writeText(name)
    push('已复制列名', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function isRowSelected(row: DisplayRow) {
  if (selectedRowKey.value) return selectedRowKey.value === row.key
  return row.kind === 'existing' && row.index === workspace.rawSelectedIndex
}

function selectRow(row: DisplayRow) {
  selectedRowKey.value = row.key
  cellAnchor.value = null
  cellFocus.value = null
  workspace.selectRawRow(row.kind === 'existing' ? row.index : -1)
  container.value?.focus()
}

function selectCell(row: DisplayRow, column: DbColumn, event: MouseEvent) {
  const point = { rowKey: row.key, column: column.name }
  if (event.shiftKey && cellAnchor.value) {
    cellFocus.value = point
  } else {
    cellAnchor.value = point
    cellFocus.value = point
  }
  selectedRowKey.value = null
  workspace.selectRawRow(-1)
  cellMenu.value.open = false
  container.value?.focus()
}

function isCellSelected(rowIndex: number, columnIndex: number) {
  const range = selectedRange.value
  return Boolean(range
    && rowIndex >= range.r1 && rowIndex <= range.r2
    && columnIndex >= range.c1 && columnIndex <= range.c2)
}

function cellText(row: DisplayRow, index: number) {
  const cell = cellOf(row, index)
  return cell.kind === 'value' ? String(cell.value ?? '') : ''
}

function rowText(row: DisplayRow) {
  return visibleColumns.value.map(entry => cellText(row, entry.index)).join('\t')
}

/** 标识符转义：反引号成对出现 */
function quoteIdent(name: string) {
  return '`' + name.replace(/`/g, '``') + '`'
}

/** 数值类字段按列类型判断，避免把数字字符串误加引号或把文本当数字 */
const NUMERIC_TYPE = /\b(int|tinyint|smallint|mediumint|bigint|decimal|numeric|float|double|real|bit|year|bool|boolean)\b/i

function sqlLiteral(column: DbColumn, value: string | number | null | undefined) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  const text = String(value)
  if (NUMERIC_TYPE.test(column.type) && /^-?\d+(\.\d+)?$/.test(text.trim())) return text.trim()
  return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`
}

/** 当前行的 WHERE 条件：优先用主键/唯一键，否则用全部可见列近似定位 */
function rowWhere(row: DisplayRow, useAllColumns: boolean) {
  const names = useAllColumns
    ? visibleColumns.value.map(entry => entry.column.name)
    : (meta.value?.identifier?.columns ?? meta.value?.primaryKey ?? [])
  const conditions: string[] = []
  for (const name of names) {
    const entry = visibleColumns.value.find(item => item.column.name === name)
    if (!entry) continue
    const cell = cellOf(row, entry.index)
    const value = cell.kind === 'value' ? cell.value : null
    if (value === null) conditions.push(`${quoteIdent(name)} IS NULL`)
    else conditions.push(`${quoteIdent(name)} = ${sqlLiteral(entry.column, value)}`)
  }
  return conditions.join(' AND ')
}

function rowInsertSql(row: DisplayRow) {
  const target = tab.value
  if (!target?.database) return ''
  const names = visibleColumns.value.map(entry => quoteIdent(entry.column.name))
  const values = visibleColumns.value.map(entry => {
    const cell = cellOf(row, entry.index)
    return sqlLiteral(entry.column, cell.kind === 'value' ? cell.value : null)
  })
  return `INSERT INTO ${quoteIdent(target.database)}.${quoteIdent(target.table)} (${names.join(', ')}) VALUES (${values.join(', ')});`
}

function rowUpdateSql(row: DisplayRow) {
  const target = tab.value
  if (!target?.database) return ''
  const assignments: string[] = []
  for (const entry of visibleColumns.value) {
    const cell = cellOf(row, entry.index)
    assignments.push(`${quoteIdent(entry.column.name)} = ${sqlLiteral(entry.column, cell.kind === 'value' ? cell.value : null)}`)
  }
  const where = rowWhere(row, (meta.value?.identifier?.columns ?? meta.value?.primaryKey ?? []).length === 0)
  return `UPDATE ${quoteIdent(target.database)}.${quoteIdent(target.table)} SET ${assignments.join(', ')} WHERE ${where};`
}

async function writeClipboard(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text)
    push(`已复制${label}`, 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function copyCell(row: DisplayRow, column: DbColumn) {
  const index = columns.value.findIndex(item => item.name === column.name)
  if (index < 0) return
  void writeClipboard(cellText(row, index), '单元格')
}

function copyRow(row: DisplayRow) {
  void writeClipboard(rowText(row), '整行')
}

function copySelectedRange() {
  const range = selectedRange.value
  if (!range) return
  const selected = visibleColumns.value.filter(entry => entry.index >= range.c1 && entry.index <= range.c2)
  if (!selected.length) return
  const lines: string[] = []
  for (let rowIndex = range.r1; rowIndex <= range.r2; rowIndex += 1) {
    const row = displayRows.value[rowIndex]
    if (!row) continue
    const values: string[] = selected.map(entry => cellText(row, entry.index))
    lines.push(values.join('\t'))
  }
  const rowCount = range.r2 - range.r1 + 1
  const columnCount = selected.length
  void writeClipboard(lines.join('\n'), ` ${rowCount} 行 × ${columnCount} 列`)
}

function copySelection() {
  if (selectedRange.value) {
    copySelectedRange()
    return
  }
  if (selectedRowKey.value) {
    const row = displayRows.value.find(item => item.key === selectedRowKey.value)
    if (row) copyRow(row)
    return
  }
  if (workspace.rawSelectedIndex >= 0) {
    const row = displayRows.value.find(item => item.kind === 'existing' && item.index === workspace.rawSelectedIndex)
    if (row) copyRow(row)
  }
}

const MAX_PASTE_ROWS = 500
const MAX_PASTE_CELLS = 5000

/** 解析 Excel/表格剪贴板 TSV，支持字段内换行和双引号转义 */
function parsePasteTable(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          cell += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        cell += char
      }
      continue
    }
    if (char === '"' && cell === '') {
      quoted = true
    } else if (char === '\t') {
      row.push(cell)
      cell = ''
    } else if (char === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += char
    }
  }
  if (cell.length || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

/** 空单元格按列定义落为 NULL 或 DEFAULT，避免数值列写入空字符串 */
function pastedCellValue(column: DbColumn, text: string): CellValue {
  if (text !== '') return { kind: 'value', value: text }
  const metaColumn = meta.value?.columns.find(item => item.name === column.name)
  if (isAutoIncrement(column)) return { kind: 'default' }
  if (metaColumn?.nullable) return { kind: 'null' }
  if (metaColumn && metaColumn.defaultValue !== null && metaColumn.defaultValue !== undefined) {
    return { kind: 'default' }
  }
  return { kind: 'value', value: '' }
}

function pasteTableText(text: string): boolean {
  const current = tab.value
  if (!current || !canEdit.value) {
    push('该表为只读，无法粘贴', 'warning')
    return true
  }
  if (current.committing) {
    push('正在提交，请稍候', 'warning')
    return true
  }
  if (current.loading) {
    push('正在加载数据，请稍候', 'warning')
    return true
  }
  if (current.commitUnknown) {
    push('提交结果未知，请先刷新核对数据', 'warning')
    return true
  }
  if (text.length > 2_000_000) {
    push('粘贴内容过大，请分批粘贴', 'warning')
    return true
  }

  const block = parsePasteTable(text)
  if (!block.length) return false

  const range = selectedRange.value
  const selectedIndex = selectedRowKey.value
    ? displayRows.value.findIndex(row => row.key === selectedRowKey.value)
    : -1
  const startRowIndex = range?.r1 ?? selectedIndex
  if (startRowIndex < 0) {
    push('请先选择起始单元格或整行', 'warning')
    return true
  }

  const fillSelection = Boolean(
    range
    && block.length === 1
    && block[0]?.length === 1
    && (range.r2 > range.r1 || range.c2 > range.c1),
  )
  const startColumnIndex = range?.c1 ?? 0
  const startVisible = visibleColumns.value.findIndex(entry => entry.index === startColumnIndex)
  const fallbackVisible = visibleColumns.value.findIndex(entry => entry.index >= startColumnIndex)
  const startVisibleIndex = startVisible >= 0 ? startVisible : fallbackVisible
  if (startVisibleIndex < 0) {
    push('目标列不可写，无法粘贴', 'warning')
    return true
  }
  const targetRowCount = fillSelection && range ? range.r2 - range.r1 + 1 : block.length
  const columnSlice = fillSelection && range
    ? visibleColumns.value.filter(entry => entry.index >= range.c1 && entry.index <= range.c2)
    : visibleColumns.value.slice(startVisibleIndex)
  const blockColumns = block.reduce((max, row) => Math.max(max, row.length), 0)
  // 生成列保留在可见列位置中并消耗对应值；隐藏列整体不参与粘贴
  const targetColumns = fillSelection ? columnSlice : columnSlice.slice(0, blockColumns)
  if (!targetColumns.some(entry => isWritable(entry.column))) {
    push('目标列不可写，无法粘贴', 'warning')
    return true
  }
  const targetWritableCount = targetColumns.filter(entry => isWritable(entry.column)).length
  const overflowColumns = Math.max(0, blockColumns - targetColumns.length)
  if (targetRowCount > MAX_PASTE_ROWS || targetRowCount * targetWritableCount > MAX_PASTE_CELLS) {
    push('粘贴内容过大，请分批粘贴', 'warning')
    return true
  }

  let written = 0
  let skipped = 0
  let created = 0
  for (let rowOffset = 0; rowOffset < targetRowCount; rowOffset += 1) {
    const row = displayRows.value[startRowIndex + rowOffset]
    if (row?.deleted) {
      skipped += targetColumns.length
      continue
    }

    let insertId: string | undefined
    if (!row) {
      const hasValue = targetColumns.some((entry, columnOffset) => (
        isWritable(entry.column)
        && (fillSelection ? block[0]?.[0] !== undefined : block[rowOffset]?.[columnOffset] !== undefined)
      ))
      if (!hasValue) {
        skipped += targetColumns.length
        continue
      }
      const result = workspace.addDraftInsert(current.id)
      if (!result.ok || !result.insertId) {
        skipped += targetColumns.length
        continue
      }
      insertId = result.insertId
      created += 1
    } else if (row.kind === 'insert') {
      insertId = row.insert?.id
    }

    for (let columnOffset = 0; columnOffset < targetColumns.length; columnOffset += 1) {
      const column = targetColumns[columnOffset].column
      if (!isWritable(column)) {
        skipped += 1
        continue
      }
      const textValue = fillSelection ? block[0]?.[0] : block[rowOffset]?.[columnOffset]
      if (textValue === undefined) {
        skipped += 1
        continue
      }
      // 已存在行的自增主键不能被空单元格改写，保留原值
      if (textValue === '' && row?.kind === 'existing' && isAutoIncrement(column)) {
        skipped += 1
        continue
      }
      const value = pastedCellValue(column, textValue)
      if (insertId) {
        workspace.setDraftInsertCell(current.id, insertId, column.name, value)
        written += 1
        continue
      }
      if (row?.kind === 'existing' && row.row) {
        const result = workspace.setDraftCell(current.id, row.rowKey, column.name, value, originalOf(row.row))
        if (result.ok) written += 1
        else skipped += 1
        continue
      }
      skipped += 1
    }
  }

  const parts = [`已粘贴 ${written} 个单元格`]
  if (created) parts.push(`新增 ${created} 行`)
  if (overflowColumns) parts.push(`${overflowColumns} 列超出表格范围未粘贴`)
  if (skipped) parts.push(`跳过 ${skipped} 个单元格`)
  push(parts.join(' · '), written ? 'success' : 'warning')
  return true
}

function onGridPaste(event: ClipboardEvent) {
  const target = event.target as HTMLElement | null
  if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
  const text = event.clipboardData?.getData('text/plain')
  if (!text) return
  event.preventDefault()
  pasteTableText(text)
}

function onGridKeydown(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'c') return
  const target = event.target as HTMLElement | null
  if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
  if (window.getSelection()?.toString()) return
  if (!selectedRange.value && !selectedRowKey.value && workspace.rawSelectedIndex < 0) return
  event.preventDefault()
  copySelection()
}

function pasteFromClipboard() {
  void navigator.clipboard.readText()
    .then(text => {
      if (!text) {
        push('剪贴板没有文本', 'warning')
        return
      }
      pasteTableText(text)
    })
    .catch(() => push('无法读取剪贴板，请使用 Ctrl/⌘+V', 'error'))
}

function openCellMenu(event: MouseEvent, row: DisplayRow, column: DbColumn) {
  const rowIndex = displayRows.value.findIndex(item => item.key === row.key)
  const columnIndex = columns.value.findIndex(item => item.name === column.name)
  const range = selectedRange.value
  const inRange = Boolean(range
    && rowIndex >= range.r1 && rowIndex <= range.r2
    && columnIndex >= range.c1 && columnIndex <= range.c2)
  if (!inRange) {
    cellAnchor.value = { rowKey: row.key, column: column.name }
    cellFocus.value = { rowKey: row.key, column: column.name }
    selectedRowKey.value = null
    workspace.selectRawRow(-1)
  }
  const nextRange = selectedRange.value
  const items: ContextItem[] = [
    { key: 'copy-cell', label: '复制单元格', action: () => copyCell(row, column) },
    { key: 'copy-row', label: '复制整行', action: () => copyRow(row) },
    { key: 'copy-insert', label: '复制为 INSERT', disabled: !tab.value?.database, action: () => void writeClipboard(rowInsertSql(row), 'INSERT 语句') },
    { key: 'copy-update', label: '复制为 UPDATE', disabled: !tab.value?.database, action: () => void writeClipboard(rowUpdateSql(row), 'UPDATE 语句') },
  ]
  if (nextRange && (nextRange.r1 !== nextRange.r2 || nextRange.c1 !== nextRange.c2)) {
    const copyColumnCount = visibleColumns.value
      .filter(entry => entry.index >= nextRange.c1 && entry.index <= nextRange.c2).length
    if (copyColumnCount) {
      items.push({
        key: 'copy-range',
        label: `复制选中区域（${nextRange.r2 - nextRange.r1 + 1} 行 × ${copyColumnCount} 列）`,
        action: () => copySelectedRange(),
      })
    }
  }
  items.push({ key: 'copy-column', label: '复制列名', action: () => void copyColumnName(column.name) })
  if (canEdit.value) {
    items.push(
      {
        key: 'edit-big',
        label: '编辑大文本 / JSON…',
        disabled: !isWritable(column),
        action: () => openBigEditor(row, column, columnIndex),
      },
      { key: 'divider-edit', label: '', divider: true },
      { key: 'paste', label: '粘贴（Ctrl/⌘+V）', action: pasteFromClipboard },
      {
        key: 'delete-rows',
        label: `删除选中行（${selectedRowCount()}）`,
        tone: 'danger',
        action: () => void deleteSelectedRows(),
      },
    )
  }
  cellMenu.value = { open: true, x: event.clientX, y: event.clientY, items }
}

function openRowMenu(event: MouseEvent, row: DisplayRow) {
  selectRow(row)
  const items: ContextItem[] = [
    { key: 'copy-row', label: '复制整行', action: () => copyRow(row) },
    { key: 'copy-insert', label: '复制为 INSERT', disabled: !tab.value?.database, action: () => void writeClipboard(rowInsertSql(row), 'INSERT 语句') },
    { key: 'copy-update', label: '复制为 UPDATE', disabled: !tab.value?.database, action: () => void writeClipboard(rowUpdateSql(row), 'UPDATE 语句') },
    {
      key: 'copy-row-header',
      label: '复制整行（含列名）',
      action: () => void writeClipboard(
        visibleColumns.value.map(entry => entry.column.name).join('\t') + '\n' + rowText(row),
        '整行（含列名）',
      ),
    },
  ]
  if (canEdit.value) {
    items.push(
      { key: 'divider-row', label: '', divider: true },
      { key: 'paste-row', label: '粘贴（Ctrl/⌘+V）', action: pasteFromClipboard },
      { key: 'delete-row', label: '标记删除此行', tone: 'danger', action: () => void deleteSelectedRows() },
    )
  }
  cellMenu.value = { open: true, x: event.clientX, y: event.clientY, items }
}

function deleteRow(row: DisplayRow) {
  const current = tab.value
  if (!current || current.committing || current.commitUnknown || !row.row) return
  workspace.toggleDraftDelete(current.id, row.rowKey, originalOf(row.row))
}

function selectedRowCount() {
  const range = selectedRange.value
  if (range) return range.r2 - range.r1 + 1
  return selectedRowKey.value ? 1 : 0
}

async function deleteSelectedRows() {
  const current = tab.value
  if (!current || !canEdit.value) return
  if (current.committing) {
    push('正在提交，请稍候', 'warning')
    return
  }
  if (current.loading) {
    push('正在加载数据，请稍候', 'warning')
    return
  }
  if (current.commitUnknown) {
    push('提交结果未知，请先刷新核对数据', 'warning')
    return
  }
  const range = selectedRange.value
  const selectedIndex = selectedRowKey.value
    ? displayRows.value.findIndex(row => row.key === selectedRowKey.value)
    : -1
  const start = range?.r1 ?? selectedIndex
  const end = range?.r2 ?? selectedIndex
  if (start < 0) return

  const targets = displayRows.value.slice(start, end + 1)
  const existing = targets.filter(row => row.kind === 'existing' && !row.deleted)
  const inserts = targets.filter(row => row.kind === 'insert')
  const total = existing.length + inserts.length
  if (!total) {
    push('选中的行已经删除或没有可删除的行', 'warning')
    return
  }

  const ok = await confirmDialog({
    title: '删除选中行',
    description: `将选中的 ${total} 行标记为删除（草稿），提交前不会写入数据库。`,
    confirmLabel: '标记删除',
    tone: 'danger',
  })
  if (!ok || !tab.value || tab.value.id !== current.id || current.committing) return

  for (const row of existing) {
    if (!row.row) continue
    workspace.toggleDraftDelete(current.id, row.rowKey, originalOf(row.row))
  }
  for (const row of inserts) {
    if (row.insert) workspace.removeDraftInsert(current.id, row.insert.id)
  }
  clearSelection()
  workspace.selectRawRow(-1)
  push(`已标记删除 ${total} 行`, 'success')
}

function restoreRow(row: DisplayRow) {
  deleteRow(row)
}

function undoRow(row: DisplayRow) {
  const current = tab.value
  if (!current || current.committing || current.commitUnknown) return
  workspace.undoDraftRow(current.id, row.rowKey)
}

function removeInsert(row: DisplayRow) {
  const current = tab.value
  if (!current || current.committing || current.commitUnknown || !row.insert) return
  workspace.removeDraftInsert(current.id, row.insert.id)
}

let stopResize: (() => void) | null = null

function startResize(column: DbColumn, event: MouseEvent) {
  const current = tab.value
  if (!current) return
  stopResize?.()
  editing.value = null

  const tabId = current.id
  const startX = event.clientX
  const startWidth = columnWidth(column)

  const move = (moveEvent: MouseEvent) => {
    const next = Math.max(100, Math.min(640, startWidth + moveEvent.clientX - startX))
    workspace.setTableColumnWidth(tabId, column.name, next)
  }
  const stop = () => {
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', stop)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    stopResize = null
  }

  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', stop)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  stopResize = stop
}

function resetColumnWidth(column: DbColumn) {
  const current = tab.value
  if (!current) return
  workspace.resetTableColumnWidth(current.id, column.name)
}

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  stopResize?.()
})

onMounted(() => {
  if (!container.value) return
  viewportWidth.value = container.value.clientWidth
  resizeObserver = new ResizeObserver(() => {
    if (container.value) viewportWidth.value = container.value.clientWidth
  })
  resizeObserver.observe(container.value)
  reloadMetaIfMissing()
})

function clearSelection() {
  cellAnchor.value = null
  cellFocus.value = null
  selectedRowKey.value = null
  cellMenu.value.open = false
}

watch(() => result.value?.rows, () => {
  editing.value = null
  clearSelection()
})
watch(() => tab.value?.id, () => {
  editing.value = null
  clearSelection()
  reloadMetaIfMissing()
})
watch(() => tab.value?.hiddenColumns, () => {
  editing.value = null
  clearSelection()
}, { deep: true })

/** 旧版本打开的标签可能没有表结构，进入时自动补读一次 */
function reloadMetaIfMissing() {
  const current = tab.value
  if (!current || current.meta || current.loading || current.committing) return
  void workspace.loadTablePage(current.id)
}
</script>

<template>
  <div
    v-if="tab"
    ref="container"
    class="tdg"
    tabindex="0"
    title="单击单元格选择；Shift+单击扩展选区；Ctrl/⌘+C 复制；Ctrl/⌘+V 粘贴；点击行号选择整行"
    @paste="onGridPaste"
    @keydown="onGridKeydown"
  >
    <table class="tdg-table" :style="{ minWidth: minWidth + 'px' }">
      <colgroup>
        <col class="tdg-col-gutter" />
        <col
          v-for="entry in visibleColumns"
          :key="'col-' + entry.index"
          :style="{ width: columnWidth(entry.column) + 'px' }"
        />
        <col class="tdg-col-filler" />
        <col v-if="canEdit" class="tdg-col-action" />
      </colgroup>

      <thead>
        <tr>
          <th class="tdg-th tdg-gutter" scope="col">#</th>
          <th
            v-for="entry in visibleColumns"
            :key="entry.column.name + '-' + entry.index"
            class="tdg-th"
            :class="{ 'is-sortable': true }"
            scope="col"
            :title="`${entry.column.name} · ${columnType(entry.column)}${columnComment(entry.column) ? ' · ' + columnComment(entry.column) : ''} · 点击排序`"
            @click="requestSort(entry.column.name, $event)"
          >
            <div class="tdg-th-inner">
              <div class="tdg-th-top">
                <div class="tdg-th-title">
                  <KeyRound
                    v-if="columnFlag(entry.column) === 'primary'"
                    :size="11"
                    :stroke-width="1.8"
                    class="tdg-col-flag is-primary"
                  />
                  <Hash
                    v-else-if="columnFlag(entry.column) === 'unique'"
                    :size="11"
                    :stroke-width="1.8"
                    class="tdg-col-flag is-unique"
                  />
                  <span class="tdg-col-name">{{ entry.column.name }}</span>
                  <span v-if="sortOf(entry.column.name) && sortOf(entry.column.name)!.total > 1" class="tdg-sort-badge">{{ sortOf(entry.column.name)!.position }}</span>
                </div>
                <div class="tdg-th-actions" @click.stop>
                  <button
                    class="tdg-sort-btn"
                    :class="{ 'is-active': sortOf(entry.column.name)?.direction === 'asc' }"
                    type="button"
                    title="升序"
                    @click.stop="requestSortDirection(entry.column.name, 'asc')"
                  >
                    <ArrowUp :size="10" :stroke-width="2" />
                  </button>
                  <button
                    class="tdg-sort-btn"
                    :class="{ 'is-active': sortOf(entry.column.name)?.direction === 'desc' }"
                    type="button"
                    title="降序"
                    @click.stop="requestSortDirection(entry.column.name, 'desc')"
                  >
                    <ArrowDown :size="10" :stroke-width="2" />
                  </button>
                  <PopoverMenu :items="columnMenu(entry.column)" trigger-class="tdg-menu-btn" title="列操作" aria-label="列操作">
                    <ChevronDown :size="12" :stroke-width="1.8" />
                  </PopoverMenu>
                </div>
              </div>
              <span class="tdg-col-type" :class="typeTone(entry.column)">{{ columnType(entry.column) }}</span>
              <span v-if="columnComment(entry.column)" class="tdg-col-comment" :title="columnComment(entry.column)">
                {{ columnComment(entry.column) }}
              </span>
            </div>
            <span
              class="tdg-resizer"
              title="拖动调整列宽，双击恢复自适应"
              @mousedown.stop.prevent="startResize(entry.column, $event)"
              @click.stop
              @dblclick.stop="resetColumnWidth(entry.column)"
            />
          </th>
          <th class="tdg-th tdg-filler" scope="col" />
          <th v-if="canEdit" class="tdg-th tdg-action-head" scope="col" />
        </tr>
      </thead>

      <tbody>
        <tr
          v-for="(row, rowIndex) in displayRows"
          :key="row.key"
          class="tdg-row"
          :class="{
            'is-selected': isRowSelected(row),
            'is-conflict': row.kind === 'existing' && conflictRowSet.has(row.rowKey),
            'is-deleted': row.deleted,
            'is-insert': row.kind === 'insert',
            'is-dirty': row.dirty && !row.deleted,
          }"
        >
          <td
            class="tdg-td tdg-gutter"
            title="单击选择整行"
            @click.stop="selectRow(row)"
            @contextmenu.prevent.stop="openRowMenu($event, row)"
          >
            <div class="tdg-cell-inner">
              <span v-if="row.kind === 'insert'" class="tdg-insert-mark">+</span>
              <span v-else class="cell-index">{{ row.index + 1 }}</span>
            </div>
          </td>

          <td
            v-for="entry in visibleColumns"
            :key="entry.column.name + '-' + entry.index"
            class="tdg-td"
            :class="{
              'is-right': isNumeric(entry.column),
              'is-draft': isDraft(row, entry.column.name),
              'is-cell-selected': isCellSelected(rowIndex, entry.index),
            }"
            :title="`${entry.column.name} · ${columnType(entry.column)}${isWritable(entry.column) ? '' : ' · 生成列'}`"
            @click.stop="selectCell(row, entry.column, $event)"
            @contextmenu.prevent.stop="openCellMenu($event, row, entry.column)"
            @dblclick.stop="startEdit(row, entry.column, entry.index)"
          >
            <div v-if="isEditing(row, entry.column.name)" class="tdg-editor" @click.stop @dblclick.stop>
              <input
                v-model="editingValue"
                :placeholder="editorPlaceholder"
                aria-label="单元格值"
                @input="onEditorInput"
                @keydown.enter.prevent="commitEdit"
                @keydown.esc.prevent="cancelEdit"
              />
              <button class="tdg-editor-btn" type="button" title="设为 NULL" @click="saveSpecial('null')">NULL</button>
              <button class="tdg-editor-btn" type="button" title="使用数据库默认值" @click="saveSpecial('default')">默认</button>
              <button class="tdg-editor-btn is-confirm" type="button" title="保存" @click="commitEdit">
                <Check :size="11" :stroke-width="2.2" />
              </button>
              <button class="tdg-editor-btn" type="button" title="取消" @click="cancelEdit">
                <X :size="11" :stroke-width="2" />
              </button>
            </div>
            <div v-else class="tdg-cell-inner">
              <span v-if="cellOf(row, entry.index).kind === 'null'" class="raw-null">NULL</span>
              <span v-else-if="cellOf(row, entry.index).kind === 'default'" class="tdg-default">DEFAULT</span>
              <span v-else class="raw-value" :class="{ 'is-num': isNumeric(entry.column) }">{{ cellOf(row, entry.index).value }}</span>
            </div>
          </td>

          <td class="tdg-td tdg-filler" />

          <td v-if="canEdit" class="tdg-td is-action">
            <div class="tdg-cell-inner">
              <button v-if="row.kind === 'insert'" class="tdg-action" type="button" title="移除新增行" @click.stop="removeInsert(row)">
                <X :size="11" :stroke-width="2" />
              </button>
              <button v-else-if="row.deleted" class="tdg-action" type="button" title="恢复此行" @click.stop="restoreRow(row)">
                <Undo2 :size="11" :stroke-width="2" />
              </button>
              <button v-else-if="row.dirty" class="tdg-action" type="button" title="撤销此行修改" @click.stop="undoRow(row)">
                <RotateCcw :size="11" :stroke-width="2" />
              </button>
              <button v-else class="tdg-action is-danger" type="button" title="删除此行（草稿）" @click.stop="deleteRow(row)">
                <Trash2 :size="11" :stroke-width="2" />
              </button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>

    <p v-if="!displayRows.length" class="tdg-empty" role="status">
      {{ canEdit ? '当前页没有数据，可点击「新增行」开始录入' : '当前页没有数据' }}
    </p>

    <ContextMenu
      :open="cellMenu.open"
      :x="cellMenu.x"
      :y="cellMenu.y"
      :items="cellMenu.items"
      @close="cellMenu.open = false"
    />

    <CellEditorDialog
      v-model:open="bigEditorOpen"
      :value="bigEditor?.value ?? ''"
      :column-name="bigEditor?.column ?? ''"
      :column-type="bigEditor?.columnType ?? ''"
      :is-json="bigEditor?.isJson ?? false"
      @save="saveBigEditor"
    />
  </div>
</template>