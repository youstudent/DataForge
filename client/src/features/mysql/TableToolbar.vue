<script setup lang="ts">
import { ChevronLeft, ChevronRight, Columns3, Eraser, Filter, Plus, RefreshCw, Upload, X } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import {
  dbTableAction,
  dbTableExport,
  dbTablePage,
  exportCancel,
  exportChunk,
  exportEnd,
  exportStart,
  hasDesktopExport,
  onTableExportProgress,
  type ExportFormat,
} from './db'
import { cancelTask, createTaskId } from '@/lib/tasks'
import ExportMenu from './ExportMenu.vue'
import TableImportDialog from './TableImportDialog.vue'
import { useWorkspace, type TableFilter } from './workspace'

const workspace = useWorkspace()
const { push } = useToast()

const tab = computed(() => workspace.activeTableTab)
const filterOpen = ref(false)
const columnPanelOpen = ref(false)
const importOpen = ref(false)
const exporting = ref(false)
const exportProgress = ref(0)
const exportTotal = ref(0)
const exportToken = ref('')
/** 游标导出任务标识：与分页导出的文件令牌分开管理 */
const exportTaskId = ref('')
let exportCancelled = false
const isDataView = computed(() => tab.value?.view !== 'structure')
const resultColumns = computed(() => workspace.rawResult?.columns ?? [])
const hiddenColumnCount = computed(() => resultColumns.value
  .filter(column => (tab.value?.hiddenColumns ?? []).includes(column.name)).length)
const visibleColumnCount = computed(() => resultColumns.value.length - hiddenColumnCount.value)
const hasActiveFilters = computed(() => (tab.value?.filters ?? []).length > 0)

interface DraftFilter extends TableFilter { key: number }
let draftSeq = 0
const draft = ref<DraftFilter[]>([])

function createDraft(filter: TableFilter): DraftFilter {
  draftSeq += 1
  return { ...filter, key: draftSeq }
}

const OPERATORS: { value: TableFilter['operator']; label: string }[] = [
  { value: 'contains', label: '包含' },
  { value: 'equals', label: '等于' },
  { value: 'notEquals', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'isNull', label: '为空' },
  { value: 'isNotNull', label: '不为空' },
]

const pageCount = computed(() => {
  const current = tab.value
  if (!current) return 1
  return Math.max(1, Math.ceil(current.total / current.pageSize))
})

const draftCount = computed(() => workspace.tableDraftSummary(tab.value?.id).total)
const draftSummary = computed(() => workspace.tableDraftSummary(tab.value?.id))
const connectionReady = computed(() => {
  const id = tab.value?.connectionId
  return Boolean(id && workspace.connections.some(item => item.id === id && item.status === 'connected'))
})
/** SQLite 库不支持 MySQL 的表设计器 / 字符集，但数据导入走同一套管道 */
const isSqlite = computed(() => {
  const id = tab.value?.connectionId
  return workspace.connections.find(item => item.id === id)?.source === 'sqlite'
})
/** 导入被引擎限制的原因：SQLite 直接支持，MySQL 需要 InnoDB 才能整体回滚 */
const importBlockedReason = computed(() => {
  const meta = tab.value?.meta
  if (!meta || meta.type !== 'table' || isSqlite.value) return ''
  return String(meta.engine || '').toLowerCase() === 'innodb' ? '' : '数据导入仅支持 InnoDB 引擎'
})
const commitBusy = ref(false)

const commitDetail = computed(() => {
  const summary = draftSummary.value
  const parts = []
  if (summary.changed) parts.push(`修改 ${summary.changed} 行`)
  if (summary.deleted) parts.push(`删除 ${summary.deleted} 行`)
  if (summary.inserted) parts.push(`新增 ${summary.inserted} 行`)
  return parts.join(' · ')
})

const identifierVisible = computed(() => {
  const identifier = tab.value?.meta?.identifier
  if (!identifier) return false
  if (!workspace.rawResult) return true
  const names = new Set(workspace.rawResult.columns.map(column => column.name))
  return identifier.columns.every(name => names.has(name))
})

const metaSummary = computed(() => {
  const meta = tab.value?.meta
  if (!meta) return ''
  if (meta.type === 'view') return ['视图', `${meta.columns.length} 列`].join(' · ')

  const parts = [meta.engine || '未知引擎', `${meta.columns.length} 列`]
  if (meta.primaryKey.length) parts.push(`主键 ${meta.primaryKey.join(', ')}`)
  else if (meta.identifier) parts.push(`唯一键 ${meta.identifier.columns.join(', ')}`)
  else parts.push('无唯一键')
  return parts.join(' · ')
})

function needsValue(operator: TableFilter['operator']) {
  return operator !== 'isNull' && operator !== 'isNotNull'
}

function openFilters() {
  const current = tab.value
  if (!current?.meta || current.committing) return
  draft.value = current.filters.map(filter => createDraft({ ...filter }))
  if (!draft.value.length) addFilter()
  columnPanelOpen.value = false
  filterOpen.value = true
}

function toggleColumnPanel() {
  const current = tab.value
  if (!current?.meta || current.committing) return
  columnPanelOpen.value = !columnPanelOpen.value
  if (columnPanelOpen.value) filterOpen.value = false
}

function canHideColumn(name: string) {
  const current = tab.value
  if (!current) return false
  return (current.hiddenColumns ?? []).includes(name) || visibleColumnCount.value > 1
}

function toggleColumn(name: string, event: Event) {
  const current = tab.value
  if (!current) return
  const checked = (event.target as HTMLInputElement).checked
  workspace.setTableColumnHidden(current.id, name, !checked)
}

function showAllColumns() {
  const current = tab.value
  if (current) workspace.showAllTableColumns(current.id)
}

function addFilter() {
  const meta = tab.value?.meta
  if (!meta?.columns.length) return
  draft.value.push(createDraft({ column: meta.columns[0].name, operator: 'contains', value: '' }))
}

function removeFilter(index: number) {
  draft.value.splice(index, 1)
}

async function confirmDiscard(action: () => void) {
  const current = tab.value
  if (!current || current.committing) return false
  if (draftCount.value === 0) {
    action()
    return true
  }
  const ok = await confirmDialog({
    title: '放弃未提交的修改',
    description: '当前页存在未提交的修改，继续将放弃这些修改。',
    detail: commitDetail.value,
    confirmLabel: '放弃并继续',
    tone: 'danger',
  })
  if (!ok) return false
  workspace.discardDraft(current.id)
  action()
  return true
}

function addRow() {
  const current = tab.value
  if (!current || current.committing || current.commitUnknown) return
  const result = workspace.addDraftInsert(current.id)
  if (!result.ok) push(result.reason, 'error')
}

async function discardDraft() {
  const current = tab.value
  if (!current || current.committing || draftCount.value === 0) return
  const ok = await confirmDialog({
    title: '放弃全部修改',
    description: '放弃当前页所有未提交的修改？',
    detail: commitDetail.value,
    confirmLabel: '放弃修改',
    tone: 'danger',
  })
  if (!ok) return
  workspace.discardDraft(current.id)
}

async function openCommit() {
  const current = tab.value
  if (!current || current.committing || current.commitUnknown || draftCount.value === 0) return
  const target = `${current.database ? current.database + '.' : ''}${current.table}`
  const sqlPreview = workspace.previewTableDraftSql(current.id)
  const detail = [commitDetail.value, sqlPreview].filter(Boolean).join('\n')
  const description = current.meta && current.meta.transactional === false
    ? `将 ${target} 的未提交修改写入数据库。该表引擎（${current.meta.engine || '非事务引擎'}）不支持事务，语句逐条生效，任一失败时已执行的修改无法回滚。`
    : `将 ${target} 的未提交修改写入数据库。整批在同一事务中提交，任一失败会全部回滚。`
  const ok = await confirmDialog({
    title: '提交表数据',
    description,
    detail,
    confirmLabel: '提交更改',
    tone: 'default',
  })
  if (!ok) return
  if (!tab.value || tab.value.id !== current.id) return
  await commitDraft()
}

async function commitDraft() {
  const current = tab.value
  if (!current || current.committing || current.commitUnknown || commitBusy.value) return
  commitBusy.value = true
  try {
    const result = await workspace.commitTableDraft(current.id)
    push(
      result.reason,
      result.ok
        ? 'success'
        : result.code === 'COMMIT_UNKNOWN' || result.code === 'PARTIAL' ? 'warning' : 'error',
    )
  } finally {
    commitBusy.value = false
  }
}

async function applyFilters() {
  if (!tab.value) return
  const filters = draft.value
    .filter(filter => filter.column)
    .map(filter => ({
      column: filter.column,
      operator: filter.operator,
      value: needsValue(filter.operator) ? (filter.value ?? '') : '',
    }))
  await confirmDiscard(() => {
    filterOpen.value = false
    void workspace.setTableFilters(filters).then(result => {
      if (!result.ok) push(result.reason, 'error')
    })
  })
}

async function clearFilters() {
  await confirmDiscard(() => {
    draft.value = []
    filterOpen.value = false
    void workspace.setTableFilters([]).then(result => {
      if (!result.ok) push(result.reason, 'error')
    })
  })
}

async function refresh() {
  const current = tab.value
  if (!current) return
  if (current.conflictRows.length && !current.commitUnknown) {
    const ok = await confirmDialog({
      title: '按最新数据刷新',
      description: '数据库中的部分行已被其他会话修改。刷新会读取最新值作为草稿的新基线并保留你的修改；再次提交会覆盖期间其他人的修改。',
      detail: commitDetail.value,
      confirmLabel: '刷新并保留修改',
    })
    if (!ok) return
    const result = await workspace.refreshTable(current.id, { rebaseConflict: true })
    push(result.reason, result.ok ? 'success' : 'error')
    return
  }
  await confirmDiscard(() => {
    void workspace.refreshTable().then(result => {
      if (!result.ok) push(result.reason, 'error')
    })
  })
}

async function prevPage() {
  const current = tab.value
  if (!current || current.page <= 1) return
  await confirmDiscard(() => {
    void workspace.changeTablePage(current.page - 1).then(result => {
      if (!result.ok) push(result.reason, 'error')
    })
  })
}

async function nextPage() {
  const current = tab.value
  if (!current || current.page >= pageCount.value) return
  await confirmDiscard(() => {
    void workspace.changeTablePage(current.page + 1).then(result => {
      if (!result.ok) push(result.reason, 'error')
    })
  })
}

async function changeSize(event: Event) {
  const select = event.target as HTMLSelectElement
  const size = Number(select.value)
  const applied = await confirmDiscard(() => {
    void workspace.setTablePageSize(size).then(result => {
      if (!result.ok) push(result.reason, 'error')
    })
  })
  if (!applied && tab.value) select.value = String(tab.value.pageSize)
}

/** 清空表内全部数据：主进程会二次确认，成功后刷新当前页与对象树 */
async function clearTable() {
  const current = tab.value
  if (!current || !current.connectionId || !current.database) return
  if (current.meta?.type !== 'table') return
  if (draftCount.value) {
    push('请先提交或放弃未提交修改，再清空表', 'warning')
    return
  }
  if (current.committing || current.commitUnknown || current.loading) return
  const result = await dbTableAction(current.connectionId, {
    action: 'truncate',
    database: current.database,
    table: current.table,
  })
  if (result.canceled) return
  if (!result.ok) {
    push(result.error ?? '清空表失败', 'error')
    return
  }
  void workspace.refreshTable(current.id)
  await workspace.loadDatabaseObjects(current.connectionId, current.database, true)
  push(`已清空表 ${current.table}`, 'success')
}

function openImport() {
  const current = tab.value
  if (!current?.meta || current.meta.type !== 'table') return
  if (current.committing || current.commitUnknown || current.loading || !connectionReady.value) return
  // SQLite 的插入本身就在事务里，不要求 InnoDB
  if (!isSqlite.value && String(current.meta.engine || '').toLowerCase() !== 'innodb') {
    push('数据导入仅支持 InnoDB 引擎，以保证失败时整体回滚', 'warning')
    return
  }
  if (draftCount.value) {
    push('请先提交或放弃未提交修改，再导入数据', 'warning')
    return
  }
  if (exporting.value) return
  importOpen.value = true
}

function onImported() {
  importOpen.value = false
  const current = tab.value
  if (!current) return
  void workspace.refreshTable(current.id).then(result => {
    if (!result.ok) push(result.reason, 'error')
  })
  if (current.connectionId && current.database) {
    void workspace.loadDatabaseObjects(current.connectionId, current.database, true)
  }
}

async function exportFullTable(format: ExportFormat = 'csv') {
  const current = tab.value
  if (!current?.meta || !current.connectionId || !current.database) return
  if (exporting.value || !connectionReady.value) return
  const label = format === 'xlsx' ? 'Excel' : format === 'json' ? 'JSON' : 'CSV'
  if (current.committing || current.commitUnknown || current.loading) return
  if (current.meta.type === 'table' && draftCount.value) {
    push('请先提交或放弃未提交修改，再导出全表', 'warning')
    return
  }
  if (!hasDesktopExport) {
    push('当前环境不支持流式导出', 'error')
    return
  }

  const safeName = `${current.database}.${current.table}`.replace(/[\\/:*?"<>|]/g, '_')
  // 与网格所见一致：带上当前筛选与排序，导出时排除用户隐藏的列
  const hidden = new Set(current.hiddenColumns ?? [])
  const hasFilters = (current.filters ?? []).length > 0

  // MySQL 走服务端游标：主进程一条 SELECT 流式读取并直接写文件
  if (!isSqlite.value) {
    const sourceColumns = resultColumns.value.length ? resultColumns.value : (current.meta?.columns ?? [])
    const columns = sourceColumns
      .filter(column => !hidden.has(column.name))
      .map(column => column.name)
    if (!columns.length) {
      push('所有列都被隐藏，没有可导出的内容', 'error')
      return
    }

    exporting.value = true
    exportCancelled = false
    exportProgress.value = 0
    exportTotal.value = 0
    const taskId = createTaskId('table-export')
    exportTaskId.value = taskId
    const unsubscribe = onTableExportProgress(payload => {
      if (payload.taskId === taskId) exportProgress.value = payload.rows
    })
    try {
      const result = await dbTableExport({
        connectionId: current.connectionId ?? '',
        database: current.database ?? '',
        table: current.table,
        columns,
        filters: current.filters ?? [],
        orderBy: current.orderBy,
        format,
        fileName: `${safeName}-${Date.now()}.${format}`,
        title: hasFilters ? `导出筛选结果 ${label}` : `导出全表 ${label}`,
        requestId: taskId,
      })
      if (result.canceled || exportCancelled) {
        push('已取消导出', 'warning')
        return
      }
      if (!result.ok) {
        push(result.error ?? '导出失败', 'error')
        return
      }
      const scope = hasFilters ? '已导出筛选结果' : '已导出'
      const truncated = result.truncated ? `（${result.truncated} 个超长单元格已截断）` : ''
      push(`${scope} ${(result.count ?? exportProgress.value).toLocaleString('en-US')} 行 ${label}${truncated} 至 ${result.path}`, 'success')
    } finally {
      unsubscribe()
      exportTaskId.value = ''
      exporting.value = false
    }
    return
  }

  const pageSize = 1000

  exporting.value = true
  exportCancelled = false
  exportProgress.value = 0
  exportTotal.value = 0
  exportToken.value = ''

  let started: Awaited<ReturnType<typeof exportStart>> | null = null
  let activeToken = ''

  try {
    let page = 1
    let first = true
    let visibleIndices: number[] = []

    while (!exportCancelled) {
      const result = await dbTablePage({
        connectionId: current.connectionId,
        database: current.database,
        table: current.table,
        page,
        pageSize,
        orderBy: current.orderBy,
        filters: current.filters ?? [],
        skipCount: !first,
      })
      if (!result.ok) throw new Error(result.error ?? '读取表数据失败')

      if (first) {
        exportTotal.value = result.total ?? current.total ?? 0
        // 用首屏真实返回的结果列决定表头：SELECT * 不返回 INVISIBLE 列，
        // 再排除用户隐藏列，保证导出列与界面可见列一致
        const resultColumns = result.columns ?? []
        visibleIndices = []
        const headerNames: string[] = []
        resultColumns.forEach((column, index) => {
          if (hidden.has(column.name)) return
          visibleIndices.push(index)
          headerNames.push(column.name)
        })
        if (!headerNames.length) throw new Error('所有列都被隐藏，没有可导出的内容')

        started = await exportStart(
          headerNames,
          `${safeName}-${Date.now()}.${format}`,
          hasFilters ? `导出筛选结果 ${label}` : `导出全表 ${label}`,
          format,
        )
        if (!started.ok || !started.token) {
          if (!started.canceled) push(started.error ?? '导出失败', 'error')
          return
        }
        exportToken.value = started.token
        activeToken = started.token
        first = false
      }

      if (exportCancelled) break
      const rows = (result.rows ?? []).map(row => visibleIndices.map(index => row[index] ?? null))
      if (rows.length) {
        const written = await exportChunk(activeToken, rows)
        if (!written.ok) throw new Error(written.error ?? `写入 ${label} 失败`)
        exportProgress.value += rows.length
      }
      if (rows.length < pageSize) break
      if (exportTotal.value && exportProgress.value >= exportTotal.value) break
      page += 1
    }

    if (exportCancelled) {
      if (started?.token) await exportCancel(started.token)
      push('已取消导出', 'warning')
      return
    }
    if (!activeToken) {
      push('导出已取消', 'warning')
      return
    }
    const done = await exportEnd(activeToken)
    if (!done.ok) {
      push(done.error ?? '导出失败', 'error')
      return
    }
    const scope = hasFilters ? '已导出筛选结果' : '已导出'
    const truncated = done.truncated ? `（${done.truncated} 个超长单元格已截断）` : ''
    push(`${scope} ${(done.count ?? exportProgress.value).toLocaleString('en-US')} 行 ${label}${truncated} 至 ${done.path}`, 'success')
  } catch (error) {
    if (started?.token) await exportCancel(started.token)
    push(error instanceof Error ? error.message : '导出失败', 'error')
  } finally {
    exporting.value = false
    exportToken.value = ''
  }
}

async function cancelExport() {
  exportCancelled = true
  if (exportTaskId.value) await cancelTask(exportTaskId.value)
  else if (exportToken.value) await exportCancel(exportToken.value)
  push('正在取消导出…', 'warning')
}

watch(() => tab.value?.id, () => {
  filterOpen.value = false
  columnPanelOpen.value = false
  importOpen.value = false
})

watch(() => tab.value?.view, view => {
  if (view === 'structure') {
    filterOpen.value = false
    columnPanelOpen.value = false
    importOpen.value = false
  }
})
</script>

<template>
  <div v-if="tab" class="table-toolbar">
    <div class="table-toolbar-main">
      <span
        class="table-toolbar-title"
        :title="(tab.database ? tab.database + '.' + tab.table : tab.table) + (metaSummary ? ' · ' + metaSummary : '')"
      >
        {{ tab.database ? tab.database + '.' : '' }}{{ tab.table }}
      </span>
      <div class="table-view-tabs" role="tablist" aria-label="表视图">
        <button
          class="table-view-tab"
          :class="{ 'is-active': isDataView }"
          type="button"
          role="tab"
          :aria-selected="isDataView"
          @click="workspace.setTableView(tab.id, 'data')"
        >数据</button>
        <button
          class="table-view-tab"
          :class="{ 'is-active': tab.view === 'structure' }"
          type="button"
          role="tab"
          :aria-selected="tab.view === 'structure'"
          @click="workspace.setTableView(tab.id, 'structure')"
        >结构</button>
      </div>
      <template v-if="isDataView">
      <span
        v-if="tab.meta && (!tab.meta.editable || !identifierVisible)"
        class="table-toolbar-tag is-readonly"
        :title="tab.meta.editable ? '唯一键列不在结果中，无法定位行' : tab.meta.readOnlyReason"
      >{{ tab.meta.editable ? '标识列不可见，无法编辑' : tab.meta.readOnlyReason }}</span>
      <span v-else-if="tab.meta" class="table-toolbar-tag is-editable">可编辑</span>
      <span v-if="draftCount" class="table-toolbar-tag is-draft">未提交 {{ draftCount }}</span>
      <span v-if="!connectionReady" class="table-toolbar-tag is-readonly">连接已断开</span>
      <span v-if="tab.commitUnknown" class="table-toolbar-tag is-conflict">结果未知</span>
      <span v-if="tab.conflictRows.length" class="table-toolbar-tag is-conflict">冲突 {{ tab.conflictRows.length }}</span>
      <span v-if="tab.loading" class="table-toolbar-tag is-loading">加载中…</span>
      <span v-if="tab.error" class="table-toolbar-error" :title="tab.error">{{ tab.error }}</span>

      <span class="table-toolbar-spacer" />

      <span class="table-toolbar-count">{{ tab.total.toLocaleString('en-US') }} 行 · {{ tab.page }}/{{ pageCount }}</span>
      <button
        v-if="tab.meta?.editable && identifierVisible"
        class="tool-btn"
        type="button"
        title="新增一行（草稿）"
        :disabled="tab.loading || tab.committing || tab.commitUnknown"
        @click="addRow"
      >
        <Plus :size="12" :stroke-width="1.8" />
        <span>新增行</span>
      </button>
      <button
        v-if="draftCount"
        class="tool-btn is-warning"
        type="button"
        title="放弃未提交修改"
        :disabled="tab.committing"
        @click="discardDraft"
      >放弃修改</button>
      <button
        v-if="draftCount && tab.meta?.editable && identifierVisible"
        class="tool-btn is-primary"
        type="button"
        :title="connectionReady ? '提交未提交的修改' : '连接已断开，请重新连接后提交'"
        :disabled="commitBusy || tab.committing || tab.loading || tab.commitUnknown || !connectionReady"
        @click="openCommit"
      >{{ commitBusy || tab.committing ? '提交中…' : '提交' }}</button>
      <button
        class="tool-btn"
        :class="{ 'is-active': filterOpen || tab.filters.length }"
        type="button"
        title="按字段筛选"
        :disabled="!tab.meta || tab.committing"
        @click="openFilters"
      >
        <Filter :size="12" :stroke-width="1.8" />
        <span>筛选</span>
        <span v-if="tab.filters.length">（{{ tab.filters.length }}）</span>
      </button>
      <button
        class="tool-btn"
        :class="{ 'is-active': columnPanelOpen || hiddenColumnCount }"
        type="button"
        title="显示或隐藏列"
        :disabled="!tab.meta || tab.committing"
        @click="toggleColumnPanel"
      >
        <Columns3 :size="12" :stroke-width="1.8" />
        <span>列</span>
        <span v-if="hiddenColumnCount">（{{ hiddenColumnCount }} 隐藏）</span>
      </button>
      <button
        class="tool-btn"
        type="button"
        title="清空表内所有数据（不可恢复）"
        :disabled="!tab.meta || tab.meta.type !== 'table' || tab.loading || tab.committing || tab.commitUnknown || draftCount > 0 || !connectionReady"
        @click="clearTable"
      >
        <Eraser :size="12" :stroke-width="1.8" />
        <span>清空</span>
      </button>
      <button
        class="tool-btn"
        type="button"
        :title="importBlockedReason || '从 CSV / Excel / JSON 文件导入数据'"
        :disabled="!tab.meta || tab.meta.type !== 'table' || tab.loading || tab.committing || tab.commitUnknown || draftCount > 0 || !connectionReady || exporting || Boolean(importBlockedReason)"
        @click="openImport"
      >
        <Upload :size="12" :stroke-width="1.8" />
        <span>导入</span>
      </button>
      <button
        v-if="exporting"
        class="tool-btn is-warning"
        type="button"
        title="点击取消全表导出"
        @click="cancelExport"
      >
        <X :size="12" :stroke-width="1.8" />
        <span>导出 {{ exportProgress.toLocaleString('en-US') }}{{ exportTotal ? ' / ' + exportTotal.toLocaleString('en-US') : '' }}</span>
      </button>
      <ExportMenu
        v-else
        :has-desktop="hasDesktopExport"
        label="导出"
        :title="hasActiveFilters
          ? '导出筛选结果（仅含当前筛选与可见列，分批流式写入）'
          : '导出全表（排除隐藏列，分批流式写入）'"
        :disabled="!tab.meta || tab.loading || tab.committing || tab.commitUnknown || !connectionReady || (tab.meta.type === 'table' && draftCount > 0)"
        @select="exportFullTable"
      />
      <button class="tool-btn" type="button" title="刷新当前页" :disabled="tab.committing" @click="refresh">
        <RefreshCw :size="12" :stroke-width="1.8" :class="{ 'is-spinning': tab.loading }" />
      </button>
      <button class="tool-btn" type="button" title="上一页" :disabled="tab.page <= 1 || tab.loading || tab.committing" @click="prevPage">
        <ChevronLeft :size="12" :stroke-width="1.8" />
      </button>
      <button class="tool-btn" type="button" title="下一页" :disabled="tab.page >= pageCount || tab.loading || tab.committing" @click="nextPage">
        <ChevronRight :size="12" :stroke-width="1.8" />
      </button>
      <select class="table-toolbar-size" :value="tab.pageSize" title="每页行数" aria-label="每页行数" :disabled="tab.committing" @change="changeSize">
        <option :value="50">50 行</option>
        <option :value="100">100 行</option>
        <option :value="200">200 行</option>
      </select>
      </template>
    </div>

    <div v-if="isDataView && columnPanelOpen" class="table-column-panel">
      <div class="table-column-head">
        <span>显示列</span>
        <span class="table-column-summary">{{ visibleColumnCount }}/{{ resultColumns.length }}</span>
        <span class="table-toolbar-spacer" />
        <button class="tool-btn" type="button" :disabled="!hiddenColumnCount" @click="showAllColumns">全部显示</button>
        <button class="tool-btn is-primary" type="button" @click="columnPanelOpen = false">完成</button>
      </div>
      <div v-if="resultColumns.length" class="table-column-list">
        <label
          v-for="column in resultColumns"
          :key="column.name"
          class="table-column-item"
          :class="{ 'is-hidden': tab.hiddenColumns?.includes(column.name) }"
        >
          <input
            type="checkbox"
            :checked="!tab.hiddenColumns?.includes(column.name)"
            :disabled="!canHideColumn(column.name)"
            :title="canHideColumn(column.name) ? undefined : '至少保留一列可见'"
            @change="toggleColumn(column.name, $event)"
          />
          <span class="table-column-name" :title="column.name">{{ column.name }}</span>
          <span class="table-column-type">{{ column.type }}</span>
        </label>
      </div>
      <p v-else class="table-column-empty">当前没有可显示的列</p>
    </div>

    <TableImportDialog
      v-if="tab"
      :open="importOpen"
      :connection-id="tab.connectionId ?? ''"
      :database="tab.database ?? ''"
      :table="tab.table"
      :columns="tab.meta?.columns ?? []"
      @close="importOpen = false"
      @applied="onImported"
    />

    <div v-if="isDataView && filterOpen" class="table-filter-panel">
      <div v-for="filter in draft" :key="filter.key" class="table-filter-row">
        <select v-model="filter.column" class="table-filter-field" aria-label="筛选字段">
          <option v-for="column in tab.meta?.columns ?? []" :key="column.name" :value="column.name">
            {{ column.name }} · {{ column.dataType }}
          </option>
        </select>
        <select v-model="filter.operator" class="table-filter-op" aria-label="筛选操作符">
          <option v-for="operator in OPERATORS" :key="operator.value" :value="operator.value">{{ operator.label }}</option>
        </select>
        <input
          v-if="needsValue(filter.operator)"
          v-model="filter.value"
          class="table-filter-value"
          type="text"
          placeholder="值"
          aria-label="筛选值"
          @keydown.enter.prevent="applyFilters"
        />
        <span v-else class="table-filter-null">无需值</span>
        <button class="tool-btn" type="button" title="移除条件" @click="removeFilter(draft.indexOf(filter))">
          <X :size="12" :stroke-width="1.8" />
        </button>
      </div>
      <div class="table-filter-actions">
        <button class="tool-btn" type="button" @click="addFilter">
          <Plus :size="12" :stroke-width="1.8" />
          <span>添加条件</span>
        </button>
        <span class="table-toolbar-spacer" />
        <button class="tool-btn" type="button" @click="clearFilters">清除筛选</button>
        <button class="tool-btn is-primary" type="button" @click="applyFilters">应用筛选</button>
      </div>
    </div>
  </div>
</template>