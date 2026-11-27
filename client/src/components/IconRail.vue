<script setup lang="ts">
import { Clock, Database, FlaskConical, ServerCog, Settings, Terminal, Trash2, X } from 'lucide-vue-next'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useWorkspace } from '@/features/mysql/workspace'

withDefaults(defineProps<{ activeView?: string }>(), { activeView: 'database' })

const emit = defineEmits<{ navigate: [view: string]; history: []; useSql: [sql: string] }>()

const workspace = useWorkspace()
const historyOpen = ref(false)
const railRoot = ref<HTMLElement>()

const navs = [
  { id: 'database', label: '数据库对象', icon: Database },
  { id: 'query', label: '查询编辑器', icon: Terminal },
  { id: 'ops', label: '运维', icon: ServerCog },
]

function go(id: string) {
  emit('navigate', id)
}

function toggleHistory() {
  historyOpen.value = !historyOpen.value
  if (historyOpen.value) emit('history')
}

function useRecord(sql: string) {
  historyOpen.value = false
  emit('useSql', sql)
}

async function clearHistory() {
  if (!workspace.history.length) return
  const ok = await confirmDialog({
    title: '清空执行历史',
    description: `确定要清空 ${workspace.history.length} 条执行记录吗？此操作不可撤销。`,
    confirmLabel: '清空历史',
    tone: 'danger',
  })
  if (!ok) return
  workspace.clearHistory()
}

function onPointerDown(event: MouseEvent) {
  if (!historyOpen.value) return
  if (railRoot.value && !railRoot.value.contains(event.target as Node)) historyOpen.value = false
}

onMounted(() => document.addEventListener('mousedown', onPointerDown))
onBeforeUnmount(() => document.removeEventListener('mousedown', onPointerDown))
</script>

<template>
  <nav ref="railRoot" class="icon-rail" aria-label="主导航">
    <div class="rail-group">
      <button
        v-for="item in navs"
        :key="item.id"
        class="rail-btn"
        :class="{ 'is-active': activeView === item.id }"
        type="button"
        :title="item.label"
        :aria-label="item.label"
        :aria-pressed="activeView === item.id"
        @click="go(item.id)"
      >
        <component :is="item.icon" :size="16" :stroke-width="item.id === 'database' ? 1.7 : 1.6" />
      </button>

      <button
        class="rail-btn"
        :class="{ 'is-active': activeView === 'test' }"
        type="button"
        title="接口测试"
        aria-label="接口测试"
        :aria-pressed="activeView === 'test'"
        @click="go('test')"
      >
        <FlaskConical :size="16" :stroke-width="1.6" />
      </button>

      <button
        class="rail-btn"
        :class="{ 'is-active': historyOpen }"
        type="button"
        title="执行历史"
        aria-label="执行历史"
        :aria-expanded="historyOpen"
        @click="toggleHistory"
      >
        <Clock :size="16" :stroke-width="1.6" />
      </button>
    </div>

    <div class="rail-bottom">
      <button
        class="rail-btn"
        :class="{ 'is-active': activeView === 'settings' }"
        type="button"
        title="设置"
        aria-label="设置"
        :aria-pressed="activeView === 'settings'"
        @click="emit('navigate', 'settings')"
      >
        <Settings :size="16" :stroke-width="1.6" />
      </button>
    </div>

    <div v-if="historyOpen" class="history-panel" role="dialog" aria-label="执行历史">
      <div class="history-header">
        <span>执行历史</span>
        <div class="history-header-actions">
          <button
            v-if="workspace.history.length"
            class="mini-btn"
            type="button"
            title="清空历史"
            aria-label="清空历史"
            @click="clearHistory"
          >
            <Trash2 :size="11" :stroke-width="1.9" />
          </button>
          <button class="mini-btn" type="button" title="关闭" aria-label="关闭" @click="historyOpen = false">
            <X :size="11" :stroke-width="1.9" />
          </button>
        </div>
      </div>
      <div v-if="workspace.history.length" class="history-list">
        <button
          v-for="record in workspace.history"
          :key="record.id"
          type="button"
          class="history-item"
          :class="{ 'is-error': record.ok === false }"
          :title="record.sql"
          @click="useRecord(record.sql)"
        >
          <span class="history-meta">
            {{ record.at }}
            <template v-if="record.connection"> · {{ record.connection }}</template>
            <template v-if="record.database"> / {{ record.database }}</template>
          </span>
          <span class="history-meta">
            {{ record.ok === false ? '执行失败' : record.rows + ' 行' }} · {{ record.elapsed }}
          </span>
          <code class="history-sql">{{ record.sql.replace(/\s+/g, ' ').slice(0, 64) }}</code>
        </button>
      </div>
      <p v-else class="history-empty">还没有执行记录</p>
    </div>
  </nav>
</template>
