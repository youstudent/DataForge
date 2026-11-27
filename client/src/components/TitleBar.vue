<script setup lang="ts">
import { ChevronDown, ChevronLeft, Search } from 'lucide-vue-next'
import { computed } from 'vue'
import type { MenuItem } from '@/components/menu'
import PopoverMenu from '@/components/PopoverMenu.vue'
import { shortcut } from '@/lib/platform'
import { useToast } from '@/composables/useToast'
import { useWorkspace } from '@/features/mysql/workspace'

withDefaults(defineProps<{ pageLabel?: string }>(), { pageLabel: '' })

const emit = defineEmits<{
  search: []
  'new-connection': []
  'edit-connection': []
  'delete-connection': []
  back: []
}>()

const workspace = useWorkspace()
const { push } = useToast()

const connectionMenu = computed<MenuItem[]>(() => [
  ...workspace.connections.map(connection => ({
    label: connection.name,
    hint: workspace.activeConnection?.id === connection.id
      ? '当前目标'
      : (connection.status === 'connected' ? `已连接 · ${connection.latency ?? ''}`.trim() : '未连接'),
    action: () => {
      void workspace.activateConnection(connection.id).then(result => {
        push(result.reason, result.ok ? 'success' : 'error')
      })
    },
  })),
  ...(workspace.connections.length
    ? []
    : [{ label: '生产环境', hint: 'MySQL 8.0', action: () => push('当前已连接生产环境') }]),
  { label: '编辑当前连接…', disabled: !workspace.activeConnection, action: () => emit('edit-connection') },
  {
    label: '断开当前连接',
    danger: true,
    disabled: workspace.activeConnection?.status !== 'connected',
    action: async () => {
      const ok = await workspace.requestDisconnectConnection()
      if (ok) push('已断开当前连接', 'success')
    },
  },
  { label: '删除当前连接', danger: true, disabled: !workspace.activeConnection, action: () => emit('delete-connection') },
  { label: '新建连接…', action: () => emit('new-connection') },
])
</script>

<template>
  <header class="titlebar" :class="{ 'is-page': pageLabel }">
    <button v-if="pageLabel" class="page-back" type="button" title="返回工作区" @click="emit('back')">
      <ChevronLeft :size="18" :stroke-width="1.8" />
      <span class="page-label">{{ pageLabel }}</span>
    </button>

    <PopoverMenu v-else :items="connectionMenu" trigger-class="conn-chip" align="start" title="切换连接">
      <span class="conn-dot" :class="{ 'is-off': workspace.activeConnection?.status !== 'connected' }" />
      <span class="conn-name">{{ workspace.connectedName }}</span>
      <span v-if="workspace.connectedVersion" class="conn-version">{{ workspace.connectedVersion }}</span>
      <ChevronDown class="conn-chevron" :size="11" :stroke-width="1.8" />
    </PopoverMenu>

    <div v-if="!pageLabel" class="titlebar-actions">
      <button class="command-hint" type="button" title="全局搜索（{{ shortcut('⌘K') }}）" @click="emit('search')">
        <Search :size="14" :stroke-width="1.8" />
        <span class="command-hint-text">搜索表、字段</span>
        <kbd class="kbd">{{ shortcut('⌘K') }}</kbd>
      </button>
    </div>
  </header>
</template>
