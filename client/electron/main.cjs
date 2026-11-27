const {
  app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, protocol, screen, session, shell,
} = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { pathToFileURL } = require('node:url')
const db = require('./db.cjs')
const redis = require('./redis.cjs')
const sqlite = require('./sqlite.cjs')
const exporter = require('./export.cjs')
const ai = require('./ai.cjs')
const capture = require('./capture.cjs')
const loadtest = require('./loadtest.cjs')
const sessions = require('./sessions.cjs')
const audit = require('./audit.cjs')
const systemProxy = require('./system-proxy.cjs')
const confirmWindow = require('./confirm-window.cjs')
const appUrls = require('./app-url.cjs')

const APP_ID = 'com.mysqlworkbench.client'
/** E2E 冒烟模式：沿用生产加载路径（自定义协议 + dist），但使用独立的临时 userData */
const IS_SMOKE = process.env.DATAFORGE_SMOKE === '1'
if (IS_SMOKE) app.setPath('userData', path.join(os.tmpdir(), `dataforge-smoke-${process.pid}`))

/**
 * 单实例：关闭窗口只是最小化到托盘，再次启动不应再开一个进程共用缓存目录
 * （多实例会让 Chromium 报 "Unable to move the cache: 拒绝访问" 并各自抢缓存）。
 * 冒烟模式使用独立 userData，跳过锁，避免被正在运行的开发实例拦住。
 */
if (!IS_SMOKE && !app.requestSingleInstanceLock()) {
  app.quit()
  return
}
/** 打包版只加载应用自身页面：自定义协议比 file:// 更容易做精确校验 */
const { APP_SCHEME, APP_HOST, APP_ENTRY, DEV_URL } = appUrls
/** 主进程确认窗口的本地页面地址：全局导航拦截要放行它自己 */
const CONFIRM_PAGE_URL = pathToFileURL(path.join(__dirname, 'confirm.html')).href
const isAppUrl = raw => appUrls.isAppUrl(raw, app.isPackaged || IS_SMOKE)
const isAppOrigin = raw => appUrls.isAppOrigin(raw, app.isPackaged || IS_SMOKE)

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
])

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
}

/** 把 app://dataforge/xxx 映射到 dist 目录，禁止越界访问 */
function registerAppProtocol() {
  const distDir = path.resolve(__dirname, '..', 'dist')
  protocol.handle(APP_SCHEME, request => {
    let url
    try {
      url = new URL(request.url)
    } catch {
      return new Response('bad request', { status: 400 })
    }
    if (url.host !== APP_HOST) return new Response('not found', { status: 404 })

    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html'
    const target = path.resolve(distDir, relative)
    if (target !== distDir && !target.startsWith(distDir + path.sep)) {
      return new Response('forbidden', { status: 403 })
    }
    try {
      const data = fs.readFileSync(target)
      const type = MIME_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream'
      return new Response(data, { headers: { 'content-type': type } })
    } catch {
      return new Response('not found', { status: 404 })
    }
  })
}

/** 只接受应用自身页面发起的 IPC，避免被注入页面调用数据库或凭据接口 */
function trustedSender(event) {
  return isAppUrl(event.senderFrame && event.senderFrame.url)
}

function handle(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trustedSender(event)) throw new Error('拒绝来自非应用页面的请求')
    return handler(event, ...args)
  })
}

function on(channel, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!trustedSender(event)) return
    handler(event, ...args)
  })
}

/**
 * 高风险操作在主进程再确认一次：
 * 渲染层的确认框只是交互提示，被注入的页面可以绕过，这里的原生弹窗才是安全边界。
 */
async function confirmHighRisk(event, options) {
  const owner = BrowserWindow.fromWebContents(event.sender)
  try {
    return await confirmWindow.request(owner, {
      title: options.title,
      message: options.message,
      detail: options.detail || '',
      confirmLabel: options.confirmLabel || '继续',
      tone: options.tone || 'danger',
      theme: settings.theme === 'dark' ? 'dark' : 'light',
      accent: settings.accent,
      fontScale: settings.fontScale,
    })
  } catch {
    // 兜底：确认窗口创建失败时退回系统对话框，保证操作仍可完成
    const boxOptions = {
      type: 'warning',
      buttons: ['取消', options.confirmLabel || '继续'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: options.title,
      message: options.message,
      detail: options.detail,
    }
    const result = owner ? await dialog.showMessageBox(owner, boxOptions) : await dialog.showMessageBox(boxOptions)
    return result.response === 1
  }
}

/** taskId -> { cancelled, cancel }，长任务统一在这里登记，支持进度推送与取消 */
const tasks = new Map()

/**
 * 长任务：渲染层生成 requestId 作为任务标识（这样在结果返回前就能取消），
 * 主进程按 taskId 推送进度并接受取消。
 */
function createTask(event, channel, requestId) {
  const taskId = String(requestId || '').trim()
    || 'task-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
  const sender = event.sender
  const state = { cancelled: false, cancels: [] }
  tasks.set(taskId, state)
  return {
    taskId,
    signal: state,
    /** 允许叠加多个取消动作（例如驱动层终止查询 + 导出层删除半截文件），逐个执行 */
    setCancel(fn) {
      if (typeof fn === 'function' && !state.cancels.includes(fn)) state.cancels.push(fn)
    },
    progress(payload) {
      if (sender.isDestroyed()) return
      try {
        sender.send(channel, { taskId, ...payload })
      } catch {
        /* 窗口关闭后忽略 */
      }
    },
    done() {
      tasks.delete(taskId)
    },
  }
}

function cancelTask(taskId) {
  const state = tasks.get(String(taskId || ''))
  if (!state) return { ok: false, error: '任务已结束' }
  state.cancelled = true
  for (const cancel of state.cancels) {
    try {
      cancel()
    } catch {
      /* 单个取消动作失败不影响其余清理，任务会在下一批次自行退出 */
    }
  }
  return { ok: true }
}

/** 向渲染层推送事件，窗口已关闭时静默忽略 */
function emitTo(sender, channel, payload) {
  if (!sender || sender.isDestroyed()) return
  try {
    sender.send(channel, payload)
  } catch {
    /* 忽略 */
  }
}

let mainWindow = null
let tray = null
let quitting = false
let settings = {
  trayEnabled: true,
  minimizeToTray: true,
  autoLaunch: false,
  timeout: 15,
  theme: 'light',
  accent: '#7c3aed',
  fontScale: 1.18,
}

function showWindow() {
  if (!mainWindow) {
    createWindow()
    return
  }
  mainWindow.show()
  mainWindow.focus()
}

/** 第二个实例启动时把已有窗口唤到前台，而不是再开一个窗口 */
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  showWindow()
})

function createTray() {
  if (tray) return
  const iconDir = app.isPackaged
    ? path.join(process.resourcesPath, 'build')
    : path.join(__dirname, '..', 'build')
  let image = nativeImage.createFromPath(path.join(iconDir, 'icon.ico'))
  if (image.isEmpty()) image = nativeImage.createFromPath(path.join(iconDir, 'icon.png'))
  if (image.isEmpty()) return
  try {
    tray = new Tray(image)
  } catch {
    return
  }
  tray.setToolTip('DataForge')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showWindow() },
    { type: 'separator' },
    { label: '退出 DataForge', click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('click', () => {
    if (mainWindow && mainWindow.isVisible()) mainWindow.hide()
    else showWindow()
  })
}

function destroyTray() {
  if (!tray) return
  tray.destroy()
  tray = null
}

function applySettings(next = {}) {
  settings = { ...settings, ...next }
  if (settings.trayEnabled) createTray()
  else destroyTray()

  if (process.platform !== 'darwin') {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(settings.autoLaunch) })
    } catch {
      /* 部分环境不支持开机自启 */
    }
  }
}

/** 窗口大小/位置记忆文件，放在 userData 下，随应用卸载清理 */
function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json')
}

/**
 * 读取上次的窗口状态：
 * 显示器数量/分辨率变化后旧坐标可能整窗落在屏幕外，此时丢弃位置只保留尺寸。
 */
function loadWindowState() {
  let saved
  try {
    saved = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'))
  } catch {
    return null
  }
  const bounds = saved && saved.bounds
  if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return null

  const width = Math.max(Math.round(bounds.width), 960)
  const height = Math.max(Math.round(bounds.height), 600)
  const maximized = Boolean(saved.maximized)
  const hasPosition = Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
  // 至少 80×40 的窗口区域落在某块屏幕的工作区内才算可见
  const visible = hasPosition && screen.getAllDisplays().some(({ workArea }) => (
    bounds.x + 80 < workArea.x + workArea.width
    && bounds.x + width - 80 > workArea.x
    && bounds.y + 40 < workArea.y + workArea.height
    && bounds.y + height - 40 > workArea.y
  ))
  return visible
    ? { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height, maximized }
    : { width, height, maximized }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    // 最大化/最小化时保留还原后的尺寸，避免下次启动尺寸被拉满
    const bounds = mainWindow.isMaximized() || mainWindow.isMinimized()
      ? mainWindow.getNormalBounds()
      : mainWindow.getBounds()
    fs.writeFileSync(windowStateFile(), JSON.stringify({ bounds, maximized: mainWindow.isMaximized() }))
  } catch {
    /* 记忆窗口状态失败不影响退出流程 */
  }
}

function createWindow() {
  const saved = loadWindowState()
  mainWindow = new BrowserWindow({
    width: saved?.width ?? 1280,
    height: saved?.height ?? 800,
    ...(saved?.x === undefined ? {} : { x: saved.x, y: saved.y }),
    minWidth: 960,
    minHeight: 600,
    title: 'DataForge',
    backgroundColor: '#ffffff',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  if (saved?.maximized) mainWindow.maximize()

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  mainWindow.on('close', () => saveWindowState())

  mainWindow.on('close', event => {
    if (!quitting && settings.trayEnabled && settings.minimizeToTray) {
      event.preventDefault()
      mainWindow.hide()
    }
  })

  // 渲染进程检测到未提交表数据或未保存 SQL 时会阻止 beforeunload，这里用原生弹窗确认退出
  mainWindow.webContents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['取消', '放弃修改并退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '未保存的内容',
      message: '当前有未提交的表数据修改、未保存的 SQL 或接口请求修改',
      detail: '退出应用会丢失这些内容。仍要退出吗？',
    })
    if (choice === 1) event.preventDefault()
    else quitting = false
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (app.isPackaged || IS_SMOKE) {
    mainWindow.loadURL(APP_ENTRY)
  } else {
    mainWindow.loadURL(DEV_URL)
  }
}

/**
 * 全局加固：对所有 webContents（主窗口、确认窗口、将来新增的窗口）统一生效。
 * - 权限请求默认拒绝，只放行应用自己页面上的剪贴板读写（复制 SQL / 粘贴命令）；
 * - 一律不开子窗口，http(s) 链接交给系统浏览器；
 * - 禁止导航到应用页面以外的地址；
 * - 未启用 webview，直接禁止挂载。
 */
function hardenApp() {
  /** 只放行应用自己页面上的剪贴板读写，其余权限（摄像头 / 麦克风 / 通知 / 定位等）全部拒绝 */
  const ALLOWED_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write'])
  const allow = (permission, origin) => ALLOWED_PERMISSIONS.has(permission) && isAppOrigin(origin)
  const defaultSession = session.defaultSession

  defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(allow(permission, contents && contents.getURL ? contents.getURL() : ''))
  })
  defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin) => {
    const origin = requestingOrigin || (contents && contents.getURL ? contents.getURL() : '')
    return allow(permission, origin)
  })

  /** 导航拦截：应用页面之外只放行确认窗口自身的本地页面 */
  const guardNavigation = (event, url) => {
    if (isAppUrl(url) || url === CONFIRM_PAGE_URL) return
    event.preventDefault()
  }

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    contents.on('will-navigate', guardNavigation)
    // 服务端 302 走的是 will-redirect，will-navigate 拦不到
    contents.on('will-redirect', guardNavigation)
    contents.on('will-attach-webview', event => event.preventDefault())
  })
}

on('settings:sync', (_event, next) => applySettings(next))

/**
 * IPC 按域拆到 electron/ipc/*：main.cjs 只保留窗口、安全边界、高风险确认与生命周期。
 * 这里的 ctx 是各域共享的主进程能力，新增通道时优先放进对应域模块。
 */
const ipcContext = {
  handle,
  on,
  app,
  dialog,
  BrowserWindow,
  createTask,
  cancelTask,
  confirmHighRisk,
  emitTo,
  getSettings: () => settings,
  getMainWindow: () => mainWindow,
}
require('./ipc/app.cjs')(ipcContext)
require('./ipc/db.cjs')(ipcContext)
require('./ipc/files.cjs')(ipcContext)
require('./ipc/ops.cjs')(ipcContext)
require('./ipc/ai.cjs')(ipcContext)
require('./ipc/net.cjs')(ipcContext)
require('./ipc/update.cjs')(ipcContext)
app.whenReady().then(() => {
  app.setAppUserModelId(APP_ID)
  if (app.isPackaged || IS_SMOKE) {
    registerAppProtocol()
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
  }
  // 先加固再建窗口：web-contents-created 要在第一个窗口创建之前注册
  hardenApp()
  // 上次异常退出可能残留系统代理，启动时恢复
  void systemProxy.restoreFromCrash()
  createWindow()
  applySettings()
  if (IS_SMOKE) void require('./smoke.cjs').run(mainWindow)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else showWindow()
  })
})

app.on('before-quit', () => {
  quitting = true
  ai.cancelAll()
  capture.stop()
  loadtest.stop()
  exporter.cancelAll()
})

app.on('will-quit', () => {
  sessions.close()
  audit.close()
  void db.closeAll()
  void redis.closeAll()
  void sqlite.closeAll()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !settings.trayEnabled) app.quit()
})
