<script setup lang="ts">
import { Plus, Trash2, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { cancelTask, createTaskId } from '@/lib/tasks'
import {
  dbCharacterSets,
  dbListDatabases,
  dbListObjects,
  dbTableDesignApply,
  dbTableDesignPreview,
  dbTableMeta,
  dbTableStructure,
  onDesignProgress,
  type DbCharsetOption,
  type DbCollationOption,
  type DbColumnDefaultMode,
  type DbTableDesignPayload,
  type DbTableStructure,
  type DbTableStructureColumn,
  type DbTableStructureForeignKey,
  type DbTableStructureIndex,
  type DbTaskProgress,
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
  dataType: string
  length: string
  values: string
  unsigned: boolean
  nullable: boolean
  defaultMode: DbColumnDefaultMode
  defaultValue: string
  autoIncrement: boolean
  onUpdate: boolean
  comment: string
  characterSet: string | null
  collation: string | null
  generated: boolean
  generatedKind: 'virtual' | 'stored'
  generationExpression: string
  unsupported: boolean
}

interface EditableIndex {
  key: string
  originalName: string | null
  name: string
  unique: boolean
  columns: string[]
  type: string
  locked: boolean
  /** normal / fulltext / spatial */
  kind: 'normal' | 'fulltext' | 'spatial'
  using: '' | 'BTREE' | 'HASH'
  /** 列 key -> 前缀长度（普通索引才有效） */
  prefixes: Record<string, string>
}

interface EditableCheck {
  key: string
  originalName: string | null
  name: string
  expression: string
  enforced: boolean
}

interface EditableForeignKeyPair {
  key: string
  ref: string
}

interface EditableForeignKey {
  key: string
  originalName: string | null
  name: string
  refDatabase: string
  refTable: string
  pairs: EditableForeignKeyPair[]
  onUpdate: string
  onDelete: string
}

const TYPE_GROUPS = [
  { label: '整数', types: ['tinyint', 'smallint', 'mediumint', 'int', 'bigint'] },
  { label: '小数', types: ['decimal', 'float', 'double'] },
  { label: '字符串', types: ['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'] },
  { label: '日期时间', types: ['date', 'datetime', 'timestamp', 'time', 'year'] },
  { label: '其他', types: ['json', 'enum', 'set', 'boolean', 'bit', 'binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob'] },
]
const SUPPORTED_TYPES = new Set(TYPE_GROUPS.flatMap(group => group.types))
const INTEGER_TYPES = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'bigint'])
const NUMERIC_TYPES = new Set([...INTEGER_TYPES, 'decimal', 'float', 'double', 'bit'])
const STRING_TYPES = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'enum', 'set'])
const TIME_TYPES = new Set(['timestamp', 'datetime', 'time'])
const FK_ACTIONS = ['RESTRICT', 'CASCADE', 'SET NULL', 'NO ACTION']
const ENGINES = ['InnoDB', 'MyISAM', 'MEMORY', 'ARCHIVE', 'CSV']
const ROW_FORMATS = ['DEFAULT', 'DYNAMIC', 'COMPACT', 'COMPRESSED', 'REDUNDANT']

const loading = ref(false)
const loadFailed = ref(false)
const busy = ref(false)
const taskId = ref('')
const progress = ref<DbTaskProgress | null>(null)
const cancelling = ref(false)
let unsubscribeProgress: (() => void) | null = null
const error = ref('')
const tableName = ref('')
const comment = ref('')
const tableCharset = ref('')
const tableCollation = ref('')
const tableEngine = ref('')
const tableRowFormat = ref('')
const tableCharsets = ref<DbCharsetOption[]>([])
const tableCollations = ref<DbCollationOption[]>([])
const charsetsLoading = ref(false)
const charsetsError = ref('')
let charsetSequence = 0
const designColumns = ref<EditableColumn[]>([])
const designIndexes = ref<EditableIndex[]>([])
const designForeignKeys = ref<EditableForeignKey[]>([])
const designChecks = ref<EditableCheck[]>([])
const refDatabases = ref<string[]>([])
const refTables = ref<Record<string, string[]>>({})
const refColumns = ref<Record<string, string[]>>({})
const refLoading = ref<Record<string, boolean>>({})
const refErrors = ref<Record<string, string>>({})
const primaryKey = ref<string[]>([])
const loadedColumnNames = ref<string[]>([])
const loadedIndexNames = ref<string[]>([])
const loadedStructure = ref<DbTableStructure | null>(null)
const applyResults = ref<{ sql: string; ok: boolean; error?: string; detail?: string }[]>([])
let sequence = 0

const previewHint = computed(() => props.isNew ? '将生成 CREATE TABLE' : '将生成 ALTER TABLE')

/**
 * 表单快照：只收集会影响 DDL 的字段，忽略临时 key、引用表缓存等界面状态。
 * 用于判断「编辑已有表但什么都没改」，此时不允许生成 DDL。
 */
function formSnapshot() {
  const columnNameOf = (key: string) => designColumns.value.find(item => item.key === key)?.name || ''
  return JSON.stringify({
    table: tableName.value.trim(),
    comment: comment.value,
    charset: tableCharset.value,
    collation: tableCollation.value,
    engine: tableEngine.value,
    rowFormat: tableRowFormat.value,
    columns: designColumns.value.map(column => [
      column.originalName, column.name, column.dataType, column.length, column.values,
      column.unsigned, column.nullable, column.defaultMode, column.defaultValue,
      column.autoIncrement, column.onUpdate, column.comment,
      column.characterSet, column.collation,
      column.generated, column.generatedKind, column.generationExpression,
    ]),
    primaryKey: primaryKey.value.map(columnNameOf),
    indexes: designIndexes.value.map(index => [
      index.originalName, index.name, index.unique, index.kind, index.using,
      index.columns.map(columnNameOf),
      index.columns.map(key => String(index.prefixes[key] ?? '')),
    ]),
    checks: designChecks.value.map(check => [check.originalName, check.name, check.expression, check.enforced]),
    foreignKeys: designForeignKeys.value.map(foreign => [
      foreign.originalName, foreign.name,
      foreign.pairs.map(pair => columnNameOf(pair.key)),
      foreign.refDatabase, foreign.refTable,
      foreign.pairs.map(pair => pair.ref),
      foreign.onUpdate, foreign.onDelete,
    ]),
  })
}

const baselineSnapshot = ref('')
/** 新建表始终可提交；编辑已有表需要先产生实际修改 */
const dirty = computed(() => props.isNew || (baselineSnapshot.value !== '' && formSnapshot() !== baselineSnapshot.value))

const CHARSET_ORDER = ['utf8mb4', 'utf8mb3', 'utf8', 'latin1', 'gbk', 'gb18030', 'big5', 'ascii', 'binary']

const tableCharsetOptions = computed(() => {
  const list = [...tableCharsets.value]
  if (tableCharset.value && !list.some(item => item.name === tableCharset.value)) {
    list.unshift({
      name: tableCharset.value,
      defaultCollation: tableCollation.value,
      description: '当前表',
    })
  }
  return list.sort((a, b) => {
    const ai = CHARSET_ORDER.indexOf(a.name)
    const bi = CHARSET_ORDER.indexOf(b.name)
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.name.localeCompare(b.name)
  })
})

const tableCollationOptions = computed(() => {
  const list = tableCollations.value.filter(item => item.charset === tableCharset.value)
  if (tableCollation.value && !list.some(item => item.name === tableCollation.value)) {
    list.unshift({ name: tableCollation.value, charset: tableCharset.value, isDefault: false })
  }
  return list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
})

const tableCollationLabel = computed(() => {
  if (!tableCharset.value) return '跟随数据库默认'
  const option = tableCharsetOptions.value.find(item => item.name === tableCharset.value)
  return option?.defaultCollation ? `字符集默认（${option.defaultCollation}）` : '字符集默认'
})

async function loadTableCharsets() {
  const token = ++charsetSequence
  charsetsLoading.value = true
  charsetsError.value = ''
  const result = await dbCharacterSets(props.connectionId)
  if (token !== charsetSequence) return
  charsetsLoading.value = false
  if (!result.ok || !result.charsets?.length) {
    charsetsError.value = result.error || '读取服务端字符集失败'
    return
  }
  tableCharsets.value = result.charsets
  tableCollations.value = result.collations ?? []
}

function onTableCharsetChange() {
  if (!tableCharset.value) {
    tableCollation.value = ''
    return
  }
  const valid = tableCollation.value && tableCollations.value.some(item => (
    item.name === tableCollation.value && item.charset === tableCharset.value
  ))
  if (valid) return
  const option = tableCharsetOptions.value.find(item => item.name === tableCharset.value)
  tableCollation.value = option?.defaultCollation || ''
}

function nextKey(prefix: string) {
  sequence += 1
  return `${prefix}-${sequence}`
}

function parseEnumValues(columnType: string) {
  const start = columnType.indexOf('(')
  const end = columnType.lastIndexOf(')')
  if (start < 0 || end <= start) return []
  const body = columnType.slice(start + 1, end)
  const values: string[] = []
  const pattern = /'((?:[^']|'')*)'/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(body))) values.push(match[1].replace(/''/g, "'"))
  return values
}

function parseLength(column: DbTableStructureColumn) {
  const type = column.dataType.toLowerCase()
  if (type === 'enum' || type === 'set') return ''
  const match = /\(([^)]*)\)/.exec(column.columnType)
  return match ? match[1].replace(/\s+/g, '') : ''
}

function defaultModeFor(column: DbTableStructureColumn): DbColumnDefaultMode {
  if (column.defaultValue === null || column.defaultValue === undefined) return 'none'
  return /^(CURRENT_TIMESTAMP(?:\(\d+\))?|CURRENT_DATE|CURRENT_TIME|NULL)$/i.test(String(column.defaultValue))
    ? 'expression'
    : 'value'
}

function mapColumn(column: DbTableStructureColumn): EditableColumn {
  const dataType = column.dataType.toLowerCase()
  return {
    key: nextKey('col'),
    originalName: column.name,
    name: column.name,
    dataType,
    length: parseLength(column),
    values: parseEnumValues(column.columnType).join(', '),
    unsigned: /\bunsigned\b/i.test(column.columnType),
    nullable: column.nullable,
    defaultMode: defaultModeFor(column),
    defaultValue: column.defaultValue === null || column.defaultValue === undefined ? '' : String(column.defaultValue),
    autoIncrement: column.autoIncrement,
    onUpdate: column.onUpdate,
    comment: column.comment,
    characterSet: column.characterSet,
    collation: column.collation,
    generated: column.generated,
    generatedKind: /\bstored\b/i.test(String((column as { extra?: string }).extra || '')) ? 'stored' : 'virtual',
    generationExpression: String((column as { generationExpression?: string }).generationExpression || ''),
    unsupported: !SUPPORTED_TYPES.has(dataType),
  }
}

function mapIndex(index: DbTableStructureIndex, columnKeys: Map<string, string>): EditableIndex {
  const type = String(index.type || 'BTREE').toUpperCase()
  const kind: EditableIndex['kind'] = type === 'FULLTEXT' ? 'fulltext' : type === 'SPATIAL' ? 'spatial' : 'normal'
  const prefixes: Record<string, string> = {}
  for (const column of index.columns) {
    const key = columnKeys.get(column.name.toLowerCase())
    if (key && column.subPart != null) prefixes[key] = String(column.subPart)
  }
  return {
    key: nextKey('idx'),
    originalName: index.name,
    name: index.name,
    unique: index.unique,
    columns: index.columns
      .map(column => columnKeys.get(column.name.toLowerCase()))
      .filter((key): key is string => Boolean(key)),
    type,
    locked: !['BTREE', 'FULLTEXT', 'SPATIAL', 'HASH'].includes(type),
    kind,
    using: type === 'HASH' ? 'HASH' : type === 'BTREE' ? 'BTREE' : '',
    prefixes,
  }
}

function mapForeignKey(foreign: DbTableStructureForeignKey, columnKeys: Map<string, string>): EditableForeignKey {
  const pairs = foreign.columns.map((name, index) => ({
    key: columnKeys.get(name.toLowerCase()) || '',
    ref: foreign.refColumns[index] || '',
  })).filter(pair => Boolean(pair.key))
  return {
    key: nextKey('fk'),
    originalName: foreign.name,
    name: foreign.name,
    refDatabase: foreign.refDatabase || props.database,
    refTable: foreign.refTable || '',
    pairs,
    onUpdate: FK_ACTIONS.includes(String(foreign.onUpdate || '').toUpperCase()) ? String(foreign.onUpdate).toUpperCase() : 'RESTRICT',
    onDelete: FK_ACTIONS.includes(String(foreign.onDelete || '').toUpperCase()) ? String(foreign.onDelete).toUpperCase() : 'RESTRICT',
  }
}

async function loadRefDatabases() {
  const result = await dbListDatabases(props.connectionId)
  const list = result.ok && result.databases ? [...result.databases] : []
  if (props.database && !list.includes(props.database)) list.unshift(props.database)
  for (const foreign of designForeignKeys.value) {
    if (foreign.refDatabase && !list.includes(foreign.refDatabase)) list.unshift(foreign.refDatabase)
  }
  refDatabases.value = list
}

function refTableKey(database: string) {
  return `tables:${database}`
}

function refColumnKey(foreign: EditableForeignKey) {
  return `columns:${foreign.refDatabase}.${foreign.refTable}`
}

async function loadRefTables(database: string) {
  if (!database) return
  const key = refTableKey(database)
  if (refTables.value[database] || refLoading.value[key]) return
  refLoading.value = { ...refLoading.value, [key]: true }
  refErrors.value = { ...refErrors.value, [key]: '' }
  const result = await dbListObjects(props.connectionId, database)
  refLoading.value = { ...refLoading.value, [key]: false }
  if (!result.ok || !result.objects) {
    refErrors.value = { ...refErrors.value, [key]: result.error || '读取表列表失败' }
    return
  }
  refTables.value = {
    ...refTables.value,
    [database]: result.objects.tables.map(table => table.name),
  }
}

function isNewSelfReference(foreign: EditableForeignKey) {
  return props.isNew
    && foreign.refDatabase === props.database
    && Boolean(tableName.value.trim())
    && foreign.refTable === tableName.value.trim()
}

async function loadRefColumns(foreign: EditableForeignKey) {
  if (!foreign.refDatabase || !foreign.refTable || isNewSelfReference(foreign)) return
  const key = refColumnKey(foreign)
  if (refColumns.value[key] || refLoading.value[key]) return
  foreign.refTable = foreign.refTable.trim()
  refLoading.value = { ...refLoading.value, [key]: true }
  refErrors.value = { ...refErrors.value, [key]: '' }
  const result = await dbTableMeta(props.connectionId, foreign.refDatabase, foreign.refTable)
  refLoading.value = { ...refLoading.value, [key]: false }
  if (!result.ok || !result.meta) {
    refErrors.value = { ...refErrors.value, [key]: result.error || '读取引用字段失败' }
    return
  }
  refColumns.value = {
    ...refColumns.value,
    [key]: result.meta.columns.map(column => column.name),
  }
}

function refDatabaseOptions(foreign: EditableForeignKey) {
  const list = [...refDatabases.value]
  if (foreign.refDatabase && !list.includes(foreign.refDatabase)) list.unshift(foreign.refDatabase)
  return list
}

function refTableOptions(foreign: EditableForeignKey) {
  const list = [...(refTables.value[foreign.refDatabase] || [])]
  if (props.isNew && tableName.value.trim() && foreign.refDatabase === props.database) {
    const ownTable = tableName.value.trim()
    if (!list.includes(ownTable)) list.unshift(ownTable)
  }
  if (foreign.refTable && !list.includes(foreign.refTable)) list.unshift(foreign.refTable)
  return list
}

function refColumnOptions(foreign: EditableForeignKey) {
  const list = [...(refColumns.value[refColumnKey(foreign)] || [])]
  if (props.isNew && foreign.refDatabase === props.database && foreign.refTable === tableName.value.trim()) {
    for (const column of designColumns.value) {
      const name = column.name.trim()
      if (name && !list.includes(name)) list.unshift(name)
    }
  }
  for (const pair of foreign.pairs) {
    if (pair.ref && !list.includes(pair.ref)) list.unshift(pair.ref)
  }
  return list
}

function onRefDatabaseChange(foreign: EditableForeignKey) {
  foreign.refTable = ''
  for (const pair of foreign.pairs) pair.ref = ''
  void loadRefTables(foreign.refDatabase)
}

function onRefTableChange(foreign: EditableForeignKey) {
  for (const pair of foreign.pairs) pair.ref = ''
  if (!isNewSelfReference(foreign)) void loadRefColumns(foreign)
}

function toggleForeignKeyColumn(foreign: EditableForeignKey, key: string) {
  const index = foreign.pairs.findIndex(pair => pair.key === key)
  if (index >= 0) {
    foreign.pairs.splice(index, 1)
  } else {
    foreign.pairs.push({ key, ref: '' })
  }
}

function addForeignKey() {
  let index = designForeignKeys.value.length + 1
  let name = `fk_${index}`
  const names = new Set(designForeignKeys.value.map(foreign => foreign.name.toLowerCase()))
  while (names.has(name.toLowerCase())) {
    index += 1
    name = `fk_${index}`
  }
  const foreign: EditableForeignKey = {
    key: nextKey('fk'),
    originalName: null,
    name,
    refDatabase: props.database,
    refTable: '',
    pairs: [],
    onUpdate: 'RESTRICT',
    onDelete: 'RESTRICT',
  }
  designForeignKeys.value.push(foreign)
  void loadRefTables(foreign.refDatabase)
}

function addCheck() {
  let index = designChecks.value.length + 1
  let name = `chk_${index}`
  const names = new Set(designChecks.value.map(check => check.name.toLowerCase()))
  while (names.has(name.toLowerCase())) {
    index += 1
    name = `chk_${index}`
  }
  designChecks.value.push({
    key: nextKey('chk'),
    originalName: null,
    name,
    expression: '',
    enforced: true,
  })
}

function removeCheck(check: EditableCheck) {
  designChecks.value = designChecks.value.filter(item => item.key !== check.key)
}

function removeForeignKey(foreign: EditableForeignKey) {
  designForeignKeys.value = designForeignKeys.value.filter(item => item.key !== foreign.key)
}

function initializeFromStructure(structure: DbTableStructure) {
  tableName.value = structure.table
  comment.value = structure.comment
  tableCharset.value = structure.charset || ''
  tableCollation.value = structure.collation || ''
  tableEngine.value = structure.engine || ''
  tableRowFormat.value = String(structure.rowFormat || '').toUpperCase()
  designColumns.value = structure.columns.map(mapColumn)
  designChecks.value = (structure.checks ?? []).map(check => ({
    key: nextKey('chk'),
    originalName: check.name,
    name: check.name,
    expression: check.expression,
    enforced: check.enforced !== false,
  }))
  const columnKeys = new Map(designColumns.value.map(column => [column.name.toLowerCase(), column.key]))
  primaryKey.value = (structure.indexes.find(index => index.primary)?.columns ?? [])
    .map(column => columnKeys.get(column.name.toLowerCase()))
    .filter((key): key is string => Boolean(key))
  designIndexes.value = structure.indexes
    .filter(index => !index.primary)
    .map(index => mapIndex(index, columnKeys))
  designForeignKeys.value = (structure.foreignKeys ?? []).map(foreign => mapForeignKey(foreign, columnKeys))
  for (const foreign of designForeignKeys.value) {
    void loadRefTables(foreign.refDatabase)
    void loadRefColumns(foreign)
  }
  loadedColumnNames.value = structure.columns.map(column => column.name)
  loadedIndexNames.value = structure.indexes.filter(index => !index.primary).map(index => index.name)
}

function createBlankColumn(name: string): EditableColumn {
  return {
    key: nextKey('col'),
    originalName: null,
    name,
    dataType: 'varchar',
    length: '255',
    values: '',
    unsigned: false,
    nullable: true,
    defaultMode: 'none',
    defaultValue: '',
    autoIncrement: false,
    onUpdate: false,
    comment: '',
    characterSet: null,
    collation: null,
    generated: false,
    generatedKind: 'virtual',
    generationExpression: '',
    unsupported: false,
  }
}

function initializeNew() {
  tableName.value = ''
  comment.value = ''
  tableCharset.value = ''
  tableCollation.value = ''
  tableEngine.value = 'InnoDB'
  tableRowFormat.value = 'DYNAMIC'
  designChecks.value = []
  const id: EditableColumn = {
    ...createBlankColumn('id'),
    dataType: 'int',
    length: '',
    nullable: false,
    autoIncrement: true,
  }
  designColumns.value = [id]
  primaryKey.value = [id.key]
  designIndexes.value = []
  designForeignKeys.value = []
  designChecks.value = []
  loadedColumnNames.value = []
  loadedIndexNames.value = []
}

async function initialize() {
  loading.value = true
  loadFailed.value = false
  busy.value = false
  error.value = ''
  applyResults.value = []
  tableName.value = ''
  comment.value = ''
  tableCharset.value = ''
  tableCollation.value = ''
  tableCharsets.value = []
  tableCollations.value = []
  charsetsLoading.value = false
  charsetsError.value = ''
  refDatabases.value = []
  void loadTableCharsets()
  void loadRefDatabases()
  designColumns.value = []
  designIndexes.value = []
  designForeignKeys.value = []
  refTables.value = {}
  refColumns.value = {}
  refLoading.value = {}
  refErrors.value = {}
  primaryKey.value = []
  loadedColumnNames.value = []
  loadedIndexNames.value = []
  loadedStructure.value = null
  baselineSnapshot.value = ''

  try {
    if (props.isNew) {
      initializeNew()
      return
    }
    if (!props.table) {
      error.value = '缺少要设计的表名'
      loadFailed.value = true
      return
    }
    const result = await dbTableStructure(props.connectionId, props.database, props.table)
    if (!result.ok || !result.structure) {
      error.value = result.error ?? '读取表结构失败'
      loadFailed.value = true
      return
    }
    if (result.structure.isView) {
      error.value = '视图不支持修改结构'
      loadFailed.value = true
      return
    }
    loadedStructure.value = result.structure
    initializeFromStructure(result.structure)
    // 结构回填完成后记录基线，之后任何改动都能与它对比
    baselineSnapshot.value = formSnapshot()
  } finally {
    loading.value = false
  }
}

watch(open, value => { if (value) void initialize() }, { immediate: true })

const typeGroups = TYPE_GROUPS

function isEnumType(type: string) {
  return type === 'enum' || type === 'set'
}

function needsLength(type: string) {
  return INTEGER_TYPES.has(type)
    || ['decimal', 'float', 'double', 'char', 'varchar', 'binary', 'varbinary', 'bit', 'timestamp', 'datetime', 'time'].includes(type)
}

function lengthPlaceholder(type: string) {
  if (type === 'decimal') return '10,2'
  if (type === 'bit') return '1'
  if (['timestamp', 'datetime', 'time'].includes(type)) return '0-6（可选）'
  if (INTEGER_TYPES.has(type) || ['float', 'double'].includes(type)) return '可选'
  return '255'
}

function columnLocked(column: EditableColumn) {
  return column.unsupported
}

function columnInLockedIndex(column: EditableColumn) {
  return designIndexes.value.some(index => index.locked && index.columns.includes(column.key))
}

function columnNameLocked(column: EditableColumn) {
  return columnLocked(column) || columnInLockedIndex(column)
}

function columnByKey(key: string) {
  return designColumns.value.find(column => column.key === key)
}

function columnLabel(key: string) {
  return columnByKey(key)?.name.trim() || '未命名字段'
}

function onTypeChange(column: EditableColumn) {
  if (column.unsupported) return
  const type = column.dataType
  if (!NUMERIC_TYPES.has(type)) column.unsigned = false
  if (!INTEGER_TYPES.has(type)) column.autoIncrement = false
  if (!TIME_TYPES.has(type)) column.onUpdate = false
  if (!STRING_TYPES.has(type)) {
    column.characterSet = null
    column.collation = null
  }
  if (isEnumType(type)) {
    column.length = ''
  } else if (['char', 'varchar', 'binary', 'varbinary'].includes(type)) {
    column.length = '255'
  } else if (type === 'decimal') {
    column.length = '10,2'
  } else if (type === 'bit') {
    column.length = '1'
  } else {
    column.length = ''
  }
}

function onAutoIncrement(column: EditableColumn, event: Event) {
  const checked = (event.target as HTMLInputElement).checked
  if (checked) {
    for (const item of designColumns.value) item.autoIncrement = item.key === column.key
    column.nullable = false
    column.defaultMode = 'none'
    column.defaultValue = ''
  } else {
    column.autoIncrement = false
  }
}

function addColumn() {
  let index = designColumns.value.length + 1
  let name = `column_${index}`
  const names = new Set(designColumns.value.map(column => column.name.toLowerCase()))
  while (names.has(name.toLowerCase())) {
    index += 1
    name = `column_${index}`
  }
  designColumns.value.push(createBlankColumn(name))
}

function removeColumn(column: EditableColumn) {
  if (columnInLockedIndex(column)) {
    push('该字段被全文/空间索引使用，暂不支持在设计器中删除', 'warning')
    return
  }
  designColumns.value = designColumns.value.filter(item => item.key !== column.key)
  primaryKey.value = primaryKey.value.filter(key => key !== column.key)
  designIndexes.value = designIndexes.value.map(index => ({
    ...index,
    columns: index.columns.filter(key => key !== column.key),
  }))
  for (const foreign of designForeignKeys.value) {
    foreign.pairs = foreign.pairs.filter(pair => pair.key !== column.key)
  }
}

function togglePrimary(key: string) {
  if (primaryKey.value.includes(key)) {
    primaryKey.value = primaryKey.value.filter(item => item !== key)
    return
  }
  const column = columnByKey(key)
  if (column) column.nullable = false
  primaryKey.value = [...primaryKey.value, key]
}

function addIndex() {
  let index = designIndexes.value.length + 1
  let name = `idx_${index}`
  const names = new Set(designIndexes.value.map(item => item.name.toLowerCase()))
  while (names.has(name.toLowerCase())) {
    index += 1
    name = `idx_${index}`
  }
  const first = designColumns.value.find(column => column.name.trim() && !column.generated)
  designIndexes.value.push({
    key: nextKey('idx'),
    originalName: null,
    name,
    unique: false,
    columns: first ? [first.key] : [],
    type: 'BTREE',
    locked: false,
    kind: 'normal',
    using: 'BTREE',
    prefixes: {},
  })
}

function removeIndex(index: EditableIndex) {
  if (index.locked) return
  designIndexes.value = designIndexes.value.filter(item => item.key !== index.key)
}

function toggleIndexColumn(index: EditableIndex, key: string) {
  if (index.locked) return
  if (index.columns.includes(key)) {
    index.columns = index.columns.filter(item => item !== key)
  } else {
    index.columns = [...index.columns, key]
  }
}

function buildPayload(): DbTableDesignPayload | null {
  error.value = ''
  const failValidation = (message: string) => {
    error.value = message
    push(message, 'error')
    return null
  }
  const name = tableName.value.trim()
  if (!name) {
    return failValidation('请输入表名')
  }
  const columns = designColumns.value
  if (!columns.length) {
    return failValidation('至少需要一个字段')
  }
  const names = new Set<string>()
  for (const column of columns) {
    const columnName = column.name.trim()
    if (!columnName) {
      return failValidation('字段名不能为空')
    }
    const key = columnName.toLowerCase()
    if (names.has(key)) {
      return failValidation(`字段 ${columnName} 重复`)
    }
    names.add(key)
    if (column.generated && !column.generationExpression.trim()) {
      return failValidation(`生成列 ${columnName} 需要填写表达式`)
    }
    if (column.generated && column.autoIncrement) {
      return failValidation(`生成列 ${columnName} 不能自增`)
    }
  }
  const indexNames = new Set<string>()
  for (const index of designIndexes.value) {
    const indexName = index.name.trim()
    if (!indexName) {
      return failValidation('索引名不能为空')
    }
    const key = indexName.toLowerCase()
    if (indexNames.has(key)) {
      return failValidation(`索引 ${indexName} 重复`)
    }
    indexNames.add(key)
    if (!index.columns.length) {
      return failValidation(`索引 ${indexName} 至少需要一个字段`)
    }
  }
  const checkNames = new Set<string>()
  for (const check of designChecks.value) {
    const checkName = check.name.trim()
    if (!checkName) {
      return failValidation('CHECK 约束名不能为空')
    }
    const key = checkName.toLowerCase()
    if (checkNames.has(key)) {
      return failValidation(`CHECK 约束 ${checkName} 重复`)
    }
    checkNames.add(key)
    if (!check.expression.trim()) {
      return failValidation(`CHECK 约束 ${checkName} 需要填写表达式`)
    }
  }
  const foreignKeyNames = new Set<string>()
  for (const foreign of designForeignKeys.value) {
    const foreignName = foreign.name.trim()
    if (!foreignName) {
      return failValidation('外键名不能为空')
    }
    const key = foreignName.toLowerCase()
    if (foreignKeyNames.has(key)) {
      return failValidation(`外键 ${foreignName} 重复`)
    }
    foreignKeyNames.add(key)
    if (!foreign.pairs.length) {
      return failValidation(`外键 ${foreignName} 至少需要一个字段`)
    }
    if (!foreign.refDatabase.trim() || !foreign.refTable.trim()) {
      return failValidation(`外键 ${foreignName} 需要选择引用数据库和引用表`)
    }
    for (const pair of foreign.pairs) {
      if (!columnByKey(pair.key)) {
        return failValidation(`外键 ${foreignName} 包含已删除的字段`)
      }
      if (!pair.ref.trim()) {
        return failValidation(`外键 ${foreignName} 需要为每个本地字段选择引用字段`)
      }
    }
  }

  const payloadColumns = columns.map(column => ({
    originalName: column.originalName,
    name: column.name.trim(),
    dataType: column.dataType,
    length: column.length.trim(),
    values: isEnumType(column.dataType)
      ? column.values.split(',').map(value => value.trim()).filter(Boolean)
      : [],
    unsigned: column.unsigned,
    nullable: column.nullable,
    defaultMode: column.defaultMode,
    defaultValue: column.defaultValue,
    autoIncrement: column.autoIncrement,
    onUpdate: column.onUpdate,
    comment: column.comment,
    characterSet: column.characterSet,
    collation: column.collation,
    generated: column.generated,
    generatedKind: column.generatedKind,
    generationExpression: column.generationExpression.trim(),
  }))

  return {
    connectionId: props.connectionId,
    database: props.database,
    table: name,
    originalTable: props.isNew ? null : props.table,
    isNew: Boolean(props.isNew),
    columns: payloadColumns,
    primaryKey: primaryKey.value
      .map(key => columnByKey(key)?.name.trim())
      .filter((value): value is string => Boolean(value)),
    indexes: designIndexes.value.map(index => {
      const keys = index.columns.filter(key => Boolean(columnByKey(key)))
      return {
        originalName: index.originalName,
        name: index.name.trim(),
        unique: index.kind === 'normal' ? index.unique : false,
        kind: index.kind,
        using: index.kind === 'normal' ? index.using : '',
        columns: keys.map(key => columnByKey(key)?.name.trim()).filter((value): value is string => Boolean(value)),
        prefixes: keys.map(key => {
          if (index.kind !== 'normal') return null
          const value = Number(index.prefixes[key])
          return Number.isFinite(value) && value > 0 ? Math.floor(value) : null
        }),
      }
    }),
    checks: designChecks.value.map(check => ({
      originalName: check.originalName,
      name: check.name.trim(),
      expression: check.expression.trim(),
      enforced: check.enforced,
    })),
    foreignKeys: designForeignKeys.value.map(foreign => ({
      originalName: foreign.originalName,
      name: foreign.name.trim(),
      columns: foreign.pairs
        .map(pair => columnByKey(pair.key)?.name.trim())
        .filter((value): value is string => Boolean(value)),
      refDatabase: foreign.refDatabase.trim(),
      refTable: foreign.refTable.trim(),
      refColumns: foreign.pairs.map(pair => pair.ref.trim()),
      onUpdate: foreign.onUpdate,
      onDelete: foreign.onDelete,
    })),
    engine: tableEngine.value || '',
    rowFormat: tableRowFormat.value || '',
    charset: tableCharset.value.trim() || null,
    collation: tableCollation.value.trim() || null,
    comment: comment.value,
    originalColumns: loadedColumnNames.value,
    originalIndexes: loadedIndexNames.value,
    originalStructure: props.isNew ? null : loadedStructure.value,
  }
}

const progressText = computed(() => {
  const item = progress.value
  if (!item || !item.total) return '正在执行表结构变更…'
  return `正在执行第 ${item.current ?? 0} / ${item.total} 条语句`
})

async function cancelDesign() {
  if (!taskId.value || cancelling.value) return
  cancelling.value = true
  const result = await cancelTask(taskId.value)
  if (!result.ok) {
    cancelling.value = false
    push(result.error || '取消失败，请稍候', 'warning')
  }
}

async function submit() {
  if (loading.value || busy.value || loadFailed.value) return
  if (!props.isNew && !dirty.value) {
    push('没有任何修改，无需生成 DDL', 'warning')
    return
  }
  const payload = buildPayload()
  if (!payload) return
  busy.value = true
  error.value = ''
  applyResults.value = []
  try {
    const preview = await dbTableDesignPreview(payload)
    if (!preview.ok) {
      error.value = preview.error ?? '生成表结构变更失败'
      push(error.value, 'error')
      return
    }
    if (!preview.statements?.length) {
      push('没有检测到结构变更', 'warning')
      return
    }
    const warnings = preview.warnings ?? []
    const detail = [
      warnings.length ? '注意事项：\n' + warnings.map(warning => '• ' + warning).join('\n') : '',
      preview.sql ?? '',
    ].filter(Boolean).join('\n\n')
    const ok = await confirmDialog({
      title: props.isNew ? '创建表' : '执行表结构变更',
      description: `${props.database}.${preview.targetTable ?? payload.table} · DDL 会隐式提交，执行失败可能只完成部分变更。`,
      detail,
      confirmLabel: props.isNew ? '创建表' : '执行变更',
      tone: 'danger',
    })
    if (!ok) return

    taskId.value = createTaskId('table-design')
    progress.value = null
    cancelling.value = false
    const applied = await dbTableDesignApply(payload, preview.applyToken, taskId.value)
    if (applied.canceled) {
      error.value = applied.error ?? '表结构变更已取消'
      applyResults.value = applied.results ?? []
      push(error.value, 'warning')
      return
    }
    if (!applied.ok) {
      error.value = applied.error ?? '执行表结构变更失败'
      applyResults.value = applied.results ?? []
      push(error.value, 'error')
      return
    }
    push(props.isNew ? `表 ${applied.targetTable ?? payload.table} 已创建` : '表结构已更新', 'success')
    emit('applied', {
      table: applied.targetTable ?? payload.table,
      renamed: Boolean(applied.renamed),
      isNew: Boolean(props.isNew),
    })
    open.value = false
  } finally {
    busy.value = false
    taskId.value = ''
    cancelling.value = false
  }
}

onMounted(() => {
  unsubscribeProgress = onDesignProgress(payload => {
    if (!taskId.value || payload.taskId !== taskId.value) return
    progress.value = payload
  })
})

onBeforeUnmount(() => {
  unsubscribeProgress?.()
  unsubscribeProgress = null
})

function close() {
  if (busy.value) return
  open.value = false
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="designer-scrim" @mousedown.self="close">
        <div class="designer-dialog" role="dialog" aria-modal="true" :aria-label="isNew ? '新建表' : '编辑表结构'">
          <header class="designer-head">
            <div class="designer-heading">
              <span class="designer-title">{{ isNew ? '新建表' : '编辑表结构' }}</span>
              <span class="designer-subtitle">{{ database }}{{ isNew ? '' : '.' + (tableName || table) }} · {{ previewHint }} · 可设置表默认字符集和排序规则</span>
            </div>
            <button class="designer-close" type="button" title="关闭" aria-label="关闭" :disabled="busy" @click="close">
              <X :size="13" :stroke-width="1.9" />
            </button>
          </header>

          <div class="designer-body">
            <div v-if="loading" class="designer-empty">正在读取表结构…</div>
            <div v-else-if="loadFailed" class="designer-error">
              {{ error }}
              <button class="tool-btn" type="button" @click="initialize">重试</button>
            </div>
            <template v-else>
              <div class="designer-basics">
                <label class="designer-field">
                  <span>表名</span>
                  <input v-model="tableName" class="designer-input" type="text" :disabled="busy" spellcheck="false" />
                </label>
                <label class="designer-field is-grow">
                  <span>表注释</span>
                  <input v-model="comment" class="designer-input" type="text" :disabled="busy" spellcheck="false" placeholder="可选" />
                </label>
              </div>

              <div class="designer-basics">
                <label class="designer-field">
                  <span>默认字符集</span>
                  <select
                    v-model="tableCharset"
                    class="designer-select"
                    :disabled="busy || charsetsLoading"
                    @change="onTableCharsetChange"
                  >
                    <option v-if="isNew || !tableCharset" value="">跟随数据库默认</option>
                    <option v-for="item in tableCharsetOptions" :key="item.name" :value="item.name">
                      {{ item.name }}<template v-if="item.description"> · {{ item.description }}</template>
                    </option>
                  </select>
                </label>
                <label class="designer-field is-grow">
                  <span>默认排序规则</span>
                  <select
                    v-model="tableCollation"
                    class="designer-select"
                    :disabled="busy || charsetsLoading || !tableCharset"
                  >
                    <option v-if="isNew || !tableCharset || !tableCollation" value="">{{ tableCollationLabel }}</option>
                    <option v-for="item in tableCollationOptions" :key="item.name" :value="item.name">
                      {{ item.name }}<template v-if="item.isDefault"> · 默认</template>
                    </option>
                  </select>
                </label>
              </div>

              <div class="designer-basics">
                <label class="designer-field">
                  <span>存储引擎</span>
                  <select v-model="tableEngine" class="designer-select" :disabled="busy">
                    <option v-if="tableEngine && !ENGINES.includes(tableEngine)" :value="tableEngine">{{ tableEngine }}（当前）</option>
                    <option v-for="engine in ENGINES" :key="engine" :value="engine">{{ engine }}</option>
                  </select>
                </label>
                <label class="designer-field is-grow">
                  <span>行格式</span>
                  <select v-model="tableRowFormat" class="designer-select" :disabled="busy">
                    <option v-for="format in ROW_FORMATS" :key="format" :value="format">{{ format }}</option>
                  </select>
                </label>
              </div>
              <p class="designer-hint">切换引擎或行格式会重建表，大表可能耗时较长；MyISAM 不支持事务与外键。</p>

              <p v-if="charsetsLoading" class="designer-hint">正在读取服务端字符集…</p>
              <p v-else-if="charsetsError" class="designer-hint is-warn">
                {{ charsetsError }}，{{ isNew ? '将继承数据库默认字符集' : '表字符集保持当前值' }}
                <button class="tool-btn" type="button" :disabled="busy" @click="loadTableCharsets">重试</button>
              </p>
              <p v-else class="designer-hint">修改表默认字符集/排序规则只影响新建字段，已有字段不会自动转换</p>

              <section class="designer-section">
                <header class="designer-section-head">
                  <h3>字段 <span class="designer-count">{{ designColumns.length }}</span></h3>
                  <button class="tool-btn" type="button" :disabled="busy" @click="addColumn">
                    <Plus :size="12" :stroke-width="1.8" />
                    <span>添加字段</span>
                  </button>
                </header>

                <div class="designer-columns">
                  <div v-for="(column, index) in designColumns" :key="column.key" class="designer-column">
                    <div class="designer-column-main">
                      <span class="designer-order">{{ index + 1 }}</span>
                      <input
                        v-model="column.name"
                        class="designer-input is-name"
                        type="text"
                        spellcheck="false"
                        aria-label="字段名"
                        :disabled="busy || columnNameLocked(column)"
                      />
                      <select
                        v-model="column.dataType"
                        class="designer-select is-type"
                        aria-label="字段类型"
                        :disabled="busy || columnLocked(column)"
                        @change="onTypeChange(column)"
                      >
                        <optgroup v-for="group in typeGroups" :key="group.label" :label="group.label">
                          <option v-for="type in group.types" :key="type" :value="type">{{ type }}</option>
                        </optgroup>
                        <option v-if="column.unsupported" :value="column.dataType">{{ column.dataType }}（只读）</option>
                      </select>
                      <input
                        v-if="isEnumType(column.dataType)"
                        v-model="column.values"
                        class="designer-input is-length"
                        type="text"
                        placeholder="a, b"
                        aria-label="枚举值"
                        :disabled="busy || columnLocked(column)"
                      />
                      <input
                        v-else-if="needsLength(column.dataType)"
                        v-model="column.length"
                        class="designer-input is-length"
                        type="text"
                        :placeholder="lengthPlaceholder(column.dataType)"
                        aria-label="长度或精度"
                        :disabled="busy || columnLocked(column)"
                      />
                      <label class="designer-check">
                        <input
                          v-model="column.generated"
                          type="checkbox"
                          :disabled="busy || column.unsupported || column.autoIncrement"
                        />
                        <span>生成列</span>
                      </label>
                      <span v-if="column.unsupported" class="designer-badge is-warn">只读类型</span>
                      <button
                        class="designer-icon-btn"
                        type="button"
                        title="删除字段"
                        aria-label="删除字段"
                        :disabled="busy"
                        @click="removeColumn(column)"
                      ><Trash2 :size="12" :stroke-width="1.8" /></button>
                    </div>

                    <div v-if="column.generated" class="designer-column-generated">
                      <input
                        v-model="column.generationExpression"
                        class="designer-input is-expression"
                        type="text"
                        spellcheck="false"
                        placeholder="生成表达式，例如 char_length(`name`)"
                        aria-label="生成列表达式"
                        :disabled="busy"
                      />
                      <select v-model="column.generatedKind" class="designer-select is-gen-kind" :disabled="busy" aria-label="生成列存储方式">
                        <option value="virtual">VIRTUAL</option>
                        <option value="stored">STORED</option>
                      </select>
                    </div>

                    <div class="designer-column-flags">
                      <label class="designer-check">
                        <input v-model="column.nullable" type="checkbox" :disabled="busy || columnLocked(column) || column.autoIncrement || primaryKey.includes(column.key)" />
                        <span>可空</span>
                      </label>
                      <label v-if="NUMERIC_TYPES.has(column.dataType)" class="designer-check">
                        <input v-model="column.unsigned" type="checkbox" :disabled="busy || columnLocked(column)" />
                        <span>unsigned</span>
                      </label>
                      <label v-if="INTEGER_TYPES.has(column.dataType)" class="designer-check">
                        <input
                          type="checkbox"
                          :checked="column.autoIncrement"
                          :disabled="busy || columnLocked(column) || column.generated"
                          @change="onAutoIncrement(column, $event)"
                        />
                        <span>自增</span>
                      </label>
                      <label v-if="TIME_TYPES.has(column.dataType)" class="designer-check">
                        <input v-model="column.onUpdate" type="checkbox" :disabled="busy || columnLocked(column) || column.generated" />
                        <span>on update</span>
                      </label>
                      <label class="designer-check is-default">
                        <span>默认</span>
                        <select
                          v-model="column.defaultMode"
                          class="designer-select is-default-mode"
                          :disabled="busy || columnLocked(column) || column.autoIncrement || column.generated"
                        >
                          <option value="none">无</option>
                          <option value="null">NULL</option>
                          <option value="value">固定值</option>
                          <option value="expression">表达式</option>
                        </select>
                        <input
                          v-if="column.defaultMode === 'value' || column.defaultMode === 'expression'"
                          v-model="column.defaultValue"
                          class="designer-input is-default-value"
                          type="text"
                          :placeholder="column.defaultMode === 'expression' ? 'CURRENT_TIMESTAMP' : '默认值'"
                          :disabled="busy || columnLocked(column) || column.autoIncrement || column.generated"
                        />
                      </label>
                      <label v-if="STRING_TYPES.has(column.dataType)" class="designer-check is-column-charset">
                        <span>字符集</span>
                        <select
                          v-model="column.characterSet"
                          class="designer-select is-charset"
                          :disabled="busy || columnLocked(column) || column.generated"
                          @change="column.collation = null"
                        >
                          <option value="">表默认</option>
                          <option v-for="item in tableCharsetOptions" :key="item.name" :value="item.name">{{ item.name }}</option>
                        </select>
                      </label>
                      <input
                        v-model="column.comment"
                        class="designer-input is-comment"
                        type="text"
                        placeholder="字段备注"
                        :disabled="busy || columnLocked(column)"
                      />
                    </div>
                  </div>
                </div>
              </section>

              <section class="designer-section">
                <header class="designer-section-head">
                  <h3>主键</h3>
                </header>
                <div class="designer-key-list">
                  <template v-for="column in designColumns" :key="column.key">
                    <label v-if="column.name.trim()" class="designer-check is-key">
                      <input
                        type="checkbox"
                        :checked="primaryKey.includes(column.key)"
                        :disabled="busy || column.generated"
                        @change="togglePrimary(column.key)"
                      />
                      <span>{{ column.name }}</span>
                    </label>
                  </template>
                  <span v-if="!designColumns.some(column => column.name.trim())" class="designer-muted">先添加字段</span>
                </div>
                <div v-if="primaryKey.length" class="designer-order-line">
                  顺序：{{ primaryKey.map(columnLabel).join(' → ') }}
                </div>
              </section>

              <section class="designer-section">
                <header class="designer-section-head">
                  <h3>索引 <span class="designer-count">{{ designIndexes.length }}</span></h3>
                  <button class="tool-btn" type="button" :disabled="busy" @click="addIndex">
                    <Plus :size="12" :stroke-width="1.8" />
                    <span>添加索引</span>
                  </button>
                </header>

                <div v-if="!designIndexes.length" class="designer-empty is-small">暂无普通索引</div>
                <div v-for="index in designIndexes" :key="index.key" class="designer-index">
                  <div class="designer-index-main">
                    <input
                      v-model="index.name"
                      class="designer-input is-index-name"
                      type="text"
                      aria-label="索引名"
                      :disabled="busy || index.locked"
                    />
                    <select v-model="index.kind" class="designer-select is-index-kind" :disabled="busy || index.locked" aria-label="索引类型">
                      <option value="normal">普通</option>
                      <option value="fulltext">FULLTEXT</option>
                      <option value="spatial">SPATIAL</option>
                    </select>
                    <label v-if="index.kind === 'normal'" class="designer-check">
                      <input v-model="index.unique" type="checkbox" :disabled="busy || index.locked" />
                      <span>唯一</span>
                    </label>
                    <select
                      v-if="index.kind === 'normal'"
                      v-model="index.using"
                      class="designer-select is-index-using"
                      :disabled="busy || index.locked"
                      aria-label="索引算法"
                    >
                      <option value="">默认算法</option>
                      <option value="BTREE">BTREE</option>
                      <option value="HASH">HASH</option>
                    </select>
                    <span v-if="index.locked" class="designer-badge is-warn">{{ index.type }}</span>
                    <button
                      class="designer-icon-btn"
                      type="button"
                      title="删除索引"
                      aria-label="删除索引"
                      :disabled="busy || index.locked"
                      @click="removeIndex(index)"
                    ><Trash2 :size="12" :stroke-width="1.8" /></button>
                  </div>
                  <div class="designer-index-columns">
                    <template v-for="column in designColumns" :key="column.key">
                      <label v-if="column.name.trim()" class="designer-check">
                        <input
                          type="checkbox"
                          :checked="index.columns.includes(column.key)"
                          :disabled="busy || index.locked"
                          @change="toggleIndexColumn(index, column.key)"
                        />
                        <span>{{ column.name }}</span>
                      </label>
                    </template>
                  </div>
                  <div v-if="index.columns.length" class="designer-order-line">
                    顺序：{{ index.columns.map(columnLabel).join(' → ') }}
                  </div>
                  <div v-if="index.columns.length && index.kind === 'normal'" class="designer-index-prefixes">
                    <span class="designer-muted">前缀长度</span>
                    <label v-for="key in index.columns" :key="key" class="designer-prefix">
                      <span>{{ columnLabel(key) }}</span>
                      <input
                        v-model="index.prefixes[key]"
                        class="designer-input is-prefix"
                        type="text"
                        inputmode="numeric"
                        placeholder="全长"
                        :disabled="busy || index.locked"
                      />
                    </label>
                  </div>
                </div>
              </section>

              <section class="designer-section">
                <header class="designer-section-head">
                  <h3>CHECK 约束 <span class="designer-count">{{ designChecks.length }}</span></h3>
                  <button class="tool-btn" type="button" :disabled="busy" @click="addCheck">
                    <Plus :size="12" :stroke-width="1.8" />
                    <span>添加约束</span>
                  </button>
                </header>

                <div v-if="!designChecks.length" class="designer-empty is-small">暂无 CHECK 约束（需要 MySQL 8.0.16+）</div>
                <div v-for="check in designChecks" :key="check.key" class="designer-check-item">
                  <input
                    v-model="check.name"
                    class="designer-input is-check-name"
                    type="text"
                    aria-label="约束名"
                    :disabled="busy"
                  />
                  <input
                    v-model="check.expression"
                    class="designer-input is-check-expression"
                    type="text"
                    spellcheck="false"
                    placeholder="表达式，例如 char_length(`name`) > 0"
                    aria-label="约束表达式"
                    :disabled="busy"
                  />
                  <label class="designer-check">
                    <input v-model="check.enforced" type="checkbox" :disabled="busy" />
                    <span>强制</span>
                  </label>
                  <button
                    class="designer-icon-btn"
                    type="button"
                    title="删除约束"
                    aria-label="删除约束"
                    :disabled="busy"
                    @click="removeCheck(check)"
                  ><Trash2 :size="12" :stroke-width="1.8" /></button>
                </div>
              </section>

              <section class="designer-section">
                <header class="designer-section-head">
                  <h3>外键 <span class="designer-count">{{ designForeignKeys.length }}</span></h3>
                  <button class="tool-btn" type="button" :disabled="busy" @click="addForeignKey">
                    <Plus :size="12" :stroke-width="1.8" />
                    <span>添加外键</span>
                  </button>
                </header>

                <div v-if="!designForeignKeys.length" class="designer-empty is-small">暂无外键</div>
                <div v-for="foreign in designForeignKeys" :key="foreign.key" class="designer-index designer-fk">
                  <div class="designer-fk-head">
                    <input
                      v-model="foreign.name"
                      class="designer-input is-index-name"
                      type="text"
                      aria-label="外键名"
                      :disabled="busy"
                    />
                    <span class="designer-fk-label">引用</span>
                    <select
                      v-model="foreign.refDatabase"
                      class="designer-select is-fk-target"
                      aria-label="引用数据库"
                      :disabled="busy"
                      @change="onRefDatabaseChange(foreign)"
                    >
                      <option v-for="db in refDatabaseOptions(foreign)" :key="db" :value="db">{{ db }}</option>
                    </select>
                    <span class="designer-fk-separator">.</span>
                    <select
                      v-model="foreign.refTable"
                      class="designer-select is-fk-target"
                      aria-label="引用表"
                      :disabled="busy || !foreign.refDatabase"
                      @change="onRefTableChange(foreign)"
                    >
                      <option value="">选择表</option>
                      <option v-for="name in refTableOptions(foreign)" :key="name" :value="name">{{ name }}</option>
                    </select>
                    <button
                      class="designer-icon-btn"
                      type="button"
                      title="删除外键"
                      aria-label="删除外键"
                      :disabled="busy"
                      @click="removeForeignKey(foreign)"
                    ><Trash2 :size="12" :stroke-width="1.8" /></button>
                  </div>

                  <div v-if="refLoading[refTableKey(foreign.refDatabase)]" class="designer-fk-status">正在读取引用表…</div>
                  <div v-else-if="refErrors[refTableKey(foreign.refDatabase)]" class="designer-fk-status is-error">
                    {{ refErrors[refTableKey(foreign.refDatabase)] }}
                    <button class="tool-btn" type="button" :disabled="busy" @click="loadRefTables(foreign.refDatabase)">重试</button>
                  </div>

                  <div class="designer-index-columns">
                    <template v-for="column in designColumns" :key="column.key">
                      <label v-if="column.name.trim()" class="designer-check">
                        <input
                          type="checkbox"
                          :checked="foreign.pairs.some(pair => pair.key === column.key)"
                          :disabled="busy"
                          @change="toggleForeignKeyColumn(foreign, column.key)"
                        />
                        <span>{{ column.name }}</span>
                      </label>
                    </template>
                  </div>

                  <div v-if="!foreign.pairs.length" class="designer-order-line">先选择本地字段</div>
                  <div v-else class="designer-fk-pairs">
                    <div v-for="pair in foreign.pairs" :key="pair.key" class="designer-fk-pair">
                      <span class="designer-fk-local">{{ columnLabel(pair.key) }}</span>
                      <span class="designer-fk-separator">→</span>
                      <select
                        v-model="pair.ref"
                        class="designer-select"
                        :disabled="busy || !foreign.refTable"
                        aria-label="引用字段"
                      >
                        <option value="">选择引用字段</option>
                        <option v-for="name in refColumnOptions(foreign)" :key="name" :value="name">{{ name }}</option>
                      </select>
                    </div>
                  </div>

                  <div v-if="foreign.refTable && !isNewSelfReference(foreign) && refLoading[refColumnKey(foreign)]" class="designer-fk-status">正在读取引用字段…</div>
                  <div v-else-if="foreign.refTable && !isNewSelfReference(foreign) && refErrors[refColumnKey(foreign)]" class="designer-fk-status is-error">
                    {{ refErrors[refColumnKey(foreign)] }}
                    <button class="tool-btn" type="button" :disabled="busy" @click="loadRefColumns(foreign)">重试</button>
                  </div>

                  <div class="designer-fk-actions">
                    <label class="designer-fk-action">
                      <span>ON DELETE</span>
                      <select v-model="foreign.onDelete" class="designer-select" :disabled="busy">
                        <option v-for="action in FK_ACTIONS" :key="action" :value="action">{{ action }}</option>
                      </select>
                    </label>
                    <label class="designer-fk-action">
                      <span>ON UPDATE</span>
                      <select v-model="foreign.onUpdate" class="designer-select" :disabled="busy">
                        <option v-for="action in FK_ACTIONS" :key="action" :value="action">{{ action }}</option>
                      </select>
                    </label>
                  </div>
                </div>
                <p class="designer-hint">外键变更会先移除再重建；依赖字段被删除或修改时会自动移除相关外键</p>
              </section>

              <div v-if="busy && taskId" class="task-progress" role="status" aria-live="polite">
                <div class="task-progress-head">
                  <span class="task-progress-text">{{ progressText }}</span>
                  <span class="set-hint">{{ cancelling ? '正在取消…' : '中断后已执行的语句无法回滚' }}</span>
                </div>
                <div class="task-progress-bar is-indeterminate"><span /></div>
                <code v-if="progress?.sql" class="task-progress-sql">{{ progress.sql }}</code>
              </div>

              <div v-if="error" class="designer-error">{{ error }}</div>
              <div v-if="applyResults.length" class="designer-results">
                <div v-for="(item, index) in applyResults" :key="index" class="designer-result" :class="{ 'is-error': !item.ok }">
                  <span class="designer-result-state">{{ item.ok ? '成功' : '失败' }}</span>
                  <code>{{ item.sql }}</code>
                  <span v-if="item.error" class="designer-result-error">{{ item.error }}</span>
                </div>
              </div>
            </template>
          </div>

          <footer class="designer-foot">
            <span class="designer-hint">
              {{ !isNew && !loading && !dirty ? '没有任何修改，预览与执行已禁用。' : 'DDL 不支持事务回滚；执行前会展示生成的 SQL。' }}
            </span>
            <div class="designer-actions">
              <button v-if="busy && taskId" class="dlg-btn" type="button" :disabled="cancelling" @click="cancelDesign">
                {{ cancelling ? '取消中…' : '中断执行' }}
              </button>
              <button v-else class="dlg-btn" type="button" :disabled="busy" @click="close">取消</button>
              <button
                class="dlg-btn is-primary"
                type="button"
                :disabled="loading || busy || loadFailed || (!isNew && !dirty)"
                :title="!isNew && !dirty ? '没有任何修改，无需生成 DDL' : ''"
                @click="submit"
              >
                {{ busy ? '处理中…' : (isNew ? '预览并创建' : '预览并执行') }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>