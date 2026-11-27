<script setup lang="ts">
import { Ellipsis, Plus, Sparkles, Table2, X } from 'lucide-vue-next'
import type { MenuItem } from '@/components/menu'
import PopoverMenu from '@/components/PopoverMenu.vue'
import { confirmDialog } from '@/composables/useConfirm'
import { shortcut } from '@/lib/platform'
import { useWorkspace, type WorkspaceTab } from './workspace'

const workspace = useWorkspace()

function connectionOf(tab: WorkspaceTab) {
  return tab.connectionId ? workspace.connections.find(item => item.id === tab.connectionId) : undefined
}

function scopeTitle(tab: WorkspaceTab) {
  const connection = connectionOf(tab)
  const database = tab.database || connection?.database || ''
  return [connection?.name, database, tab.title].filter(Boolean).join(' · ')
}

/** 关闭前检查：既检查表数据草稿，也检查未保存的 SQL */
async function guardClose(tabIds: string[]) {
  const dirtyTables = tabIds.filter(id => workspace.tableHasDraft(id))
  const dirtyQueries = tabIds.filter(id => {
    const tab = workspace.tabs.find(item => item.id === id)
    return Boolean(tab && tab.kind === 'query' && tab.dirty && tab.sql.trim())
  })
  if (!dirtyTables.length && !dirtyQueries.length) return true

  const reasons: string[] = []
  if (dirtyTables.length) reasons.push(`${dirtyTables.length} 个表标签存在未提交的修改`)
  if (dirtyQueries.length) reasons.push(`${dirtyQueries.length} 个查询标签有未保存的 SQL`)

  const titles = [...dirtyTables, ...dirtyQueries]
    .map(id => workspace.tabs.find(tab => tab.id === id)?.title)
    .filter((title): title is string => Boolean(title))
  return confirmDialog({
    title: '关闭前放弃内容',
    description: `${reasons.join('，')}，关闭将放弃这些内容。`,
    detail: titles.join(' · '),
    confirmLabel: '放弃并关闭',
    tone: 'danger',
  })
}

async function requestClose(tabId: string) {
  if (!tabId || !await guardClose([tabId])) return
  workspace.closeTab(tabId)
}

async function requestCloseOthers() {
  const id = workspace.activeId
  if (!id) return
  const others = workspace.tabs.filter(tab => tab.id !== id).map(tab => tab.id)
  if (!await guardClose(others)) return
  workspace.closeOthers(id)
}

async function requestCloseAll() {
  if (!await guardClose(workspace.tabs.map(tab => tab.id))) return
  workspace.closeAll()
}

const moreItems: MenuItem[] = [
  { label: '新建查询', hint: shortcut('⌘T'), action: () => workspace.addQuery() },
  { label: '关闭当前标签', action: () => requestClose(workspace.activeId) },
  { label: '关闭其他标签', action: () => requestCloseOthers() },
  { label: '全部关闭', danger: true, action: () => requestCloseAll() },
]
</script>

<template>
  <div class="tab-bar">
    <div class="tab-list" role="tablist" aria-label="工作区标签">
      <div
        v-for="tab in workspace.tabs"
        :key="tab.id"
        class="tab"
        :class="{ 'is-active': workspace.activeId === tab.id }"
      >
        <button
          class="tab-main"
          type="button"
          role="tab"
          :aria-selected="workspace.activeId === tab.id"
          :title="scopeTitle(tab)"
          @click="workspace.selectTab(tab.id)"
        >
          <svg v-if="tab.kind === 'query'" class="tab-icon" viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true">
            <path d="M3 4 6.2 6 3 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M7.6 8h1.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </svg>
          <Table2 v-else class="tab-icon" :size="12" :stroke-width="1.6" />
          <span class="tab-label">{{ tab.title }}</span>
          <span v-if="tab.kind === 'query' && tab.dirty" class="dirty-dot" />
        </button>
        <button
          class="tab-close"
          type="button"
          :aria-label="'关闭 ' + tab.title"
          :title="'关闭 ' + tab.title"
          @click.stop="requestClose(tab.id)"
        >
          <X :size="10" :stroke-width="1.8" />
        </button>
      </div>

      <button class="icon-btn-24" type="button" title="新建查询标签" aria-label="新建查询标签" @click="workspace.addQuery()">
        <Plus :size="12" :stroke-width="1.8" />
      </button>
    </div>

    <div class="tab-actions">
      <button
        class="icon-btn-24"
        :class="{ 'is-active': workspace.aiOpen }"
        type="button"
        title="AI 助手"
        aria-label="AI 助手"
        :aria-pressed="workspace.aiOpen"
        @click="workspace.aiOpen = !workspace.aiOpen"
      >
        <Sparkles :size="13" :stroke-width="1.6" />
      </button>
      <PopoverMenu :items="moreItems" trigger-class="icon-btn-24" title="更多操作" aria-label="更多操作">
        <Ellipsis :size="13" :stroke-width="1.8" />
      </PopoverMenu>
    </div>
  </div>
</template>
