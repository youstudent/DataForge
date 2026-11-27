<script setup lang="ts">
import { ChevronDown, Search } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import {
  aiClearKey, aiGetConfig, aiSaveConfig, aiSetKey, aiTest, DEFAULT_AI_PRIVACY,
  hasDesktopAi, type AiConfig,
} from '@/features/mysql/ai'
import { clearAllPersistedCredentials } from '@/features/mysql/credentials'
import { useWorkspace } from '@/features/mysql/workspace'
import {
  accentPresets, useSettings, type CredentialStorage, type NavLayout, type ThemeMode,
} from './useSettings'

const { push } = useToast()
const workspace = useWorkspace()
const { state, reset } = useSettings()

interface AppInfo {
  name: string
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
  packaged: boolean
}

const appInfoBridge = (window as unknown as {
  desktop?: { appInfo?: () => Promise<AppInfo> }
}).desktop?.appInfo
const appInfo = ref<AppInfo | null>(null)

interface UpdateResult {
  ok: boolean
  error?: string
  current?: string
  latest?: string
  hasUpdate?: boolean
  notes?: string
  pubDate?: string
  downloadUrl?: string
  sha256?: string
  fileName?: string
}

interface UpdateBridge {
  check: (url: string) => Promise<UpdateResult>
  download: (payload: { url: string; sha256?: string; fileName?: string }) => Promise<{
    ok: boolean
    error?: string
    path?: string
    bytes?: number
  }>
  launch: (filePath: string) => Promise<{ ok: boolean; error?: string }>
  showInFolder: (filePath: string) => Promise<{ ok: boolean; error?: string }>
  onProgress: (callback: (payload: { received: number; total: number }) => void) => () => void
}

const updateBridge = (window as unknown as { desktop?: { update?: UpdateBridge } }).desktop?.update
const updateChecking = ref(false)
const updateResult = ref<UpdateResult | null>(null)
const updateError = ref('')
const downloading = ref(false)
const downloadReceived = ref(0)
const downloadTotal = ref(0)
const updateFilePath = ref('')
const installing = ref(false)
let stopUpdateProgress: (() => void) | null = null

const runtimeLabel = computed(() => {
  const info = appInfo.value
  if (!info) return '未读取到桌面运行时信息；浏览器预览或未重启桌面端时会出现'
  return `Electron ${info.electron} · Chromium ${info.chrome} · Node ${info.node} · ${info.platform} ${info.arch} · ${info.packaged ? '安装版' : '开发版'}`
})

const credentialDescription = computed(() => state.credentialStorage === 'session'
  ? '密码只保留在本次运行内存中，重新连接或退出应用后需重新输入'
  : '使用系统安全存储加密保存连接密码')

const filter = ref('')
const query = computed(() => filter.value.trim().toLowerCase())
const hit = (...texts: string[]) => !query.value || texts.some(text => text.toLowerCase().includes(query.value))

const showAppearance = computed(() => hit('外观', '主题模式', '浅色', '暗色', '跟随系统', '主题配色', '强调色', '导航布局', '侧边栏', '顶部'))
const showEditor = computed(() => hit('编辑器', '字体大小', '字号', '结果集分页', '每页', '自动补全', '格式化', '运行前', '表格'))
const showAi = computed(() => hit('AI 助手', 'AI', '模型', 'API Key', '接口地址', 'Base URL', '大模型', 'OpenAI', 'DeepSeek', 'Ollama', '测试连接', '预设', '单价', '成本', 'Token'))
const showAbout = computed(() => hit('关于', '应用名称', '版本号', '更新', '更新源', 'latest.json', '自动更新', '运行环境', 'Electron'))
const showTray = computed(() => hit('系统托盘', '托盘', '任务栏'))
const showLaunch = computed(() => hit('开机自启动', '开机', '启动'))
const showSecurity = computed(() => hit('数据与安全', '保存连接密码', '密码', '当前会话', '系统加密', '连接超时', '二次确认', 'UPDATE', 'DELETE'))

const hasResult = computed(() =>
  showAppearance.value || showEditor.value || showAi.value || showAbout.value
  || showTray.value || showLaunch.value || showSecurity.value,
)

const aiSupported = hasDesktopAi
const keyDraft = ref('')
const keySaved = ref(false)
const keyBusy = ref(false)
const testing = ref(false)
const aiConfig = reactive<AiConfig>({
  baseUrl: '', model: '', hasKey: false, privacy: { ...DEFAULT_AI_PRIVACY },
})
/** 屏蔽表清单按行编辑，保存时解析成数组交给主进程 */
const blockedTablesDraft = ref('')

function parseBlockedTables(text: string) {
  return text
    .split(/[\n,，、;；]/)
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, 50)
}

async function toggleAiMask() {
  aiConfig.privacy.maskSensitive = !aiConfig.privacy.maskSensitive
  const ok = await persistAiConfig()
  if (ok) {
    push(aiConfig.privacy.maskSensitive ? '已开启敏感字段脱敏' : '已关闭敏感字段脱敏', 'success')
  }
}

const aiPresets = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder' },
]

const currencies = [
  { value: 'USD', label: '$ USD' },
  { value: 'CNY', label: '¥ CNY' },
]

function onCurrency(event: Event) {
  state.aiCurrency = (event.target as HTMLSelectElement).value as typeof state.aiCurrency
  push('已更新成本币种')
}

const activePreset = computed(() => {
  const base = aiConfig.baseUrl.trim().replace(/\/+$/, '')
  return aiPresets.find(preset => preset.baseUrl.replace(/\/+$/, '') === base)?.id ?? ''
})

async function persistAiConfig() {
  state.aiBaseUrl = aiConfig.baseUrl
  state.aiModel = aiConfig.model
  const result = await aiSaveConfig({
    baseUrl: aiConfig.baseUrl,
    model: aiConfig.model,
    privacy: {
      maskSensitive: aiConfig.privacy.maskSensitive,
      blockedTables: parseBlockedTables(blockedTablesDraft.value),
    },
  })
  if (!result.ok) {
    push(result.error ?? '保存配置失败', 'error')
    return false
  }
  if (result.keyCleared) {
    keySaved.value = false
    aiConfig.hasKey = false
    push('接口地址已变更，API Key 已清除，请重新填写', 'warning')
  }
  return true
}

function applyPreset(preset: typeof aiPresets[number]) {
  aiConfig.baseUrl = preset.baseUrl
  aiConfig.model = preset.model
  void persistAiConfig().then(ok => {
    if (ok) push(`已填入 ${preset.label} 配置，可继续修改`, 'success')
  })
}

async function testAi() {
  if (!aiSupported) {
    push('请在桌面端测试连接', 'warning')
    return
  }
  if (!aiConfig.model.trim()) {
    push('请先填写模型名称', 'warning')
    return
  }
  testing.value = true
  const persisted = await persistAiConfig()
  if (!persisted) {
    testing.value = false
    return
  }
  if (!keySaved.value) {
    testing.value = false
    push('请先保存 API Key（接口地址变更后需重新填写）', 'warning')
    return
  }
  const result = await aiTest()
  testing.value = false
  if (!result.ok) {
    push(result.error ?? '连接失败', 'error')
    return
  }
  const reply = result.reply ? `，返回「${result.reply}」` : ''
  push(`连接成功 · ${result.latency ?? 0} ms${reply}`, 'success')
}

onMounted(async () => {
  if (appInfoBridge) {
    try {
      appInfo.value = await appInfoBridge()
    } catch {
      appInfo.value = null
    }
  }
  const config = await aiGetConfig()
  aiConfig.baseUrl = config.baseUrl || state.aiBaseUrl
  aiConfig.model = config.model || state.aiModel
  aiConfig.hasKey = config.hasKey
  aiConfig.privacy = {
    maskSensitive: config.privacy?.maskSensitive !== false,
    blockedTables: Array.isArray(config.privacy?.blockedTables) ? config.privacy.blockedTables : [],
  }
  blockedTablesDraft.value = aiConfig.privacy.blockedTables.join('\n')
  keySaved.value = config.hasKey
})

async function copyDiagnostics() {
  const info = appInfo.value
  if (!info) {
    push('未读取到桌面运行时信息', 'warning')
    return
  }
  const text = [
    `DataForge ${info.version}`,
    `Electron ${info.electron}`,
    `Chromium ${info.chrome}`,
    `Node ${info.node}`,
    `${info.platform} ${info.arch}`,
    info.packaged ? '安装版' : '开发版',
  ].join('\n')
  try {
    await navigator.clipboard.writeText(text)
    push('已复制运行信息', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function formatBytes(value: number) {
  if (!value) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size.toFixed(unit === 0 || size >= 10 ? 0 : 1)} ${units[unit]}`
}

const updateProgress = computed(() => (
  downloadTotal.value ? Math.min(100, Math.round((downloadReceived.value / downloadTotal.value) * 100)) : 0
))

async function checkUpdate() {
  if (!updateBridge) {
    updateError.value = '浏览器预览不支持自动更新，请在安装版中使用'
    return
  }
  const url = state.updateUrl.trim()
  if (!url) {
    updateError.value = '请先填写 latest.json 地址'
    return
  }
  updateChecking.value = true
  updateError.value = ''
  updateResult.value = null
  updateFilePath.value = ''
  downloadReceived.value = 0
  downloadTotal.value = 0
  try {
    const result = await updateBridge.check(url)
    if (!result.ok) {
      updateError.value = result.error || '检查更新失败'
      return
    }
    updateResult.value = result
    push(
      result.hasUpdate ? `发现新版本 ${result.latest}` : `当前已是最新版本（${result.current}）`,
      result.hasUpdate ? 'success' : 'default',
    )
  } catch (error) {
    updateError.value = error instanceof Error ? error.message : '检查更新失败'
  } finally {
    updateChecking.value = false
  }
}

async function downloadUpdate() {
  const result = updateResult.value
  if (!updateBridge || !result?.downloadUrl || downloading.value) return
  downloading.value = true
  updateError.value = ''
  downloadReceived.value = 0
  downloadTotal.value = 0
  stopUpdateProgress?.()
  stopUpdateProgress = updateBridge.onProgress(payload => {
    downloadReceived.value = payload.received
    downloadTotal.value = payload.total
  })
  try {
    const outcome = await updateBridge.download({
      url: result.downloadUrl,
      sha256: result.sha256,
      fileName: result.fileName,
    })
    if (!outcome.ok || !outcome.path) {
      updateError.value = outcome.error || '下载更新失败'
      return
    }
    updateFilePath.value = outcome.path
    push('更新包已下载，可以开始安装', 'success')
  } catch (error) {
    updateError.value = error instanceof Error ? error.message : '下载更新失败'
  } finally {
    downloading.value = false
    stopUpdateProgress?.()
    stopUpdateProgress = null
  }
}

async function installUpdate() {
  if (!updateBridge || !updateFilePath.value || installing.value) return
  const ok = await confirmDialog({
    title: '安装更新',
    description: `将启动安装程序，把 DataForge 升级到 ${updateResult.value?.latest || '新版本'}`,
    detail: '安装过程中应用可能需要关闭；安装完成后请重新启动 DataForge。',
    confirmLabel: '启动安装程序',
  })
  if (!ok) return
  installing.value = true
  try {
    const result = await updateBridge.launch(updateFilePath.value)
    if (!result.ok) {
      updateError.value = result.error || '无法启动安装程序'
      return
    }
    push('安装程序已启动，完成后请重启应用', 'success')
  } finally {
    installing.value = false
  }
}

async function showUpdateFile() {
  if (!updateBridge || !updateFilePath.value) return
  const result = await updateBridge.showInFolder(updateFilePath.value)
  if (!result.ok) updateError.value = result.error || '无法打开下载目录'
}

onBeforeUnmount(() => {
  stopUpdateProgress?.()
})

async function saveAiKey() {  if (!aiSupported) {
    push('请在桌面端配置 API Key', 'warning')
    return
  }
  const value = keyDraft.value.trim()
  if (!value) {
    push('请输入 API Key', 'warning')
    return
  }
  keyBusy.value = true
  const persisted = await persistAiConfig()
  if (!persisted) {
    keyBusy.value = false
    return
  }
  const result = await aiSetKey(value)
  keyBusy.value = false
  if (!result.ok) {
    push(result.error ?? '保存失败', 'error')
    return
  }
  keyDraft.value = ''
  keySaved.value = true
  aiConfig.hasKey = true
  push('API Key 已加密保存，并绑定当前接口地址', 'success')
}

async function clearAiKey() {
  if (!aiSupported) return
  keyBusy.value = true
  const result = await aiClearKey()
  keyBusy.value = false
  if (!result.ok) {
    push(result.error ?? '清除失败', 'error')
    return
  }
  keySaved.value = false
  aiConfig.hasKey = false
  push('已清除 API Key', 'success')
}

const themeOptions: { value: ThemeMode; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '暗色' },
  { value: 'system', label: '跟随系统' },
]

const layoutOptions: { value: NavLayout; label: string }[] = [
  { value: 'top', label: '顶部' },
  { value: 'side', label: '侧边' },
]

const fontSizes = [12, 13, 14, 15]
const pageSizes = [50, 100, 200]
/** Redis 大键阈值：按 MEMORY USAGE 判断，单位 KB */
const bigKeyOptions = [
  { value: 256, label: '256 KB' },
  { value: 512, label: '512 KB' },
  { value: 1024, label: '1 MB' },
  { value: 5120, label: '5 MB' },
  { value: 10240, label: '10 MB' },
]
const credentials = [
  { value: 'keychain', label: '系统加密存储' },
  { value: 'session', label: '仅当前会话' },
]
const timeouts = [15, 30, 60]

function setTheme(mode: ThemeMode) {
  state.themeMode = mode
  const label = themeOptions.find(option => option.value === mode)?.label ?? ''
  push(mode === 'system' ? '已跟随系统主题' : `已切换为${label}主题`, 'success')
}

function setAccent(color: string) {
  state.accent = color
  push('已更新主题配色', 'success')
}

function setLayout(layout: NavLayout) {
  state.navLayout = layout
  push(`导航布局已切换为${layout === 'top' ? '顶部横向菜单' : '侧边栏'}`, 'success')
}

function onFontSize(event: Event) {
  state.fontSize = Number((event.target as HTMLSelectElement).value)
  push(`字号已调整为 ${state.fontSize} px`, 'success')
}

function onPageSize(event: Event) {
  const size = Number((event.target as HTMLSelectElement).value)
  state.pageSize = size
  workspace.setPageSize(size)
  push(`结果集每页加载 ${size} 行`, 'success')
}

async function onCredential(event: Event) {
  const select = event.target as HTMLSelectElement
  const next = select.value as CredentialStorage
  const previous = state.credentialStorage
  if (next === previous) return

  if (next === 'session') {
    const ok = await confirmDialog({
      title: '切换为仅当前会话',
      description: '将清除本机已保存的连接密码，之后的密码只保留在本次运行内存中，重新连接或退出应用后需要重新输入。',
      detail: workspace.connections.length
        ? `涉及 ${workspace.connections.length} 个连接`
        : '将清空本机保存的所有连接凭据',
      confirmLabel: '清除并切换',
      tone: 'danger',
    })
    if (!ok) {
      select.value = previous
      return
    }
    const result = await clearAllPersistedCredentials()
    state.credentialStorage = next
    push(
      result.ok
        ? '已切换为仅当前会话，已清除本机保存的连接密码'
        : `已切换为仅当前会话，但旧凭据清除失败：${result.error ?? '未知错误'}`,
      result.ok ? 'success' : 'warning',
    )
    return
  }

  state.credentialStorage = next
  push('已切换为系统加密存储，下次保存连接时生效', 'success')
}

function onTimeout(event: Event) {
  state.timeout = Number((event.target as HTMLSelectElement).value)
  push(`连接超时设置为 ${state.timeout} 秒，下次连接生效`, 'success')
}

function onBigKeyThreshold(event: Event) {
  state.redisBigKeyKb = Number((event.target as HTMLSelectElement).value) || 1024
  const label = bigKeyOptions.find(option => option.value === state.redisBigKeyKb)?.label ?? `${state.redisBigKeyKb} KB`
  push(`Redis 大键阈值已设置为 ${label}`, 'success')
}

function toggle(key: 'autocomplete' | 'formatOnSave' | 'trayEnabled' | 'minimizeToTray' | 'autoLaunch' | 'confirmWrites', label: string) {
  state[key] = !state[key]
  push(`${label}：${state[key] ? '已开启' : '已关闭'}`)
}

function resetAll() {
  reset()
  workspace.setPageSize(state.pageSize)
  push('已恢复默认设置', 'success')
}
</script>

<template>
  <section class="settings-page" aria-label="设置">
    <header class="settings-header">
      <div class="settings-heading">
        <h1 class="settings-title">设置</h1>
        <p class="settings-subtitle">统一管理外观主题、编辑器偏好、数据安全与系统行为</p>
      </div>
      <div class="settings-actions">
        <label class="settings-search">
          <Search :size="12" :stroke-width="1.8" />
          <input v-model="filter" type="search" placeholder="搜索设置项" aria-label="搜索设置项" />
        </label>
        <button class="settings-reset" type="button" @click="resetAll">恢复默认</button>
      </div>
    </header>

    <div class="settings-divider" />

    <div class="settings-scroll">
      <p v-if="!hasResult" class="settings-empty">没有匹配的设置项</p>

      <div v-show="hasResult" class="settings-columns">
        <div class="settings-column">
          <section v-if="showAppearance" class="set-card">
            <header class="set-card-head">
              <h2>外观</h2>
              <span class="set-badge">实时生效</span>
            </header>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">主题模式</span>
                <span class="set-row-desc">切换浅色 / 暗色 / 跟随系统</span>
              </div>
              <div class="set-segmented" role="group" aria-label="主题模式">
                <button
                  v-for="option in themeOptions"
                  :key="option.value"
                  class="set-segment"
                  :class="{ 'is-active': state.themeMode === option.value }"
                  type="button"
                  :aria-pressed="state.themeMode === option.value"
                  @click="setTheme(option.value)"
                >{{ option.label }}</button>
              </div>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">主题配色</span>
                <span class="set-row-desc">按钮、开关和选中态的强调色</span>
              </div>
              <div class="set-swatches">
                <button
                  v-for="preset in accentPresets"
                  :key="preset.id"
                  class="set-swatch"
                  :class="{ 'is-selected': state.accent === preset.color }"
                  type="button"
                  :title="preset.label"
                  :aria-label="preset.label"
                  :style="{ '--swatch': preset.color }"
                  @click="setAccent(preset.color)"
                ><span /></button>
                <label class="set-swatch is-custom" :class="{ 'is-selected': !accentPresets.some(preset => preset.color === state.accent) }" title="自定义配色">
                  <span />
                  <input type="color" :value="state.accent" aria-label="自定义配色" @input="setAccent(($event.target as HTMLInputElement).value)" />
                </label>
              </div>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">导航布局</span>
                <span class="set-row-desc">侧边栏或顶部横向菜单</span>
              </div>
              <div class="set-segmented" role="group" aria-label="导航布局">
                <button
                  v-for="option in layoutOptions"
                  :key="option.value"
                  class="set-segment"
                  :class="{ 'is-active': state.navLayout === option.value }"
                  type="button"
                  :aria-pressed="state.navLayout === option.value"
                  @click="setLayout(option.value)"
                >{{ option.label }}</button>
              </div>
            </div>
          </section>

          <section v-if="showEditor" class="set-card">
            <header class="set-card-head">
              <h2>编辑器</h2>
            </header>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">字体大小</span>
                <span class="set-row-desc">代码、表格、界面与 AI 面板的字号</span>
              </div>
              <label class="set-select">
                <select :value="state.fontSize" aria-label="字体大小" @change="onFontSize">
                  <option v-for="size in fontSizes" :key="size" :value="size">{{ size }} px</option>
                </select>
                <ChevronDown :size="10" :stroke-width="1.8" class="set-select-chevron" />
              </label>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">结果集分页</span>
                <span class="set-row-desc">单页最多加载的行数</span>
              </div>
              <label class="set-select">
                <select :value="state.pageSize" aria-label="结果集分页" @change="onPageSize">
                  <option v-for="size in pageSizes" :key="size" :value="size">每页 {{ size }} 行</option>
                </select>
                <ChevronDown :size="10" :stroke-width="1.8" class="set-select-chevron" />
              </label>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">自动补全</span>
                <span class="set-row-desc">输入时提示表名与字段名</span>
              </div>
              <button class="set-switch" :class="{ 'is-on': state.autocomplete }" type="button" role="switch" :aria-checked="state.autocomplete" aria-label="自动补全" @click="toggle('autocomplete', '自动补全')">
                <span class="set-knob" />
              </button>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">运行前格式化 SQL</span>
                <span class="set-row-desc">执行整段脚本前自动统一关键字大小写与缩进</span>
              </div>
              <button class="set-switch" :class="{ 'is-on': state.formatOnSave }" type="button" role="switch" :aria-checked="state.formatOnSave" aria-label="运行前格式化 SQL" @click="toggle('formatOnSave', '运行前格式化 SQL')">
                <span class="set-knob" />
              </button>
            </div>
          </section>

          <section v-if="showAi" class="set-card">
            <header class="set-card-head">
              <h2>AI 助手</h2>
              <span class="set-badge">OpenAI 兼容</span>
            </header>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">服务商预设</span>
                <span class="set-row-desc">一键填入常用接口地址与模型</span>
              </div>
              <div class="set-tabs">
                <button
                  v-for="preset in aiPresets"
                  :key="preset.id"
                  class="set-chip"
                  :class="{ 'is-active': activePreset === preset.id }"
                  type="button"
                  @click="applyPreset(preset)"
                >{{ preset.label }}</button>
              </div>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">接口地址</span>
                <span class="set-row-desc">Base URL，可填完整的 chat/completions 地址</span>
              </div>
              <input
                v-model="aiConfig.baseUrl"
                class="set-input"
                type="text"
                spellcheck="false"
                placeholder="https://api.openai.com/v1"
                aria-label="接口地址"
                @change="persistAiConfig"
              />
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">模型</span>
                <span class="set-row-desc">如 gpt-4o-mini、deepseek-chat、qwen2.5-coder</span>
              </div>
              <input
                v-model="aiConfig.model"
                class="set-input"
                type="text"
                spellcheck="false"
                placeholder="填写模型名称"
                aria-label="模型名称"
                @change="persistAiConfig"
              />
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">Token 单价</span>
                <span class="set-row-desc">每 1M tokens 的价格，仅本地估算，0 表示不显示成本</span>
              </div>
              <div class="set-price-row">
                <label class="set-price">
                  <span>输入</span>
                  <input
                    v-model.number="state.aiPriceIn"
                    class="set-input is-price"
                    type="number"
                    min="0"
                    step="0.01"
                    aria-label="输入单价"
                  />
                </label>
                <label class="set-price">
                  <span>输出</span>
                  <input
                    v-model.number="state.aiPriceOut"
                    class="set-input is-price"
                    type="number"
                    min="0"
                    step="0.01"
                    aria-label="输出单价"
                  />
                </label>
                <label class="set-select">
                  <select :value="state.aiCurrency" aria-label="成本币种" @change="onCurrency">
                    <option v-for="item in currencies" :key="item.value" :value="item.value">{{ item.label }}</option>
                  </select>
                  <ChevronDown :size="10" :stroke-width="1.8" class="set-select-chevron" />
                </label>
              </div>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">API Key</span>
                <span class="set-row-desc">{{ keySaved ? '已加密保存，并绑定当前接口地址' : '保存后会绑定当前接口地址，变更地址需重填' }}</span>
              </div>
              <div class="set-key-row">
                <input
                  v-model="keyDraft"
                  class="set-input is-key"
                  type="password"
                  autocomplete="off"
                  spellcheck="false"
                  :placeholder="keySaved ? '已保存，输入新值可覆盖' : 'sk-…'"
                  aria-label="API Key"
                  @keydown.enter="saveAiKey"
                />
                <button class="set-btn is-primary" type="button" :disabled="keyBusy || !aiSupported" @click="saveAiKey">
                  {{ keyBusy ? '保存中' : '保存' }}
                </button>
                <button class="set-btn" type="button" :disabled="keyBusy || !keySaved" @click="clearAiKey">清除</button>
              </div>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">敏感字段脱敏</span>
                <span class="set-row-desc">查询结果里的密码、令牌、手机号等字段替换成 *** 后再发给模型</span>
              </div>
              <button
                class="set-switch"
                :class="{ 'is-on': aiConfig.privacy.maskSensitive }"
                type="button"
                role="switch"
                :aria-checked="aiConfig.privacy.maskSensitive"
                aria-label="敏感字段脱敏"
                @click="toggleAiMask"
              >
                <span class="set-knob" />
              </button>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">禁止 AI 访问的表</span>
                <span class="set-row-desc">每行一个，支持 * 通配；命中的表不会出现在清单里，也无法查询</span>
              </div>
              <textarea
                v-model="blockedTablesDraft"
                class="set-input is-textarea"
                rows="3"
                spellcheck="false"
                placeholder="users&#10;*.payment_*"
                aria-label="禁止 AI 访问的表"
                @change="persistAiConfig"
              />
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">连接测试</span>
                <span class="set-row-desc">使用已保存的 API Key 发起一次最小请求</span>
              </div>
              <button class="set-btn is-primary" type="button" :disabled="testing || !aiSupported" @click="testAi">
                {{ testing ? '测试中…' : '测试连接' }}
              </button>
            </div>

            <p class="set-hint">AI 仅能直接执行只读查询；写操作会先生成确认卡片，由你确认后执行。</p>
          </section>

          <section v-if="showAbout" class="set-card has-gap">
            <header class="set-card-head">
              <h2>关于 DataForge</h2>
            </header>
            <div class="set-tiles">
              <div class="set-tile">
                <span class="set-tile-label">应用名称</span>
                <span class="set-tile-value">DataForge</span>
              </div>
              <div class="set-tile">
                <span class="set-tile-label">版本号</span>
                <span class="set-tile-value is-mono">{{ appInfo?.version || '—' }}</span>
              </div>
            </div>
            <p class="set-hint">{{ runtimeLabel }}</p>
            <div class="set-row is-stack">
              <div class="set-row-text">
                <span class="set-row-label">自动更新</span>
                <span class="set-row-desc">填写自建 latest.json 地址，检查并下载当前平台的安装包</span>
              </div>
              <div class="set-update-form">
                <input
                  v-model="state.updateUrl"
                  class="set-input is-mono"
                  type="url"
                  placeholder="https://example.com/latest.json"
                  aria-label="更新源地址"
                  :disabled="updateChecking || downloading"
                />
                <button
                  class="set-btn"
                  type="button"
                  :disabled="updateChecking || downloading || !state.updateUrl.trim()"
                  @click="checkUpdate"
                >
                  {{ updateChecking ? '检查中…' : '检查更新' }}
                </button>
              </div>
            </div>

            <div v-if="updateResult" class="set-update-result">
              <p class="set-hint">
                当前 {{ updateResult.current || '—' }} · 最新 {{ updateResult.latest || '—' }}
                <template v-if="!updateResult.hasUpdate">（已是最新）</template>
              </p>
              <pre v-if="updateResult.hasUpdate && updateResult.notes" class="set-update-notes">{{ updateResult.notes }}</pre>
              <div v-if="updateResult.hasUpdate" class="set-update-actions">
                <button
                  class="set-btn is-primary"
                  type="button"
                  :disabled="downloading || installing || (!updateFilePath && !updateResult.downloadUrl)"
                  @click="updateFilePath ? installUpdate() : downloadUpdate()"
                >
                  {{ downloading ? '下载中…' : updateFilePath ? '安装更新' : '下载更新' }}
                </button>
                <button v-if="updateFilePath" class="set-btn" type="button" @click="showUpdateFile">
                  打开下载目录
                </button>
              </div>
              <p v-if="downloading" class="set-hint">
                已下载 {{ formatBytes(downloadReceived) }}
                <template v-if="downloadTotal"> / {{ formatBytes(downloadTotal) }}（{{ updateProgress }}%）</template>
              </p>
            </div>
            <p v-if="updateError" class="dlg-warning">{{ updateError }}</p>
            <p v-if="!updateBridge" class="set-hint">浏览器预览不支持自动更新，请在安装版中使用。</p>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">诊断信息</span>
                <span class="set-row-desc">复制版本、运行时与设置摘要，便于反馈问题</span>
              </div>
              <button class="set-btn" type="button" @click="copyDiagnostics">复制诊断信息</button>
            </div>
          </section>
        </div>

        <div class="settings-column">
          <section v-if="showTray" class="set-card">
            <header class="set-card-head">
              <h2>系统托盘</h2>
            </header>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">启用系统托盘</span>
                <span class="set-row-desc">在菜单栏 / 任务栏显示图标，关闭后可随时唤回</span>
              </div>
              <button class="set-switch" :class="{ 'is-on': state.trayEnabled }" type="button" role="switch" :aria-checked="state.trayEnabled" aria-label="启用系统托盘" @click="toggle('trayEnabled', '系统托盘')">
                <span class="set-knob" />
              </button>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">关闭时最小化到托盘</span>
                <span class="set-row-desc">点击关闭按钮时隐藏窗口而非退出应用</span>
              </div>
              <button class="set-switch" :class="{ 'is-on': state.minimizeToTray }" type="button" role="switch" :aria-checked="state.minimizeToTray" aria-label="关闭时最小化到托盘" @click="toggle('minimizeToTray', '关闭时最小化到托盘')">
                <span class="set-knob" />
              </button>
            </div>

            <div class="set-tip">左键单击托盘图标恢复窗口，右键打开快捷菜单。</div>
          </section>

          <section v-if="showLaunch" class="set-card">
            <header class="set-card-head">
              <h2>开机自启动</h2>
            </header>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">开机自动启动</span>
                <span class="set-row-desc">登录系统后自动打开 DataForge</span>
              </div>
              <button class="set-switch" :class="{ 'is-on': state.autoLaunch }" type="button" role="switch" :aria-checked="state.autoLaunch" aria-label="开机自动启动" @click="toggle('autoLaunch', '开机自动启动')">
                <span class="set-knob" />
              </button>
            </div>

            <p class="set-hint">关闭窗口后 DataForge 仍会在后台运行，可从托盘或程序坞重新打开。</p>
          </section>

          <section v-if="showSecurity" class="set-card">
            <header class="set-card-head">
              <h2>数据与安全</h2>
            </header>

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">保存连接密码</span>
                <span class="set-row-desc">{{ credentialDescription }}</span>
              </div>
              <label class="set-select">
                <select :value="state.credentialStorage" aria-label="保存连接密码" @change="onCredential">
                  <option v-for="option in credentials" :key="option.value" :value="option.value">{{ option.label }}</option>
                </select>
                <ChevronDown :size="10" :stroke-width="1.8" class="set-select-chevron" />
              </label>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">连接超时</span>
                <span class="set-row-desc">建立连接的超时时间，修改后下次连接生效</span>
              </div>
              <label class="set-select">
                <select :value="state.timeout" aria-label="连接超时" @change="onTimeout">
                  <option v-for="second in timeouts" :key="second" :value="second">{{ second }} 秒</option>
                </select>
                <ChevronDown :size="10" :stroke-width="1.8" class="set-select-chevron" />
              </label>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">Redis 大键阈值</span>
                <span class="set-row-desc">键的 MEMORY USAGE 达到该值时，在键列表与键详情标记告警</span>
              </div>
              <label class="set-select">
                <select :value="state.redisBigKeyKb" aria-label="Redis 大键阈值" @change="onBigKeyThreshold">
                  <option v-for="option in bigKeyOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                </select>
                <ChevronDown :size="10" :stroke-width="1.8" class="set-select-chevron" />
              </label>
            </div>
            <div class="set-row-divider" />

            <div class="set-row">
              <div class="set-row-text">
                <span class="set-row-label">写操作二次确认</span>
                <span class="set-row-desc">执行写操作前要求确认；无 WHERE 的 UPDATE/DELETE、DROP 库表、TRUNCATE 始终会额外确认</span>
              </div>
              <button class="set-switch" :class="{ 'is-on': state.confirmWrites }" type="button" role="switch" :aria-checked="state.confirmWrites" aria-label="写操作二次确认" @click="toggle('confirmWrites', '写操作二次确认')">
                <span class="set-knob" />
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  </section>
</template>
