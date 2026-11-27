<script setup lang="ts">
import { computed } from 'vue'
import { useToast } from '@/composables/useToast'
import { useWorkspace } from '@/features/mysql/workspace'

const workspace = useWorkspace()
const { push } = useToast()
const isRedis = computed(() => workspace.activeConnection?.source === 'redis')

async function onDbChange(event: Event) {
  const database = (event.target as HTMLSelectElement).value
  const result = await workspace.switchRedisDatabase(database)
  push(result.reason, result.ok ? 'success' : 'error')
  if (result.ok) {
    const reload = await workspace.loadDatabaseObjects(workspace.activeConnection?.id ?? '', database, true)
    if (!reload.ok) push(reload.reason, 'warning')
  }
}

/** 当前表标签的结构信息优先；没有时退回连接会话的真实设置，缺数据时显示占位而不是固定值 */
const tableInfo = computed(() => {
  const tab = workspace.activeTab
  if (!tab || tab.kind !== 'table') return null
  const engine = tab.structure?.engine || tab.meta?.engine || ''
  const collation = tab.structure?.collation || ''
  return { engine, collation }
})

const engineText = computed(() => {
  if (tableInfo.value) return tableInfo.value.engine || '—'
  return '—'
})

const collationText = computed(() => {
  if (tableInfo.value) return tableInfo.value.collation || workspace.activeConnection?.collation || '—'
  return workspace.activeConnection?.collation || '—'
})

const engineTitle = computed(() => (
  tableInfo.value ? '当前表的存储引擎' : '未选中表时无法确定存储引擎'
))

const collationTitle = computed(() => (
  tableInfo.value ? '当前表的排序规则' : '当前连接的会话排序规则'
))
</script>

<template>
  <footer class="statusbar">
    <div class="status-left">
      <span class="status-dot" :class="{ 'is-off': workspace.activeConnection?.status !== 'connected' }" />
      <span class="status-label">{{ workspace.activeConnection?.status === 'connected' ? '已连接' : '未连接' }}</span>
      <span class="status-divider" />
      <select
        v-if="isRedis && workspace.activeConnection?.status === 'connected'"
        class="status-db"
        :value="workspace.activeDatabase"
        aria-label="切换 Redis DB"
        title="切换 Redis DB"
        @change="onDbChange"
      >
        <option v-for="db in workspace.activeConnection?.databases ?? []" :key="db" :value="db">{{ db }}</option>
      </select>
      <span v-else class="status-mono">{{ workspace.target }}</span>
      <span class="status-divider" />
      <span class="status-mono is-faint">{{ workspace.activeConnection?.status === 'connected' ? (workspace.activeConnection.version ?? '—') : '—' }}</span>
    </div>
    <div class="status-right">
      <span v-if="isRedis" class="status-mono is-faint">命令模式</span>
      <span v-else class="status-mono" :class="workspace.transactionActive ? 'is-warn' : 'is-faint'">
        {{ workspace.transactionActive ? '事务未提交' : '自动提交 开' }}
      </span>
      <template v-if="!isRedis">
        <span class="status-mono is-faint" :title="collationTitle">{{ collationText }}</span>
        <span class="status-mono is-faint" :title="engineTitle">{{ engineText }}</span>
      </template>
      <span class="status-mono is-muted">{{ workspace.elapsed }}</span>
    </div>
  </footer>
</template>
