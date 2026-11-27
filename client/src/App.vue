<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CommandPalette from '@/components/CommandPalette.vue'
import GlobalConfirm from '@/components/GlobalConfirm.vue'
import IconRail from '@/components/IconRail.vue'
import StatusBar from '@/components/StatusBar.vue'
import TitleBar from '@/components/TitleBar.vue'
import ToastStack from '@/components/ToastStack.vue'
import type { CommandItem } from '@/components/menu'
import { confirmDialog } from '@/composables/useConfirm'
import { shortcut } from '@/lib/platform'
import { setStorageFailureHandler } from '@/lib/storage'
import { useToast } from '@/composables/useToast'
import ConnectionDialog from '@/features/mysql/ConnectionDialog.vue'
import EditorPane from '@/features/mysql/EditorPane.vue'
import ObjectSidebar from '@/features/mysql/ObjectSidebar.vue'
import ResultsPane from '@/features/mysql/ResultsPane.vue'
import WorkspaceTabs from '@/features/mysql/WorkspaceTabs.vue'
import { useWorkspace, type ConnectionProfile } from '@/features/mysql/workspace'
import { resolveTheme, useSettings } from '@/features/settings/useSettings'
import { drafts as apiDrafts, isDirty as isApiDraftDirty } from '@/features/test/requests'

// 非工作区页面按需加载，避免把运维终端、接口测试等体积带进首屏
const SettingsPage = defineAsyncComponent(() => import('@/features/settings/SettingsPage.vue'))
const ApiTestPage = defineAsyncComponent(() => import('@/features/test/ApiTestPage.vue'))
const OpsPage = defineAsyncComponent(() => import('@/features/ops/OpsPage.vue'))
const AiPanel = defineAsyncComponent(() => import('@/features/mysql/AiPanel.vue'))

const workspace = useWorkspace()
const { push } = useToast()
// 隐私模式或配额写满时 setItem 会抛错：统一提示一次，避免配置静默丢失
setStorageFailureHandler(() => push('本地存储写入失败，部分配置重启后可能丢失', 'warning'))
const settings = useSettings()
settings.apply()

interface DesktopBridge {
  syncSettings?: (payload: Record<string, unknown>) => void
  update?: {
    check: (url: string) => Promise<{ ok: boolean; hasUpdate?: boolean; latest?: string }>
  }
}
const desktop = (window as unknown as { desktop?: DesktopBridge }).desktop

/** 已配置更新源时，启动后静默检查一次；有更新只提示，不自动下载 */
async function checkUpdateOnStartup() {
  const url = settings.state.updateUrl.trim()
  if (!url || !desktop?.update) return
  try {
    const result = await desktop.update.check(url)
    if (result.ok && result.hasUpdate && result.latest) {
      push(`发现新版本 ${result.latest}，可在「设置 · 关于」中下载`, 'default')
    }
  } catch {
    /* 启动检查失败不打扰用户，可在设置页手动重试 */
  }
}

watch(
  () => [
    settings.state.trayEnabled,
    settings.state.minimizeToTray,
    settings.state.autoLaunch,
    settings.state.timeout,
    settings.state.themeMode,
    settings.state.accent,
    settings.state.fontSize,
  ],
  () => {
    desktop?.syncSettings?.({
      trayEnabled: settings.state.trayEnabled,
      minimizeToTray: settings.state.minimizeToTray,
      autoLaunch: settings.state.autoLaunch,
      timeout: settings.state.timeout,
      theme: resolveTheme(),
      // 确认窗口是独立页面，需要这份设置才能和主界面同一套字号/强调色
      accent: settings.state.accent,
      fontScale: (Number(settings.state.fontSize) || 13) / 13 * 1.18,
    })
  },
  { immediate: true },
)

const dialogOpen = ref(false)
const paletteOpen = ref(false)
const editingConnection = ref<ConnectionProfile | null>(null)
const view = ref<'workspace' | 'settings' | 'test' | 'ops'>('workspace')
const railView = ref('database')
/** 运维页首次打开后常驻挂载，切走只隐藏，SSH 会话与终端输出不中断 */
const opsVisited = ref(false)
const sidebar = ref<InstanceType<typeof ObjectSidebar>>()
const editorPane = ref<InstanceType<typeof EditorPane>>()

const commands = computed<CommandItem[]>(() => [
  { id: 'cmd-query', group: '命令', label: '新建查询', hint: shortcut('⌘T'), action: () => workspace.addQuery() },
  { id: 'cmd-run', group: '命令', label: '运行查询', hint: shortcut('⌘↵'), action: () => editorPane.value?.run() },
  { id: 'cmd-run-script', group: '命令', label: '执行整个脚本', hint: shortcut('⇧⌘↵'), action: () => editorPane.value?.runScript() },
  {
    id: 'cmd-cancel',
    group: '命令',
    label: '取消当前查询',
    action: () => {
      void workspace.cancelQuery().then(result => push(result.reason, result.ok ? 'warning' : 'error'))
    },
  },
  { id: 'cmd-format', group: '命令', label: '格式化 SQL', hint: shortcut('⇧⌘F'), action: () => editorPane.value?.format() },
  { id: 'cmd-explain', group: '命令', label: '查看执行计划', action: () => void editorPane.value?.explain() },
  { id: 'cmd-open-sql', group: '命令', label: '打开 SQL 文件', hint: shortcut('⌘O'), action: () => void editorPane.value?.openSql() },
  { id: 'cmd-save-sql', group: '命令', label: '保存 SQL 文件', hint: shortcut('⌘S'), action: () => void editorPane.value?.saveSql(false) },
  { id: 'cmd-connect', group: '命令', label: '新建连接', action: () => { openNewConnection() } },
  { id: 'cmd-settings', group: '命令', label: '打开设置', hint: shortcut('⌘,'), action: () => openSettings() },
  { id: 'cmd-test', group: '命令', label: '打开接口测试', action: () => openApiTest() },
  ...(workspace.activeConnection?.tables ?? []).map(table => ({
    id: 'table-' + table.name,
    group: '表',
    label: table.name,
    hint: table.rows,
    action: () => workspace.openTable(table.name, undefined, workspace.activeConnection?.id),
  })),
  ...Object.entries(workspace.activeConnection?.objectsByDatabase ?? {}).flatMap(([database, objects]) =>
    objects.tables.map(table => ({
      id: `table-${database}.${table.name}`,
      group: '表',
      label: `${database}.${table.name}`,
      hint: table.rows,
      action: () => workspace.openTable(table.name, database, workspace.activeConnection?.id),
    })),
  ),
  ...workspace.tabs.map(tab => ({
    id: 'tab-' + tab.id,
    group: '标签',
    label: tab.title,
    action: () => workspace.selectTab(tab.id),
  })),
])

function openNewConnection() {
  editingConnection.value = null
  dialogOpen.value = true
}

function openEditConnection(id?: string) {
  const connection = id
    ? workspace.connections.find(item => item.id === id)
    : workspace.activeConnection
  if (!connection) {
    push('请先选择或连接一个数据源')
    return
  }
  editingConnection.value = connection
  dialogOpen.value = true
}

async function requestDeleteConnection(id?: string) {
  const connection = id
    ? workspace.connections.find(item => item.id === id)
    : workspace.activeConnection
  if (!connection) {
    push('请先选择或连接一个数据源')
    return
  }
  const address = connection.host ? `${connection.host}${connection.port ? ':' + connection.port : ''}` : '本地文件'
  const pendingDrafts = workspace.tabs.filter(tab => (
    tab.connectionId === connection.id && tab.kind === 'table' && workspace.tableHasDraft(tab.id)
  )).length
  const ok = await confirmDialog({
    title: '删除连接',
    description: [
      pendingDrafts ? `当前连接有 ${pendingDrafts} 个表标签存在未提交的修改，删除连接会一并放弃。` : '',
      `确定要删除「${connection.name}」吗？保存的凭据会一并清除，此操作不可撤销。`,
    ].filter(Boolean).join(' '),
    detail: `${address} · ${connection.database || '默认库'}`,
    confirmLabel: '删除连接',
    tone: 'danger',
  })
  if (!ok) return
  const removed = workspace.removeConnection(connection.id)
  push(
    removed ? `已删除连接 ${connection.name}` : '正在提交表数据，暂时无法删除连接',
    removed ? 'success' : 'warning',
  )
}

async function submitConnection(profile: Omit<ConnectionProfile, 'id'> & { id?: string }) {
  const { result } = await workspace.saveConnection(profile)
  if (result.ok) push(result.reason, 'success')
  return {
    ok: result.ok,
    error: result.ok ? undefined : result.reason,
    detail: result.ok ? undefined : result.detail,
    code: result.ok ? undefined : result.code,
  }
}

function openSettings() {
  paletteOpen.value = false
  view.value = 'settings'
  railView.value = 'settings'
}

function openApiTest() {
  paletteOpen.value = false
  view.value = 'test'
  railView.value = 'test'
}

function openOps() {
  paletteOpen.value = false
  view.value = 'ops'
  railView.value = 'ops'
  opsVisited.value = true
}

const pageLabel = computed(() => {
  if (view.value === 'settings') return '设置'
  if (view.value === 'test') return '接口测试'
  if (view.value === 'ops') return '运维'
  return ''
})

function backToWorkspace() {
  view.value = 'workspace'
  railView.value = 'database'
}

function onNavigate(target: string) {
  if (target === 'settings') {
    openSettings()
    return
  }

  if (target === 'test') {
    openApiTest()
    return
  }

  if (target === 'ops') {
    openOps()
    return
  }

  view.value = 'workspace'
  railView.value = target

  if (target === 'query') {
    workspace.addQuery()
    push('已新建查询标签')
    return
  }

  if (target === 'database') {
    sidebar.value?.focusFilter()
    return
  }
}

function onUseSql(sql: string) {
  if (!workspace.activeQuery) workspace.addQuery()
  workspace.updateSql(sql)
  push('已载入执行历史', 'success')
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && view.value !== 'workspace') {
    // 弹层/对话框已经消费了 Escape（preventDefault），不再顺带切回工作区
    if (event.defaultPrevented) return
    backToWorkspace()
    return
  }
  if (!(event.metaKey || event.ctrlKey)) return
  const key = event.key.toLowerCase()
  if (key === 'k') {
    event.preventDefault()
    paletteOpen.value = true
    return
  }
  if (key === 't') {
    event.preventDefault()
    workspace.addQuery()
    return
  }
  if (key === ',') {
    event.preventDefault()
    openSettings()
    return
  }
  if (key === 'f' && event.shiftKey) {
    event.preventDefault()
    editorPane.value?.format()
    return
  }
  if (view.value !== 'workspace') return
  if (key === 's') {
    event.preventDefault()
    void editorPane.value?.saveSql(event.shiftKey)
    return
  }
  if (key === 'o') {
    event.preventDefault()
    void editorPane.value?.openSql()
  }
}

/** API 请求页：未保存的临时请求，或已保存接口存在未保存修改 */
function hasPendingApiChanges() {
  return apiDrafts.value.some(draft => {
    if (draft.savedId) return isApiDraftDirty(draft)
    if (draft.name.trim() && draft.name.trim() !== '未命名') return true
    if (draft.url.trim() || draft.bodyText.trim()) return true
    return [...draft.params, ...draft.headers, ...draft.formFields]
      .some(row => row.key.trim() || row.value.trim())
  })
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  const pendingTable = workspace.tabs.some(tab => tab.kind === 'table' && workspace.tableHasDraft(tab.id))
  const pendingSql = workspace.tabs.some(tab => tab.kind === 'query' && tab.dirty && tab.sql.trim())
  if (!pendingTable && !pendingSql && !hasPendingApiChanges()) return
  event.preventDefault()
  event.returnValue = ''
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('beforeunload', onBeforeUnload)
  void workspace.hydrateConnections()
  void checkUpdateOnStartup()
  // 支持 #test / #ops / #settings 深链直达对应页面
  const hash = window.location.hash.replace(/^#/, '')
  if (hash === 'test' || hash === 'ops' || hash === 'settings') {
    view.value = hash
    railView.value = hash
    if (hash === 'ops') opsVisited.value = true
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('beforeunload', onBeforeUnload)
})
</script>

<template>
  <div class="workbench">
    <TitleBar
      :page-label="pageLabel"
      @search="paletteOpen = true"
      @new-connection="openNewConnection"
      @edit-connection="openEditConnection"
      @delete-connection="requestDeleteConnection"
      @back="backToWorkspace"
    />

    <div class="workbench-body" :class="{ 'is-top': settings.state.navLayout === 'top' }">
      <IconRail :active-view="railView" @navigate="onNavigate" @use-sql="onUseSql" />

      <div class="body-main">
        <ApiTestPage v-if="view === 'test'" />
        <SettingsPage v-else-if="view === 'settings'" />

        <template v-else-if="view === 'workspace'">
          <ObjectSidebar
            ref="sidebar"
            @create="openNewConnection"
            @edit="openEditConnection"
            @delete="requestDeleteConnection"
          />

          <main class="main-column" aria-label="SQL 工作区">
            <WorkspaceTabs />
            <template v-if="workspace.activeQuery">
              <EditorPane ref="editorPane" />
              <ResultsPane />
            </template>
            <ResultsPane v-else-if="workspace.activeTab" />
            <div v-else class="workspace-empty" role="status">没有打开的标签，按 {{ shortcut('⌘T') }} 新建查询</div>
          </main>

          <AiPanel v-if="workspace.aiOpen" @close="workspace.aiOpen = false" @open-settings="openSettings" />
        </template>

        <!-- 首次打开后常驻，切走时仅隐藏，保证 SSH 会话与终端输出不中断 -->
        <OpsPage v-if="opsVisited" v-show="view === 'ops'" />
      </div>
    </div>

    <StatusBar v-if="view === 'workspace'" />

    <ConnectionDialog v-model:open="dialogOpen" :connection="editingConnection" :submit="submitConnection" />
    <CommandPalette v-model:open="paletteOpen" :items="commands" />
    <ToastStack placement="top" />
    <GlobalConfirm />
  </div>
</template>
