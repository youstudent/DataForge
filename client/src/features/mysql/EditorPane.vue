<script setup lang="ts">
import { AlignLeft, Ellipsis, Square } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import type { MenuItem } from '@/components/menu'
import PopoverMenu from '@/components/PopoverMenu.vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { shortcut } from '@/lib/platform'
import { settingsState } from '@/features/settings/useSettings'
import { dbTableMeta } from './db'
import type { CompletionTable } from './completion'
import SqlEditor from './SqlEditor.vue'
import { findHighRiskStatements, type HighRiskStatement } from './sql'
import { useWorkspace } from './workspace'

const workspace = useWorkspace()
const { push } = useToast()
const editor = ref<InstanceType<typeof SqlEditor>>()

const writePattern = /(^|[\s;(])(update|delete|insert|replace|drop|truncate|alter|create|rename|call|grant|revoke|load)\s/i
const ddlPattern = /(^|[\s;(])(create|alter|drop|truncate|rename)\s/i
/** Redis 下会清空数据或改动服务端配置的命令 */
const redisRiskPattern = /(^|\n)\s*(FLUSHALL|FLUSHDB|SHUTDOWN|DEBUG|SWAPDB|CONFIG\s+SET)\b/i
const isRedis = computed(() => workspace.activeConnection?.source === 'redis')

function executionContext() {
  return `连接：${workspace.activeConnection?.name ?? '未连接'} · 数据库：${workspace.activeDatabase || '默认库'}`
}

function highRiskSummary(risks: HighRiskStatement[]) {
  const counts = new Map<string, number>()
  for (const risk of risks) counts.set(risk.label, (counts.get(risk.label) ?? 0) + 1)
  return Array.from(counts.entries()).map(([label, count]) => `${label} ${count} 条`).join(' · ')
}

function highRiskDetail(risks: HighRiskStatement[]) {
  const blocks = risks.slice(0, 8).map((risk, index) => {
    const statement = risk.statement.length > 1200
      ? risk.statement.slice(0, 1200) + '\n… 已截断'
      : risk.statement
    return `${index + 1}. 第 ${risk.line} 行 · ${risk.label}\n目标：${risk.target}\n${statement}`
  })
  if (risks.length > 8) blocks.push(`… 还有 ${risks.length - 8} 条高风险语句未展开`)
  const detail = blocks.join('\n\n')
  return detail.length > 8000 ? detail.slice(0, 8000) + '\n… 已截断' : detail
}

/** 补全用的表/视图清单：只取已加载的对象，不额外发请求 */
function completionTables(): CompletionTable[] {
  const connection = workspace.activeConnection
  if (!connection || connection.source === 'redis') return []
  const list: CompletionTable[] = []
  const seen = new Set<string>()
  const add = (database: string, name: string, type: 'table' | 'view') => {
    const key = `${database}.${name}`.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    list.push({ database, name, type })
  }
  for (const [database, objects] of Object.entries(connection.objectsByDatabase ?? {})) {
    for (const table of objects.tables) add(database, table.name, 'table')
    for (const view of objects.views) add(database, view.name, 'view')
  }
  if (connection.objects) {
    const database = connection.database || ''
    for (const table of connection.objects.tables) add(database, table.name, 'table')
    for (const view of connection.objects.views) add(database, view.name, 'view')
  }
  return list
}

function completionDatabase() {
  return workspace.activeDatabase || workspace.activeConnection?.database || ''
}

/** 输入 `表.` 时按需取字段，主进程有元数据缓存 */
async function loadTableColumns(database: string, table: string): Promise<string[]> {
  const connection = workspace.activeConnection
  if (!connection || connection.status !== 'connected' || connection.source === 'redis') return []
  const result = await dbTableMeta(connection.id, database || connection.database, table)
  if (!result.ok || !result.meta) return []
  return result.meta.columns.map(column => column.name)
}

const sql = computed({
  get: () => workspace.activeQuery?.sql ?? '',
  set: (value: string) => workspace.updateSql(value),
})

const connectionLabel = computed(() => workspace.activeConnection?.name ?? '未连接')
const databaseLabel = computed(() => workspace.activeDatabase)

/** Redis 参数位置补全用的键名：取当前连接已加载的键，不额外发请求 */
const redisKeyNames = computed(() => {
  const connection = workspace.activeConnection
  if (!connection || connection.source !== 'redis') return []
  const names = new Set<string>()
  for (const objects of Object.values(connection.objectsByDatabase ?? {})) {
    for (const key of objects.keys ?? []) names.add(key.name)
  }
  for (const key of connection.objects?.keys ?? []) names.add(key.name)
  return [...names]
})

async function execute(selection: string) {
  const result = await workspace.runQuery(selection)
  if (result.ok) push(result.reason, 'success')
  else push(result.reason, 'error')
}

async function onRun(selection: string) {
  const source = selection.trim() || sql.value

  if (isRedis.value) {
    if (redisRiskPattern.test(source)) {
      const preview = source.length > 4000 ? source.slice(0, 4000) + '\n… 已截断' : source
      const ok = await confirmDialog({
        title: '高风险 Redis 命令',
        description: '检测到会清空数据或修改服务端配置的命令，请确认目标实例后继续。',
        detail: `${executionContext()}\n\n${preview}`,
        confirmLabel: '仍要执行',
        tone: 'danger',
      })
      if (!ok) return
    }
    await execute(selection)
    return
  }

  const risks = findHighRiskStatements(source)
  if (risks.length) {
    const hasRiskDdl = risks.some(risk => (
      risk.kind === 'drop-table' || risk.kind === 'drop-database' || risk.kind === 'truncate'
    ))
    const ddlNote = hasRiskDdl || ddlPattern.test(source)
      ? '包含 DDL 语句，MySQL 可能隐式提交当前事务。'
      : ''
    const description = [
      `检测到 ${risks.length} 条高风险语句：${highRiskSummary(risks)}。`,
      ddlNote,
      '请确认目标后继续。',
    ].filter(Boolean).join(' ')
    const ok = await confirmDialog({
      title: '高风险 SQL 确认',
      description,
      detail: `${executionContext()}\n\n${highRiskDetail(risks)}`,
      confirmLabel: '仍要执行',
      tone: 'danger',
    })
    if (!ok) return
  } else if (settingsState.confirmWrites && writePattern.test(source)) {
    const preview = source.length > 4000 ? source.slice(0, 4000) + '\n… 已截断' : source
    const ddlNote = ddlPattern.test(source) ? ' 包含 DDL 语句，MySQL 可能隐式提交当前事务。' : ''
    const ok = await confirmDialog({
      title: '确认执行写操作',
      description: `已开启「写操作二次确认」，修改数据的语句需要再次确认后才会执行。${ddlNote}`,
      detail: `${executionContext()}\n\n${preview}`,
      confirmLabel: '继续执行',
      tone: 'danger',
    })
    if (!ok) return
  }
  await execute(selection)
}

function format() {
  if (isRedis.value) {
    push('Redis 命令不支持 SQL 格式化', 'warning')
    return
  }
  if (workspace.formatActiveSql()) push('已格式化 SQL', 'success')
  else push('当前编辑器没有可格式化的 SQL', 'error')
}

async function openSql() {
  const result = await workspace.openSqlFileToTab()
  push(result.reason, result.ok ? 'success' : 'error')
}

/** 选择 SQL 文件并直接执行，用于恢复备份或批量导入 */
async function importSqlFile() {
  const result = await workspace.runSqlFileScript()
  push(result.reason, result.ok ? 'success' : 'error')
}

async function saveSql(saveAs = false) {
  const result = await workspace.saveActiveSqlFile(saveAs)
  push(result.reason, result.ok ? 'success' : 'error')
}

async function explain() {
  const result = await workspace.explainActive(editor.value?.selection() ?? '')
  push(result.reason, result.ok ? 'success' : 'error')
}

async function copySql() {
  if (!sql.value.trim()) {
    push('当前编辑器没有内容', 'error')
    return
  }
  try {
    await navigator.clipboard.writeText(sql.value)
    push('已复制 SQL 到剪贴板', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

async function cancel() {
  const result = await workspace.cancelQuery()
  push(result.reason, result.ok ? 'warning' : 'error')
}

async function runTransaction(action: 'begin' | 'commit' | 'rollback') {
  const result = await workspace.runTransaction(action)
  push(result.reason, result.ok ? 'success' : 'error')
}

defineExpose({
  run: () => editor.value?.run(),
  runScript: () => editor.value?.run('script'),
  format,
  openSql,
  saveSql,
  explain,
  focusEditor: () => editor.value?.focus(),
})

const moreItems = computed<MenuItem[]>(() => [
  {
    label: isRedis.value ? '执行全部命令' : '执行整个脚本',
    hint: shortcut('⇧⌘↵'),
    disabled: workspace.running || !workspace.activeQuery || workspace.activeConnection?.status !== 'connected',
    action: () => editor.value?.run('script'),
  },
  {
    label: workspace.transactionActive ? '提交事务' : '开始事务',
    disabled: isRedis.value || workspace.running || workspace.activeConnection?.status !== 'connected',
    action: () => runTransaction(workspace.transactionActive ? 'commit' : 'begin'),
  },
  {
    label: '回滚事务',
    danger: true,
    disabled: isRedis.value || workspace.running || !workspace.transactionActive,
    action: () => runTransaction('rollback'),
  },
  {
    label: '查看执行计划',
    hint: 'EXPLAIN',
    disabled: isRedis.value || workspace.running || !workspace.activeQuery || workspace.activeConnection?.status !== 'connected',
    action: explain,
  },
  { label: '打开 SQL 文件…', hint: shortcut('⌘O'), action: openSql },
  {
    label: '执行 SQL 文件（导入）…',
    disabled: isRedis.value || workspace.running || workspace.activeConnection?.status !== 'connected',
    action: importSqlFile,
  },
  {
    label: '保存 SQL 文件',
    hint: shortcut('⌘S'),
    disabled: !workspace.activeQuery,
    action: () => saveSql(false),
  },
  { label: '另存为…', hint: shortcut('⇧⌘S'), disabled: !workspace.activeQuery, action: () => saveSql(true) },
  { label: '复制 SQL', action: copySql },
  { label: '格式化 SQL', hint: shortcut('⇧⌘F'), disabled: isRedis.value, action: format },
  { label: '重置为初始查询', action: () => { workspace.resetActiveSql(); push('已恢复初始查询') } },
  { label: '清空编辑器', danger: true, action: () => { workspace.clearActiveSql(); push('已清空编辑器') } },
])
</script>

<template>
  <section class="editor-pane" aria-label="SQL 编辑器">
    <div class="editor-header">
      <div class="breadcrumb">
        <span class="crumb-parent">{{ connectionLabel }}</span>
        <template v-if="databaseLabel">
          <span class="crumb-sep">/</span>
          <span class="crumb-parent">{{ databaseLabel }}</span>
        </template>
        <span class="crumb-sep">/</span>
        <span class="crumb-current">{{ workspace.activeTable ?? '查询' }}</span>
      </div>
      <div class="editor-actions">
        <button class="run-button" type="button" :disabled="workspace.running" title="运行查询（Ctrl / ⌘ + Enter）；Shift 执行整个脚本" @click="editor?.run()">
          <svg viewBox="0 0 9 9" width="9" height="9" aria-hidden="true">
            <path d="M1.8 1.26 7.38 4.5 1.8 7.74Z" fill="currentColor" />
          </svg>
          <span class="run-label">{{ workspace.running ? '执行中' : '运行' }}</span>
          <span class="run-shortcut">{{ shortcut('⌘↵') }}</span>
        </button>
        <button v-if="workspace.running" class="ghost-btn is-danger" type="button" title="取消查询" aria-label="取消查询" @click="cancel">
          <Square :size="11" :stroke-width="2" />
        </button>
        <button
          class="ghost-btn"
          type="button"
          :disabled="isRedis"
          :title="isRedis ? 'Redis 命令不支持格式化' : `格式化 SQL（${shortcut('⇧⌘F')}）`"
          aria-label="格式化 SQL"
          @click="format"
        >
          <AlignLeft :size="13" :stroke-width="1.6" />
        </button>
        <PopoverMenu :items="moreItems" trigger-class="ghost-btn" title="更多操作" aria-label="更多操作">
          <Ellipsis :size="13" :stroke-width="1.8" />
        </PopoverMenu>
      </div>
    </div>

    <div class="code-area">
      <SqlEditor
        ref="editor"
        v-model="sql"
        :mode="isRedis ? 'redis' : 'sql'"
        :tables="completionTables"
        :database="completionDatabase"
        :load-columns="loadTableColumns"
        :redis-keys="() => redisKeyNames"
        @run="onRun"
      />
    </div>
  </section>
</template>
