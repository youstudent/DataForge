import { reactive, watch } from 'vue'
import { reportStorageFailure } from '@/lib/storage'

export type ThemeMode = 'light' | 'dark' | 'system'
export type NavLayout = 'top' | 'side'
export type CredentialStorage = 'keychain' | 'session'
export type AiCurrency = 'USD' | 'CNY'

export interface SettingsState {
  themeMode: ThemeMode
  accent: string
  navLayout: NavLayout
  fontSize: number
  pageSize: number
  autocomplete: boolean
  /** 运行 SQL 前自动格式化整段脚本 */
  formatOnSave: boolean
  trayEnabled: boolean
  minimizeToTray: boolean
  autoLaunch: boolean
  credentialStorage: CredentialStorage
  timeout: number
  confirmWrites: boolean
  /** Redis 大键阈值（KB）：MEMORY USAGE 超过该值在键列表/键详情告警 */
  redisBigKeyKb: number
  /** OpenAI 兼容接口的 Base URL，例如 https://api.openai.com/v1 */
  aiBaseUrl: string
  /** 模型名称，例如 gpt-4o-mini / deepseek-chat / qwen2.5-coder */
  aiModel: string
  /** 每 1M 输入 token 的单价，0 表示不估算成本 */
  aiPriceIn: number
  /** 每 1M 输出 token 的单价 */
  aiPriceOut: number
  aiCurrency: AiCurrency
  /** 自建更新清单 latest.json 的地址，空表示未配置 */
  updateUrl: string
}

export const DEFAULT_ACCENT = '#7c3aed'

export const accentPresets = [
  { id: 'graphite', label: 'Graphite', color: '#18181b' },
  { id: 'slate', label: 'Slate', color: '#52525b' },
  { id: 'purple', label: 'Purple', color: DEFAULT_ACCENT },
  { id: 'blue', label: 'Blue', color: '#2563eb' },
  { id: 'teal', label: 'Teal', color: '#0d9488' },
  { id: 'green', label: 'Green', color: '#16a34a' },
  { id: 'amber', label: 'Amber', color: '#f59e0b' },
  { id: 'rose', label: 'Rose', color: '#f43f5e' },
]

const DEFAULTS: SettingsState = {
  themeMode: 'light',
  accent: DEFAULT_ACCENT,
  navLayout: 'side',
  fontSize: 13,
  pageSize: 100,
  autocomplete: true,
  formatOnSave: false,
  trayEnabled: true,
  minimizeToTray: true,
  autoLaunch: false,
  credentialStorage: 'keychain',
  timeout: 15,
  confirmWrites: true,
  redisBigKeyKb: 1024,
  aiBaseUrl: 'https://api.openai.com/v1',
  aiModel: '',
  aiPriceIn: 0,
  aiPriceOut: 0,
  aiCurrency: 'USD',
  updateUrl: '',
}

const STORAGE_KEY = 'dataforge.settings'

function load(): Partial<SettingsState> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    // 旧版本区分 keychain/file，但底层都是系统安全存储，统一迁移
    if (parsed.credentialStorage === 'file') parsed.credentialStorage = 'keychain'
    return parsed as Partial<SettingsState>
  } catch {
    return {}
  }
}

export const settingsState = reactive<SettingsState>({ ...DEFAULTS, ...load() })

const darkMedia = window.matchMedia('(prefers-color-scheme: dark)')

/** 依据主题模式解析出实际生效的主题 */
export function resolveTheme(): 'light' | 'dark' {
  if (settingsState.themeMode === 'system') return darkMedia.matches ? 'dark' : 'light'
  return settingsState.themeMode
}

export function isDark() {
  return resolveTheme() === 'dark'
}

/** 强调色、字号缩放、代码字号与暗色主题通过 CSS 变量 / data 属性下发 */
function applyTokens() {
  const root = document.documentElement.style
  const dark = isDark()

  if (settingsState.accent === DEFAULT_ACCENT) {
    root.removeProperty('--accent')
    if (dark) {
      root.setProperty('--accent-soft', '#2b2242')
      root.setProperty('--accent-wash', '#231c33')
      root.setProperty('--accent-dim', '#8b6fd1')
    } else {
      root.removeProperty('--accent-soft')
      root.removeProperty('--accent-wash')
      root.removeProperty('--accent-dim')
    }
  } else {
    const base = dark ? '#16161a' : '#ffffff'
    root.setProperty('--accent', settingsState.accent)
    root.setProperty('--accent-soft', `color-mix(in srgb, ${settingsState.accent} ${dark ? '26%' : '13%'}, ${base})`)
    root.setProperty('--accent-wash', `color-mix(in srgb, ${settingsState.accent} ${dark ? '16%' : '6%'}, ${base})`)
    root.setProperty('--accent-dim', `color-mix(in srgb, ${settingsState.accent} ${dark ? '55%' : '45%'}, ${base})`)
  }

  const fontSize = Number(settingsState.fontSize) || 13
  // 默认 13px 对应设计稿的 1.18 倍 UI 缩放；AI 面板使用 1 为基准的比例
  root.setProperty('--fs-scale', ((fontSize / 13) * 1.18).toFixed(3))
  root.setProperty('--agent-font-scale', (fontSize / 13).toFixed(3))
  root.setProperty('--code-size', `${fontSize}px`)
}

export function applyTheme() {
  document.documentElement.dataset.theme = resolveTheme()
  applyTokens()
}

watch(settingsState, () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settingsState))
  } catch {
    // 隐私模式或配额写满：设置继续在内存生效，但要提示用户重启后会丢失
    reportStorageFailure()
  }
  applyTheme()
}, { deep: true })

darkMedia.addEventListener('change', () => {
  if (settingsState.themeMode === 'system') applyTheme()
})

export function useSettings() {
  function reset() {
    Object.assign(settingsState, DEFAULTS)
    applyTheme()
  }

  function apply() {
    applyTheme()
  }

  return { state: settingsState, defaults: DEFAULTS, reset, apply }
}
