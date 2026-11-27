<script setup lang="ts">
import { FileCode, KeyRound, Link2, RefreshCw, Table2 } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { dbObjectDefinition, type DbTableStructureColumn, type DbTableStructureIndex } from './db'
import ConvertCharsetDialog from './ConvertCharsetDialog.vue'
import SqliteTableDialog from './SqliteTableDialog.vue'
import TableDesignerDialog from './TableDesignerDialog.vue'
import { useWorkspace } from './workspace'

const workspace = useWorkspace()
const { push } = useToast()

const tab = computed(() => workspace.activeTableTab)
const structure = computed(() => tab.value?.structure)
const loading = computed(() => Boolean(tab.value?.structureLoading))
const error = computed(() => tab.value?.structureError ?? '')
const designerOpen = ref(false)
const convertOpen = ref(false)
const hasDraft = computed(() => Boolean(tab.value && workspace.tableHasDraft(tab.value.id)))
const connectionReady = computed(() => {
  const id = tab.value?.connectionId
  return Boolean(id && workspace.connections.some(item => item.id === id && item.status === 'connected'))
})
const connectionSource = computed(() => {
  const id = tab.value?.connectionId
  return workspace.connections.find(item => item.id === id)?.source
})
/** SQLite 没有字符集概念，也没有可视化表设计器 */
const isSqlite = computed(() => connectionSource.value === 'sqlite')
const canConvertCharset = computed(() => Boolean(
  structure.value
  && !structure.value.isView
  && !hasDraft.value
  && !tab.value?.committing
  && connectionReady.value
  && !isSqlite.value,
))

const primaryKey = computed(() => structure.value?.indexes.find(index => index.primary)?.columns.map(column => column.name) ?? [])
const uniqueColumns = computed(() => {
  const names = new Set<string>()
  for (const index of structure.value?.indexes ?? []) {
    if (!index.unique || index.primary) continue
    for (const column of index.columns) names.add(column.name)
  }
  return names
})

function keyLabels(column: string) {
  const labels: string[] = []
  if (primaryKey.value.includes(column)) labels.push('主键')
  else if (uniqueColumns.value.has(column)) labels.push('唯一')
  return labels
}

function columnExtra(column: DbTableStructureColumn) {
  const parts: string[] = []
  if (column.autoIncrement) parts.push('auto_increment')
  if (column.onUpdate) parts.push('on update CURRENT_TIMESTAMP')
  if (column.generated) parts.push('生成列')
  return parts.join(' · ')
}

function defaultValueText(column: DbTableStructureColumn) {
  if (column.defaultValue === null || column.defaultValue === undefined) {
    return column.nullable ? 'NULL' : '—'
  }
  return String(column.defaultValue)
}

function indexType(index: DbTableStructureIndex) {
  if (index.primary) return 'PRIMARY'
  if (index.unique) return 'UNIQUE'
  return index.type || 'INDEX'
}

function indexColumns(index: DbTableStructureIndex) {
  return index.columns.map(column => column.subPart ? `${column.name}(${column.subPart})` : column.name).join(', ')
}

function quoteIdentifier(value: string) {
  return '`' + value.replace(/`/g, '``') + '`'
}

async function openDefinition() {
  const current = tab.value
  if (!current?.database || !current.connectionId) return

  if (isSqlite.value) {
    const result = await dbObjectDefinition(current.connectionId, {
      type: structure.value?.isView ? 'view' : 'table',
      database: current.database,
      name: current.table,
    })
    if (!result.ok || !result.sql) {
      push(result.error ?? '读取建表语句失败', 'error')
      return
    }
    workspace.addQuery(current.connectionId, current.database)
    workspace.updateSql(result.sql)
    push('已在新查询标签打开建表语句', 'success')
    return
  }

  workspace.addQuery(current.connectionId, current.database)
  const command = structure.value?.isView ? 'SHOW CREATE VIEW' : 'SHOW CREATE TABLE'
  workspace.updateSql(`${command} ${quoteIdentifier(current.database)}.${quoteIdentifier(current.table)};`)
  push('已在新查询标签打开建表语句', 'success')
}

function openDesigner() {
  const current = tab.value
  if (!current || !structure.value || structure.value.isView) return
  if (workspace.tableHasDraft(current.id)) {
    push('请先提交或放弃未提交的数据修改，再设计表结构', 'warning')
    return
  }
  designerOpen.value = true
}

function openConvertCharset() {
  if (!canConvertCharset.value) return
  convertOpen.value = true
}

function onCharsetConverted() {
  const current = tab.value
  convertOpen.value = false
  if (!current) return
  current.meta = undefined
  current.structure = undefined
  current.page = 1
  void workspace.loadTableStructure(current.id)
  void workspace.loadTablePage(current.id)
  if (current.connectionId && current.database) void workspace.loadDatabaseObjects(current.connectionId, current.database, true)
}

function onDesignApplied(result: { table: string; renamed: boolean; isNew: boolean }) {
  const current = tab.value
  designerOpen.value = false
  if (!current) return
  const connectionId = current.connectionId
  const database = current.database
  if (result.renamed) {
    workspace.closeTab(current.id)
    if (connectionId) void workspace.openTable(result.table, database, connectionId)
  } else {
    current.meta = undefined
    current.structure = undefined
    void workspace.loadTableStructure(current.id)
  }
  if (connectionId && database) void workspace.loadDatabaseObjects(connectionId, database, true)
}

async function load(force = false) {
  const current = tab.value
  if (!current) return
  if (!force && (current.structure || current.structureLoading)) return
  const result = force
    ? await workspace.refreshTableStructure(current.id)
    : await workspace.loadTableStructure(current.id)
  if (!result.ok) push(result.reason, 'error')
}

onMounted(() => { void load() })
watch(() => tab.value?.id, () => { void load() })
</script>

<template>
  <section class="structure-pane" aria-label="表结构">
    <header class="structure-header">
      <div class="structure-heading">
        <span class="structure-icon"><Table2 :size="14" :stroke-width="1.7" /></span>
        <div>
          <h2>{{ structure?.isView ? '视图结构' : '表结构' }}</h2>
          <p v-if="structure" class="structure-subtitle">
            {{ structure.database }}.{{ structure.table }}
            <template v-if="structure.engine"> · {{ structure.engine }}</template>
            <template v-if="structure.charset && structure.collation"> · {{ structure.charset }} / {{ structure.collation }}</template>
            <template v-else-if="structure.charset"> · {{ structure.charset }}</template>
            <template v-else-if="structure.collation"> · {{ structure.collation }}</template>
            <template v-if="structure.comment"> · {{ structure.comment }}</template>
          </p>
        </div>
      </div>
      <div class="structure-actions">
        <button
          class="tool-btn is-primary"
          type="button"
          :title="hasDraft ? '请先提交或放弃未提交的数据修改' : '设计表结构'"
          :disabled="!structure || structure.isView || hasDraft"
          @click="openDesigner"
        >设计表</button>
        <button
          v-if="!isSqlite"
          class="tool-btn"
          type="button"
          :title="canConvertCharset ? '转换所有字符型字段的字符集（高风险）' : '请先连接并确保没有未提交修改'"
          :disabled="!canConvertCharset"
          @click="openConvertCharset"
        >
          <Link2 :size="12" :stroke-width="1.8" />
          <span>转换字符集</span>
        </button>
        <button class="tool-btn" type="button" title="查看建表语句" :disabled="!tab" @click="openDefinition">
          <FileCode :size="12" :stroke-width="1.8" />
          <span>建表语句</span>
        </button>
        <button class="tool-btn" type="button" title="刷新表结构" :disabled="loading" @click="load(true)">
          <RefreshCw :size="12" :stroke-width="1.8" :class="{ 'is-spinning': loading }" />
          <span>刷新</span>
        </button>
      </div>
    </header>

    <div v-if="loading && !structure" class="workspace-empty">正在读取表结构…</div>
    <div v-else-if="error && !structure" class="workspace-empty">
      {{ error }}
      <button class="tool-btn" type="button" @click="load(true)">重试</button>
    </div>

    <div v-else-if="structure" class="structure-scroll">
      <div v-if="hasDraft" class="structure-notice">存在未提交的数据修改，请先提交或放弃后再设计结构。</div>
      <div v-if="structure.isView" class="structure-notice">视图结构只读，字段来自视图定义。</div>

      <section class="structure-card">
        <header class="structure-card-head">
          <h3>字段 <span class="structure-count">{{ structure.columns.length }}</span></h3>
        </header>
        <div class="structure-table-scroll">
          <table class="structure-table">
            <colgroup>
              <col style="width: 42px" />
              <col style="width: 190px" />
              <col style="width: 180px" />
              <col style="width: 72px" />
              <col style="width: 130px" />
              <col style="width: 160px" />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th>#</th>
                <th>字段</th>
                <th>类型</th>
                <th>可空</th>
                <th>默认值</th>
                <th>额外</th>
                <th>备注</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(column, index) in structure.columns" :key="column.name">
                <td class="structure-position">{{ index + 1 }}</td>
                <td>
                  <span class="structure-name">{{ column.name }}</span>
                  <span v-for="label in keyLabels(column.name)" :key="label" class="structure-key">
                    <KeyRound :size="10" :stroke-width="1.9" />{{ label }}
                  </span>
                </td>
                <td class="structure-type">{{ column.columnType }}</td>
                <td>{{ column.nullable ? 'YES' : 'NO' }}</td>
                <td class="structure-default" :title="defaultValueText(column)">{{ defaultValueText(column) }}</td>
                <td class="structure-extra">{{ columnExtra(column) || '—' }}</td>
                <td class="structure-comment" :title="column.comment">{{ column.comment || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="structure.indexes.length" class="structure-card">
        <header class="structure-card-head">
          <h3>索引 <span class="structure-count">{{ structure.indexes.length }}</span></h3>
        </header>
        <div class="structure-table-scroll">
          <table class="structure-table">
            <colgroup>
              <col style="width: 220px" />
              <col style="width: 110px" />
              <col style="width: 120px" />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th>名称</th>
                <th>类型</th>
                <th>索引方法</th>
                <th>列</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="index in structure.indexes" :key="index.name">
                <td class="structure-name">{{ index.name }}</td>
                <td>{{ indexType(index) }}</td>
                <td>{{ index.type }}</td>
                <td class="structure-index-columns">{{ indexColumns(index) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="structure.foreignKeys.length" class="structure-card">
        <header class="structure-card-head">
          <h3><Link2 :size="12" :stroke-width="1.8" /> 外键 <span class="structure-count">{{ structure.foreignKeys.length }}</span></h3>
        </header>
        <div class="structure-table-scroll">
          <table class="structure-table">
            <colgroup>
              <col style="width: 190px" />
              <col style="width: 180px" />
              <col style="width: 220px" />
              <col style="width: 100px" />
              <col style="width: 100px" />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th>名称</th>
                <th>本表列</th>
                <th>引用</th>
                <th>更新</th>
                <th>删除</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr v-for="foreign in structure.foreignKeys" :key="foreign.name">
                <td class="structure-name">{{ foreign.name }}</td>
                <td>{{ foreign.columns.join(', ') }}</td>
                <td class="structure-type">{{ foreign.refDatabase }}.{{ foreign.refTable }} ({{ foreign.refColumns.join(', ') }})</td>
                <td>{{ foreign.onUpdate || '—' }}</td>
                <td>{{ foreign.onDelete || '—' }}</td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <p v-if="!structure.columns.length" class="workspace-empty">没有读取到字段信息</p>
    </div>

    <ConvertCharsetDialog
      v-if="tab"
      :open="convertOpen"
      :connection-id="tab.connectionId"
      :database="tab.database ?? ''"
      :table="tab.table"
      :current-charset="structure?.charset"
      :current-collation="structure?.collation"
      :estimated-rows="tab.meta?.estimatedRows"
      @close="convertOpen = false"
      @applied="onCharsetConverted"
    />

    <SqliteTableDialog
      v-if="tab && isSqlite"
      v-model:open="designerOpen"
      :connection-id="tab.connectionId ?? ''"
      :database="tab.database ?? ''"
      :table="tab.table"
      @applied="onDesignApplied"
    />
    <TableDesignerDialog
      v-else-if="tab"
      v-model:open="designerOpen"
      :connection-id="tab.connectionId ?? ''"
      :database="tab.database ?? ''"
      :table="tab.table"
      @applied="onDesignApplied"
    />
  </section>
</template>