<script setup lang="ts">
import { Copy, Search, Square, X } from 'lucide-vue-next'
import { ref } from 'vue'
import { computed, onBeforeUnmount } from 'vue'
import { useToast } from '@/composables/useToast'
import { exportCancel, exportChunk, exportEnd, exportStart, hasDesktopExport, type ExportFormat } from './db'
import ExportMenu from './ExportMenu.vue'
import RawResultGrid from './RawResultGrid.vue'
import TableDataGrid from './TableDataGrid.vue'
import TableStructurePane from './TableStructurePane.vue'
import TableToolbar from './TableToolbar.vue'
import { useWorkspace, type RawResult } from './workspace'

const workspace = useWorkspace()
const { push } = useToast()
const isRedis = computed(() => workspace.activeConnection?.source === 'redis')

const exporting = ref(false)
const exportProgress = ref(0)
const exportTotal = ref(0)
const exportToken = ref('')
let exportCancelled = false

const hasResult = computed(() => Boolean(
  workspace.rawResult
  && (workspace.rawResult.columns.length > 0 || workspace.rawResult.rows.length > 0),
))
const isStructure = computed(() => Boolean(workspace.activeTableTab && workspace.activeTableTab.view === 'structure'))

/** 结果区关键字过滤：只作用于原始查询结果（分页浏览由服务端查询控制） */
const keyword = ref('')
/** 实际参与过滤的关键字：输入后防抖，避免大结果集每次按键都全表扫描 */
const activeKeyword = ref('')
let keywordTimer: ReturnType<typeof setTimeout> | null = null
const SEARCH_DEBOUNCE = 180

function scheduleSearch() {
  if (keywordTimer) clearTimeout(keywordTimer)
  keywordTimer = setTimeout(() => {
    keywordTimer = null
    activeKeyword.value = keyword.value.trim()
  }, SEARCH_DEBOUNCE)
}

function clearKeyword() {
  if (keywordTimer) clearTimeout(keywordTimer)
  keywordTimer = null
  keyword.value = ''
  activeKeyword.value = ''
}

onBeforeUnmount(() => {
  if (keywordTimer) clearTimeout(keywordTimer)
})

const searchable = computed(() => Boolean(
  workspace.rawResult
  && workspace.resultTab === 'result'
  && !workspace.activeTableTab
  && !isStructure.value,
))
const filteredResult = computed<RawResult | null>(() => {
  const raw = workspace.rawResult
  if (!raw || !searchable.value) return raw
  const needle = activeKeyword.value
  if (!needle) return raw
  return {
    ...raw,
    rows: raw.rows.filter(row => row.some(cell => cell !== null && String(cell).toLowerCase().includes(needle))),
  }
})
const matchedRows = computed(() => filteredResult.value?.rows.length ?? 0)

const execution = computed(() => {
  if (workspace.activeTableTab?.loading) return '加载中…'
  if (workspace.streaming) {
    return workspace.rawSets.length > 1
      ? `接收中 · ${workspace.rawSets.length} 个结果集`
      : `接收中 · ${workspace.totalRows} 行`
  }
  const raw = workspace.rawResult
  if (!raw) return '尚未执行'
  return `${raw.rows.length} 行 · ${raw.elapsed}`
})

const emptyHint = computed(() => {
  if (workspace.activeTableTab) {
    if (workspace.activeTableTab.error) return workspace.activeTableTab.error
    return workspace.activeTableTab.loading ? '正在加载数据…' : '当前页没有数据'
  }
  if (!workspace.activeConnection) return '尚未连接数据库，请先在左侧新建并连接'
  return '运行查询后在此查看结果'
})

/** Redis 多命令的结果集用命令文本作标签；SQL 多结果集保持“结果集 N” */
function setLabel(set: RawResult, index: number) {
  if (!isRedis.value) return `结果集 ${index + 1}`
  const text = (set.statement || '').replace(/\s+/g, ' ').trim()
  if (!text) return `结果集 ${index + 1}`
  return text.length > 32 ? text.slice(0, 32) + '…' : text
}

function rawDelimited(delimiter: ',' | '\t') {
  const raw = workspace.rawResult
  if (!raw) return ''
  const cell = (value: string | number | null) => {
    const text = value === null ? '' : String(value)
    return delimiter === ',' ? `"${text.replace(/"/g, '""')}"` : text
  }
  return [raw.columns.map(column => column.name).join(delimiter), ...raw.rows.map(row => row.map(cell).join(delimiter))].join('\n')
}

function download(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

const EXPORT_LABEL: Record<ExportFormat, string> = { csv: 'CSV', json: 'JSON', xlsx: 'Excel' }

function resultRowsAsObjects(raw: RawResult) {
  return raw.rows.map(row => {
    const item: Record<string, unknown> = {}
    raw.columns.forEach((column, index) => { item[column.name] = row[index] ?? null })
    return item
  })
}

/** 桌面端走流式写文件（csv/json/xlsx），浏览器兜底 Blob 下载 */
async function exportResult(format: ExportFormat = 'csv') {
  const raw = workspace.rawResult
  if (!raw || !raw.rows.length) {
    push('当前没有可导出的结果', 'error')
    return
  }
  const label = EXPORT_LABEL[format]

  if (hasDesktopExport) {
    const started = await exportStart(
      raw.columns.map(column => column.name),
      `result-${Date.now()}.${format}`,
      `导出结果 ${label}`,
      format,
    )
    if (!started.ok || !started.token) {
      if (!started.canceled) push(started.error ?? '导出失败', 'error')
      return
    }

    exporting.value = true
    exportCancelled = false
    exportProgress.value = 0
    exportTotal.value = raw.rows.length
    exportToken.value = started.token

    try {
      const chunkSize = 2000
      for (let index = 0; index < raw.rows.length; index += chunkSize) {
        if (exportCancelled) break
        await exportChunk(started.token, raw.rows.slice(index, index + chunkSize))
        exportProgress.value = Math.min(index + chunkSize, raw.rows.length)
      }

      if (exportCancelled) {
        await exportCancel(started.token)
        push('已取消导出', 'warning')
        return
      }

      const done = await exportEnd(started.token)
      const truncated = done.truncated ? `（${done.truncated} 个超长单元格已截断）` : ''
      push(
        done.ok ? `已导出 ${done.count ?? raw.rows.length} 行 ${label}${truncated} 至 ${done.path}` : '导出失败',
        done.ok ? 'success' : 'error',
      )
    } finally {
      exporting.value = false
      exportToken.value = ''
    }
    return
  }

  // 浏览器预览：xlsx 需要主进程写文件，这里不提供
  if (format === 'xlsx') {
    push('当前环境不支持导出 Excel，请使用桌面端', 'warning')
    return
  }
  if (format === 'json') {
    download(JSON.stringify(resultRowsAsObjects(raw), null, 2), 'result.json', 'application/json;charset=utf-8')
    push(`已导出 ${raw.rows.length} 行 JSON`, 'success')
    return
  }
  download(rawDelimited(','), 'result.csv', 'text/csv;charset=utf-8')
  push(`已导出 ${raw.rows.length} 行 CSV`, 'success')
}

async function cancelExport() {
  exportCancelled = true
  if (exportToken.value) await exportCancel(exportToken.value)
  push('正在取消导出…', 'warning')
}

async function copyResult() {
  const raw = workspace.rawResult
  if (!raw || !raw.rows.length) {
    push('当前没有可复制的结果', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(rawDelimited('\t'))
    push(`已复制 ${raw.rows.length} 行到剪贴板`, 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}
</script>

<template>
  <section class="results-pane" aria-label="查询结果">
    <header v-if="!isStructure" class="results-header">
      <div class="result-tabs">
        <button class="result-tab" :class="{ 'is-active': workspace.resultTab === 'result' }" type="button" @click="workspace.setResultTab('result')">
          <span class="result-tab-label">结果</span>
          <span class="chip">{{ workspace.totalRows }}</span>
        </button>
        <button class="result-tab" :class="{ 'is-active': workspace.resultTab === 'messages' }" type="button" @click="workspace.setResultTab('messages')">
          <span class="result-tab-label">消息</span>
          <span class="chip is-warning">{{ workspace.messages.length }}</span>
        </button>

        <div v-if="workspace.rawSets.length > 1" class="set-tabs">
          <button
            v-for="(set, index) in workspace.rawSets"
            :key="index"
            class="set-chip"
            :class="{ 'is-active': workspace.activeSetIndex === index, 'is-error': set.error }"
            type="button"
            :title="set.error ? `${set.statement} · 执行失败` : set.statement"
            @click="workspace.setActiveSet(index)"
          >{{ setLabel(set, index) }} · {{ set.rows.length }}</button>
        </div>
      </div>
      <div class="result-meta">
        <span v-if="searchable" class="result-search">
          <Search :size="11" :stroke-width="1.8" />
          <input v-model="keyword" type="text" placeholder="搜索结果" aria-label="搜索结果" @input="scheduleSearch" />
          <span v-if="activeKeyword" class="result-search-count">{{ matchedRows }}</span>
          <button
            v-if="keyword"
            class="result-search-clear"
            type="button"
            title="清除搜索"
            aria-label="清除搜索"
            @click="clearKeyword"
          >
            <X :size="11" :stroke-width="2" />
          </button>
        </span>
        <span class="exec-meta">
          {{ exporting ? `导出中 ${exportProgress.toLocaleString('en-US')} / ${exportTotal.toLocaleString('en-US')}` : execution }}
        </span>
        <button
          v-if="exporting"
          class="icon-btn-24 is-danger"
          type="button"
          title="取消导出"
          aria-label="取消导出"
          @click="cancelExport"
        >
          <Square :size="11" :stroke-width="2" />
        </button>
        <ExportMenu
          v-else
          icon-only
          :has-desktop="hasDesktopExport"
          title="导出结果（CSV / JSON / Excel）"
          @select="exportResult"
        />
        <button class="icon-btn-24" type="button" title="复制结果" aria-label="复制结果" @click="copyResult">
          <Copy :size="13" :stroke-width="1.6" />
        </button>
      </div>
    </header>

    <TableToolbar />

    <div class="data-grid" :class="{ 'is-structure': isStructure }">
      <TableStructurePane v-if="isStructure" />
      <template v-else>
      <div class="grid-area">
        <template v-if="workspace.resultTab === 'result'">
          <TableDataGrid v-if="workspace.activeTableTab && workspace.rawResult" />
          <RawResultGrid
            v-else-if="hasResult && filteredResult"
            :result="filteredResult"
            :selected-index="workspace.rawSelectedIndex"
            :sortable="Boolean(workspace.activeTableTab)"
            :sort="workspace.activeTableTab?.orderBy ?? null"
            :keyword="activeKeyword"
            @select="workspace.selectRawRow"
            @sort="workspace.sortTable"
          />
          <div v-else class="workspace-empty" role="status">{{ emptyHint }}</div>
        </template>

        <ul v-else class="message-list">
          <li v-if="!workspace.messages.length" class="workspace-empty" role="status">暂无消息，执行查询后会记录在此</li>
          <li v-for="(message, index) in workspace.messages" :key="index" class="message-item" :class="'is-' + message.level" :title="message.text">
            <span class="message-time">{{ message.time }}</span>
            <span class="message-dot" />
            <span class="message-text">{{ message.text }}</span>
          </li>
        </ul>
      </div>

      <div class="grid-footer-divider" />
      <div class="grid-footer">
        <span class="pagination-info">
          <template v-if="activeKeyword && searchable">
            匹配 {{ matchedRows.toLocaleString('en-US') }} / {{ workspace.totalRows.toLocaleString('en-US') }} 行
          </template>
          <template v-else>
            {{ workspace.totalRows }} 行
            <template v-if="workspace.truncated"> · 已达上限</template>
          </template>
        </span>
        <span v-if="workspace.rawResult" class="footer-hint">{{ workspace.columnCount }} 列 · {{ workspace.activeTableTab ? '分页浏览' : '虚拟滚动' }}</span>
      </div>
      </template>
    </div>
  </section>
</template>
