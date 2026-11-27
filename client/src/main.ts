import { createPinia } from 'pinia'
import { createApp } from 'vue'
import App from './App.vue'
// 字体本地自托管：不再引用 Google Fonts（外链握手在国内网络下会失败，且 CSP 可收敛到 'self'）
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './assets/main.css'

const MOUNT_SELECTOR = '#app'
const LOG_PREFIX = '[mysql-workbench]'

function logError(scope: string, error: unknown, detail?: unknown) {
  console.error(`${LOG_PREFIX} ${scope}`, error, detail ?? '')
}

function renderFatalError(message: string) {
  const container = document.querySelector<HTMLElement>(MOUNT_SELECTOR) ?? document.body
  container.textContent = ''
  const panel = document.createElement('div')
  panel.className = 'app-fatal'
  panel.setAttribute('role', 'alert')
  const heading = document.createElement('h1')
  heading.textContent = '应用启动失败'
  const description = document.createElement('p')
  description.textContent = message
  panel.append(heading, description)
  container.append(panel)
}

function registerGlobalErrorHandlers() {
  window.addEventListener('error', event => logError('未捕获异常', event.error ?? event.message))
  window.addEventListener('unhandledrejection', event => logError('未处理的 Promise 拒绝', event.reason))
}

function createWorkspaceApp() {
  const app = createApp(App)

  app.config.performance = import.meta.env.DEV
  app.config.errorHandler = (error, instance, info) => logError(`组件渲染错误（${info}）`, error, instance)
  if (import.meta.env.DEV) {
    app.config.warnHandler = (message, instance, trace) => {
      console.warn(`${LOG_PREFIX} Vue 警告：${message}`, trace, instance)
    }
  }

  app.use(createPinia())
  return app
}

function bootstrap() {
  const container = document.querySelector<HTMLElement>(MOUNT_SELECTOR)
  if (!container) throw new Error(`页面缺少挂载节点 ${MOUNT_SELECTOR}`)

  registerGlobalErrorHandlers()
  const app = createWorkspaceApp()
  app.mount(container)
  return app
}

try {
  bootstrap()
} catch (error) {
  logError('应用启动失败', error)
  renderFatalError(error instanceof Error ? error.message : String(error))
}
