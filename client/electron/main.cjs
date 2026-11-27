const {
  app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, protocol, screen, session, shell,
} = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const config = require('./config.cjs')
const apiStore = require('./api-store.cjs')
const apiGlobals = require('./api-globals.cjs')
const apiCookies = require('./api-cookies.cjs')
const credentials = require('./credentials.cjs')
const db = require('./db.cjs')
const redis = require('./redis.cjs')
const sqlite = require('./sqlite.cjs')
const csv = require('./csv.cjs')
const importSource = require('./import-source.cjs')
const uploadGrants = require('./upload-grants.cjs')
const pathGrants = require('./path-grants.cjs')
const exporter = require('./export.cjs')
const ai = require('./ai.cjs')
const capture = require('./capture.cjs')
const httpProxy = require('./http.cjs')
const loadtest = require('./loadtest.cjs')
const sessions = require('./sessions.cjs')
const ops = require('./ops.cjs')
const audit = require('./audit.cjs')
const systemProxy = require('./system-proxy.cjs')
const mitm = require('./mitm.cjs')
const confirmWindow = require('./confirm-window.cjs')
const appUrls = require('./app-url.cjs')

const APP_ID = 'com.mysqlworkbench.client'
/** 打包版只加载应用自身页面：自定义协议比 file:// 更容易做精确校验 */
const { APP_SCHEME, APP_HOST, APP_ENTRY, DEV_URL } = appUrls
/** 主进程确认窗口的本地页面地址：全局导航拦截要放行它自己 */
const CONFIRM_PAGE_URL = pathToFileURL(path.join(__dirname, 'confirm.html')).href
const isAppUrl = raw => appUrls.isAppUrl(raw, app.isPackaged)
const isAppOrigin = raw => appUrls.isAppOrigin(raw, app.isPackaged)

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

  if (app.isPackaged) {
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

/** 按已建立的连接选择驱动：SQLite / Redis / MySQL 共用同一套 IPC 通道 */
function driverOf(id) {
  return sqlite.has(id) ? sqlite : db
}

/** 连接目标：用来判断加密库里保存的密码是否属于当前这个主机 */
function dbTargetOf(profile) {
  if (!profile) return null
  return { host: profile.host, port: profile.port, user: profile.username }
}

/** SSH 隧道目标：没有开启隧道时不需要 SSH 密码 */
function sshTargetOf(profile) {
  if (!profile || !profile.ssh || !profile.sshHost) return null
  return { host: profile.sshHost, port: profile.sshPort, user: profile.sshUser }
}

/**
 * 取密码：显式传入优先；否则只在「保存时的目标 == 当前目标」时复用加密库里的密码。
 * 目标不一致直接拒绝，避免渲染层改掉 host 就把已保存的密码发到别的主机。
 */
function passwordFor(id, slot, target, explicit) {
  const direct = String(explicit || '')
  if (direct) return { ok: true, password: direct }
  if (!id || !target) return { ok: true, password: '' }
  const result = credentials.resolve(id, slot, target)
  if (result.ok) return result
  // 从来没保存过密码：交给服务器判断（Redis 等允许无密码连接）
  if (result.code === 'missing') return { ok: true, password: '' }
  return result
}

/** 一次解析出数据库密码与 SSH 密码 */
function connectionSecrets(id, profile, password, sshPassword) {
  const pass = passwordFor(id, 'primary', dbTargetOf(profile), password)
  if (!pass.ok) return pass
  const target = sshTargetOf(profile)
  const sshPass = target ? passwordFor(id, 'secondary', target, sshPassword) : { ok: true, password: '' }
  if (!sshPass.ok) return sshPass
  return { ok: true, password: pass.password, sshPassword: sshPass.password }
}

/** SQLite 只打开经文件选择器授权过的库文件，避免渲染层拿任意本地文件当数据库 */
function sqliteFileAllowed(profile) {
  if (!profile || profile.source !== 'sqlite') return { ok: false }
  const file = String(profile.file || '').trim()
  if (!file || !pathGrants.allowed(file, 'sqlite')) {
    return { ok: false, error: '该 SQLite 文件未经文件选择器授权，请在连接设置中重新选择文件' }
  }
  return { ok: true }
}

handle('db:test', (_event, profile, password, sshPassword) => {
  if (profile && profile.source === 'sqlite') {
    const checked = sqliteFileAllowed(profile)
    return checked.ok ? sqlite.test(profile) : { ok: false, error: checked.error }
  }
  const secrets = connectionSecrets(profile && profile.id, profile, password, sshPassword)
  if (!secrets.ok) return { ok: false, error: secrets.error }
  return profile && profile.source === 'redis'
    ? redis.test(profile, secrets.password, secrets.sshPassword, settings.timeout)
    : db.test(profile, secrets.password, secrets.sshPassword, settings.timeout)
})
handle('db:connect', (_event, id, profile, password, sshPassword) => {
  if (profile && profile.source === 'sqlite') {
    const checked = sqliteFileAllowed(profile)
    return checked.ok ? sqlite.connect(id, profile) : { ok: false, error: checked.error }
  }
  const secrets = connectionSecrets(id, profile, password, sshPassword)
  if (!secrets.ok) return { ok: false, error: secrets.error }
  return profile && profile.source === 'redis'
    ? redis.connect(id, profile, secrets.password, secrets.sshPassword, settings.timeout)
    : db.connect(id, profile, secrets.password, secrets.sshPassword, settings.timeout)
})
handle('db:disconnect', async (_event, id) => {
  await db.disconnect(id)
  await sqlite.disconnect(id)
  return redis.disconnect(id)
})
handle('db:query-start', (event, payload) => {
  if (payload && sqlite.has(payload.connectionId)) return sqlite.startQuery(payload, event.sender)
  return payload && redis.has(payload.connectionId)
    ? redis.startQuery(payload, event.sender)
    : db.startQuery(payload, event.sender)
})
handle('db:query-cancel', async (_event, requestId) => {
  const result = await db.cancelQuery(requestId)
  if (result && result.ok) return result
  const cached = await redis.cancelQuery(requestId)
  return cached && cached.ok ? cached : sqlite.cancelQuery(requestId)
})
handle('db:transaction', (_event, id, action) => (
  redis.has(id)
    ? { ok: false, error: 'Redis 连接不支持事务面板，请直接执行 MULTI / EXEC 命令' }
    : driverOf(id).transaction(id, action)
))
handle('db:objects', (_event, id, database, options) => (
  redis.has(id) ? redis.listObjects(id, database, options) : driverOf(id).listObjects(id, database)
))
handle('db:redis-key-meta', (_event, id, database, key) => (
  redis.has(id) ? redis.keyMeta(id, database, key) : { ok: false, error: '仅 Redis 连接支持键详情' }
))
handle('db:redis-key-value', (_event, id, database, key) => (
  redis.has(id) ? redis.keyValue(id, database, key) : { ok: false, error: '仅 Redis 连接支持键详情' }
))
handle('db:redis-key-action', (_event, id, database, key, action, value) => (
  redis.has(id) ? redis.keyAction(id, database, key, action, value) : { ok: false, error: '仅 Redis 连接支持键操作' }
))
handle('db:redis-select', (_event, id, database) => (
  redis.has(id) ? redis.selectDatabaseById(id, database) : { ok: false, error: '仅 Redis 连接支持切换 DB' }
))
handle('db:redis-stream-start', (event, payload) => redis.startStream(payload, event.sender))
handle('db:redis-stream-stop', (_event, streamId) => redis.stopStream(streamId))
handle('db:table-meta', (_event, id, database, table) => driverOf(id).tableMeta(id, database, table))
handle('db:table-page', (_event, payload) => driverOf(payload && payload.connectionId).tablePage(payload))
handle('db:table-structure', (_event, id, database, table) => driverOf(id).tableStructure(id, database, table))
handle('db:table-design-preview', (_event, payload) => driverOf(payload && payload.connectionId).tableDesignPreview(payload))
handle('db:table-design-apply', (event, payload) => {
  const task = createTask(event, 'db:design-progress', payload && payload.requestId)
  return driverOf(payload && payload.connectionId).tableDesignApply(payload, task)
    .finally(() => task.done())
})
// SQLite 设计器使用独立载荷（字段 + 类型 + 约束），与 MySQL 的 DDL 生成器解耦
handle('sqlite:table-design-preview', (_event, payload) => sqlite.tableDesignPreview(payload))
handle('sqlite:table-design-apply', (_event, payload) => sqlite.tableDesignApply(payload))
handle('db:table-commit', (_event, payload) => driverOf(payload && payload.connectionId).tableCommit(payload))
handle('db:databases', (_event, id) => (
  redis.has(id) ? redis.listDatabases(id) : driverOf(id).listDatabases(id)
))
handle('db:character-sets', (_event, id) => driverOf(id).characterSets(id))
handle('db:table-convert-charset-preview', (_event, id, payload) => driverOf(id).tableConvertCharsetPreview(id, payload))
handle('db:table-convert-charset-apply', (event, id, payload) => {
  const task = createTask(event, 'db:convert-progress', payload && payload.requestId)
  return driverOf(id).tableConvertCharsetApply(id, payload, task)
    .finally(() => task.done())
})
handle('db:table-action', async (event, id, payload) => {
  const action = String((payload && payload.action) || '')
  const database = String((payload && payload.database) || '')
  const table = String((payload && payload.table) || '')
  if (action === 'drop' || action === 'truncate') {
    const ok = await confirmHighRisk(event, {
      title: action === 'drop' ? '删除表' : '清空表',
      message: action === 'drop'
        ? `确定要删除表「${database}.${table}」吗？`
        : `确定要清空表「${database}.${table}」的全部数据吗？`,
      detail: action === 'drop'
        ? '表结构与数据都会被删除，且无法恢复。'
        : '表结构保留，所有行会被删除，且无法恢复。',
      confirmLabel: action === 'drop' ? '删除表' : '清空数据',
    })
    if (!ok) return { ok: true, canceled: true }
  }
  return driverOf(id).tableAction(id, payload)
})

handle('db:drop-database', async (event, id, database) => {
  const ok = await confirmHighRisk(event, {
    title: '删除数据库',
    message: `确定要删除数据库「${database}」吗？`,
    detail: '库内所有表、视图、例程和数据都会被删除，且无法恢复。',
    confirmLabel: '删除数据库',
  })
  if (!ok) return { ok: true, canceled: true }
  return driverOf(id).dropDatabase(id, database)
})

handle('db:database-charset-preview', (_event, id, payload) => driverOf(id).databaseCharsetPreview(id, payload))
handle('db:database-charset-apply', (_event, id, payload) => driverOf(id).databaseCharsetApply(id, payload))
handle('db:object-definition', (_event, id, payload) => driverOf(id).objectDefinition(id, payload))
handle('db:create-view', (_event, id, payload) => driverOf(id).createView(id, payload))
handle('db:object-apply', (_event, id, payload) => driverOf(id).objectApply(id, payload))
handle('db:object-drop', async (event, id, payload) => {
  const type = String((payload && payload.type) || '')
  const database = String((payload && payload.database) || '')
  const name = String((payload && payload.name) || '')
  const ok = await confirmHighRisk(event, {
    title: '删除对象',
    message: `确定要删除「${database}.${name}」吗？`,
    detail: `对象类型：${type}。删除后无法恢复。`,
    confirmLabel: '删除',
  })
  if (!ok) return { ok: true, canceled: true }
  return driverOf(id).dropObject(id, payload)
})

handle('db:table-import', (event, payload) => {
  let filePath = ''
  try {
    filePath = csv.resolveGrant(payload && payload.token)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  const task = createTask(event, 'db:import-progress', payload && payload.requestId)
  return driverOf(payload && payload.connectionId).tableImport({ ...payload, token: undefined, filePath }, task)
    .finally(() => task.done())
})

/** 取消长任务：CSV 导入、字符集转换、表结构变更 */
handle('task:cancel', (_event, taskId) => cancelTask(taskId))

/**
 * 服务端游标导出：主进程一次 SELECT 流式读取并直接写文件，
 * 渲染层只负责进度展示与取消，避免按页往返。
 */
handle('db:table-export', async (event, payload = {}) => {
  const options = payload || {}
  const driver = driverOf(options.connectionId)
  if (typeof driver.tableExportStream !== 'function') {
    return { ok: false, error: '当前连接类型不支持游标导出' }
  }
  const started = await exporter.start(BrowserWindow.fromWebContents(event.sender), {
    format: options.format,
    columns: options.columns,
    fileName: options.fileName,
    title: options.title,
  })
  if (!started.ok || !started.token) return started

  const task = createTask(event, 'db:export-progress', options.requestId)
  task.setCancel(() => { void exporter.cancel(started.token) })
  try {
    const result = await driver.tableExportStream(options, task, async rows => {
      const written = await exporter.chunk(started.token, rows)
      if (!written.ok) throw new Error(written.error || '写入导出文件失败')
    })
    if (!result.ok) {
      await exporter.cancel(started.token)
      return result
    }
    const done = await exporter.end(started.token)
    if (!done.ok) return done
    return { ...done, elapsed: result.elapsed, database: options.database, table: options.table }
  } catch (error) {
    await exporter.cancel(started.token)
    return { ok: false, error: error.message }
  } finally {
    task.done()
  }
})

handle('csv:pick', async (_event, payload = {}) => {
  const format = importSource.normalizeFormat(payload && payload.format)
  const filters = format === 'xlsx'
    ? [{ name: 'Excel 工作簿', extensions: ['xlsx'] }]
    : format === 'json'
      ? [{ name: 'JSON', extensions: ['json'] }]
      : [{ name: 'CSV / TSV', extensions: ['csv', 'tsv', 'txt'] }, { name: '所有文件', extensions: ['*'] }]
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `选择${format === 'xlsx' ? ' Excel' : format === 'json' ? ' JSON' : ' CSV'} 文件`,
    properties: ['openFile'],
    filters,
  })
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true }
  try {
    const token = csv.grantFile(result.filePaths[0])
    return { ok: true, token, fileName: path.basename(result.filePaths[0]), format }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

// 只接受文件选择器发放的令牌，渲染层无法用任意路径读取本地文件
handle('csv:preview', (_event, payload = {}) => {
  const format = importSource.normalizeFormat(payload && payload.format)
  if (format === 'csv') {
    return csv.previewByToken(payload && payload.token, {
      delimiter: payload && payload.delimiter,
      limit: 30,
    })
  }
  let filePath = ''
  try {
    filePath = csv.resolveGrant(payload && payload.token)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  return importSource.preview(filePath, { format })
})

handle('csv:release', (_event, token) => csv.releaseGrant(token))

/** 本次运行中由文件对话框授权过的 SQL 路径，渲染层不能直接指定任意路径写入 */
const sqlFileGrants = new Set()
const MAX_SQL_FILE_BYTES = 8 * 1024 * 1024

handle('sql:open', async event => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '打开 SQL 文件',
    properties: ['openFile'],
    filters: [
      { name: 'SQL 文件', extensions: ['sql', 'txt'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  }
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true }
  const file = result.filePaths[0]
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { ok: false, error: '请选择 SQL 文件' }
    if (stat.size > MAX_SQL_FILE_BYTES) {
      return { ok: false, error: `文件超过 ${Math.round(MAX_SQL_FILE_BYTES / 1024 / 1024)} MB，请拆分后再打开` }
    }
    const content = fs.readFileSync(file, 'utf8')
    sqlFileGrants.add(path.resolve(file))
    return { ok: true, path: file, name: path.basename(file), content }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

handle('sql:save', async (event, payload) => {
  const content = String((payload && payload.content) || '')
  if (!content.trim()) return { ok: false, error: '编辑器没有可保存的内容' }
  if (Buffer.byteLength(content, 'utf8') > MAX_SQL_FILE_BYTES) {
    return { ok: false, error: '内容超过 8 MB，请拆分后再保存' }
  }

  let target = String((payload && payload.path) || '')
  const requested = target
  // 只有本次会话里由对话框授权过的路径才允许直接覆盖，否则重新弹保存框
  if (target && !sqlFileGrants.has(path.resolve(target))) target = ''
  if (!target) {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const options = {
      title: requested ? '确认保存位置' : '保存 SQL 文件',
      // 重启后恢复的标签会带上旧路径：默认值指向它，但仍需用户确认一次
      defaultPath: requested || String((payload && payload.fileName) || 'query.sql'),
      filters: [{ name: 'SQL 文件', extensions: ['sql'] }],
    }
    const picked = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true }
    target = picked.filePath
  }
  try {
    fs.writeFileSync(target, content, 'utf8')
    sqlFileGrants.add(path.resolve(target))
    return { ok: true, path: target, name: path.basename(target) }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024

/** 保存任意文本（如接口响应体）：目标路径只由主进程的保存对话框决定 */
handle('file:save-text', async (event, payload) => {
  const content = String((payload && payload.content) || '')
  if (!content) return { ok: false, error: '没有可保存的内容' }
  if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_FILE_BYTES) {
    return { ok: false, error: `内容超过 ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB，请先复制或分段保存` }
  }
  const requested = String((payload && payload.fileName) || 'response.txt')
  const safeName = path.basename(requested).replace(/[\\/:*?"<>|]/g, '-').slice(0, 80) || 'response.txt'
  const extension = (path.extname(safeName) || '.txt').replace(/^\./, '')
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '保存响应内容',
    defaultPath: path.join(app.getPath('downloads'), safeName),
    filters: [
      { name: `${extension.toUpperCase()} 文件`, extensions: [extension] },
      { name: '所有文件', extensions: ['*'] },
    ],
  }
  const picked = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
  try {
    fs.writeFileSync(picked.filePath, content, 'utf8')
    return { ok: true, path: picked.filePath }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

/** 选择要上传的文件：只把令牌交给渲染层，真实路径留在主进程 */
handle('file:pick-upload', async event => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '选择要上传的文件',
    properties: ['openFile'],
    filters: [{ name: '所有文件', extensions: ['*'] }],
  }
  const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true }
  try {
    const granted = uploadGrants.grant(picked.filePaths[0])
    return { ok: true, ...granted }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

handle('file:release-upload', (_event, token) => uploadGrants.release(token))

/** 打开文本文件并把内容交给渲染层（导入接口、cURL 等） */
handle('file:open-text', async event => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '选择要导入的文件',
    properties: ['openFile'],
    filters: [
      { name: 'JSON / 文本', extensions: ['json', 'txt', 'curl'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  }
  const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || !picked.filePaths[0]) return { ok: true, canceled: true }
  const file = picked.filePaths[0]
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { ok: false, error: '请选择文件' }
    if (stat.size > MAX_TEXT_FILE_BYTES) {
      return { ok: false, error: `文件超过 ${MAX_TEXT_FILE_BYTES / 1024 / 1024} MB，无法导入` }
    }
    return {
      ok: true,
      path: file,
      name: path.basename(file),
      content: fs.readFileSync(file, 'utf8'),
    }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

handle('app:info', () => ({
  name: app.getName(),
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  packaged: app.isPackaged,
}))

handle('config:load', () => config.loadConnections())
handle('config:save', (_event, list) => config.saveConnections(list))
handle('api-store:load', () => apiStore.loadStore())
handle('api-store:save', (_event, data) => apiStore.saveStore(data))
handle('api-globals:load', () => apiGlobals.loadStore())
handle('api-globals:save', (_event, data) => apiGlobals.saveStore(data))
handle('cookies:list', () => apiCookies.list())
handle('cookies:remove', (_event, id) => apiCookies.remove(id))
handle('cookies:clear', (_event, domain) => apiCookies.clear(domain))

// targets 由渲染层随密码一起提交（db: {host,port,user} / ssh: {host,port,user}），
// 主进程据此把密码绑定到目标，之后的连接只能用在同一目标上
handle('credential:set', (_event, id, password, sshPassword, targets) => (
  credentials.save(id, password, sshPassword, credentials.DEFAULT_SCOPE, targets)
))
handle('credential:has', (_event, id, targets) => credentials.has(id, credentials.DEFAULT_SCOPE, targets))
handle('credential:clear', (_event, id) => credentials.clear(id))
handle('credential:clear-all', () => credentials.clearAll())

handle('ops:test', (_event, payload) => ops.testConnection(payload, settings.timeout))
handle('ops:connect', (event, payload) => ops.connect(payload, event.sender, settings.timeout))
handle('ops:write', (_event, id, data) => ops.write(id, data))
handle('ops:resize', (_event, id, cols, rows) => ops.resize(id, cols, rows))
handle('ops:disconnect', (_event, id) => ops.disconnect(id))
handle('ops:overview', (_event, id) => ops.overview(id))
handle('ops:sftp-home', (_event, id) => ops.sftpHome(id))
handle('ops:sftp-list', (_event, id, remotePath) => ops.sftpList(id, remotePath))
handle('ops:sftp-download', (event, id, remotePath) => ops.sftpDownload(
  BrowserWindow.fromWebContents(event.sender),
  id,
  remotePath,
  progress => emitTo(event.sender, 'ops:transfer-progress', { connectionId: id, ...progress }),
))
handle('ops:sftp-upload', (event, id, remoteDir) => ops.sftpUpload(
  BrowserWindow.fromWebContents(event.sender),
  id,
  remoteDir,
  progress => emitTo(event.sender, 'ops:transfer-progress', { connectionId: id, ...progress }),
))
handle('ops:sftp-mkdir', (_event, id, remotePath) => ops.sftpMkdir(id, remotePath))
handle('ops:sftp-cancel', (_event, id) => ops.cancelTransfer(id))
handle('ops:export-connections', (event, payload) => ops.exportConnections(
  BrowserWindow.fromWebContents(event.sender),
  payload,
))
handle('ops:import-connections', event => ops.importConnections(
  BrowserWindow.fromWebContents(event.sender),
))
handle('ops:pick-key', event => ops.pickKey(
  BrowserWindow.fromWebContents(event.sender),
))
handle('ops:audit-query', (_event, filter) => audit.query(filter))
handle('ops:audit-export', (event, filter) => audit.exportCsv(
  BrowserWindow.fromWebContents(event.sender),
  filter,
))
/**
 * 清空审计属于「销毁证据」级别的操作：主进程确认一次，
 * 并明确提示先导出留档，避免渲染层一个调用就把审计抹掉。
 */
handle('ops:audit-clear', async event => {
  const total = audit.count()
  if (!total) return { ok: true, removed: 0 }
  const ok = await confirmHighRisk(event, {
    title: '清空操作审计',
    message: `将删除本机保存的 ${total} 条运维操作审计记录`,
    detail: [
      '审计记录用于事后追查「谁、何时、在哪台机器上执行过什么」，清空后无法恢复。',
      '',
      '如需留档，请先取消并用「导出 CSV」保存一份。',
    ].join('\n'),
    confirmLabel: '清空记录',
  })
  if (!ok) return { ok: true, canceled: true, removed: 0 }
  return audit.clear()
})
handle('ops:audit-record', (_event, payload) => ops.recordRendererAudit(payload))
handle('ops:host-key-inspect', (_event, payload) => ops.inspectHostKey(payload, settings.timeout))
handle('ops:host-key-trust', (event, payload) => ops.trustHostKey(
  BrowserWindow.fromWebContents(event.sender),
  payload,
  settings.timeout,
))
handle('ops:host-key-forget', (_event, payload) => ops.forgetHostKey(payload))
handle('ops:sftp-remove', async (event, id, remotePath, isDir) => {
  const target = String(remotePath || '')
  const ok = await confirmHighRisk(event, {
    title: '删除远程文件',
    message: isDir ? `确定要删除远程目录「${target}」吗？` : `确定要删除远程文件「${target}」吗？`,
    detail: '远程删除不可撤销，也不会进入回收站。',
    confirmLabel: '删除',
  })
  if (!ok) {
    ops.recordSessionEvent(id, {
      category: 'sftp',
      action: 'delete',
      detail: isDir ? `${target}（目录）` : target,
      result: 'canceled',
      source: 'ui',
    })
    return { ok: true, canceled: true }
  }
  return ops.sftpRemove(id, remotePath, isDir)
})

handle('ai:chat', (event, payload) => ai.chat(payload, event.sender))
handle('ai:cancel', (_event, requestId) => ai.cancel(requestId))
/**
 * AI 写操作：高风险或缺少 WHERE 的变更在执行前由主进程再确认一次。
 * 渲染层的确认卡片只是交互提示，被注入的页面可以静默调用这个通道，
 * 所以「用户同意过」必须由主进程自己取证。
 */
handle('ai:write-approve', async (event, proposalId) => {
  const proposal = ai.getProposal(proposalId)
  if (!proposal) return { ok: false, error: '确认请求已失效，请让 AI 重新生成' }
  if (ai.needsNativeConfirm(proposal)) {
    const target = proposal.target || {}
    const lines = [
      `目标：${[target.connectionName, target.host, target.database].filter(Boolean).join(' · ') || '当前连接'}`,
      proposal.risk === 'high' ? '风险：高（会改动结构或大量数据）' : '风险：中（缺少 WHERE 条件，会影响整张表）',
    ]
    if (proposal.purpose) lines.push(`目的：${proposal.purpose}`)
    lines.push('', proposal.sql.length > 1200 ? proposal.sql.slice(0, 1200) + '\n…（SQL 已截断）' : proposal.sql)
    const ok = await confirmHighRisk(event, {
      title: '执行 AI 建议的变更',
      message: proposal.whereMissing
        ? '该语句没有 WHERE 条件，会修改整张表'
        : 'AI 提交的高风险变更即将执行',
      detail: lines.join('\n'),
      confirmLabel: '执行变更',
    })
    if (!ok) {
      // 用户在主进程确认窗口取消：直接作废提案，避免被重复尝试
      ai.rejectWrite(proposalId)
      return { ok: true, canceled: true }
    }
  }
  return ai.approveWrite(proposalId)
})
handle('ai:write-reject', (_event, proposalId) => ai.rejectWrite(proposalId))
handle('ai:key-has', () => ai.hasKey())
handle('ai:key-set', (_event, key) => ai.setKey(key))
handle('ai:key-clear', () => ai.clearKey())
handle('ai:test', () => ai.test())
handle('ai:config-get', () => ai.getConfig())
handle('ai:config-save', (_event, payload) => ai.saveConfig(payload))

handle('http:request', (_event, payload) => httpProxy.request(payload))
handle('http:cancel', (_event, id) => httpProxy.cancel(id))

handle('capture:info', () => capture.info())
handle('capture:start', async (event, payload) => {
  const requested = Number(payload && payload.port)
  const port = Number.isInteger(requested) && requested >= 1024 && requested <= 65535 ? requested : 9000
  if (process.platform === 'win32' && !systemProxy.isApplied()) {
    const ok = await confirmHighRisk(event, {
      title: '启动抓包',
      message: '启动抓包会修改系统代理设置',
      tone: 'accent',
      detail: [
        `系统代理会指向本机 127.0.0.1:${port}，停止抓包时自动恢复。`,
        '抓包会生成并信任一个本地根证书，HTTPS 流量将被解密后记录在应用内。',
        '请仅在调试自己负责的服务时使用，结束后及时停止抓包。',
      ].join('\n'),
      confirmLabel: '启动抓包',
    })
    if (!ok) return { ok: false, canceled: true, error: '已取消启动抓包' }
  }
  return capture.start(event.sender, payload)
})
handle('capture:stop', () => capture.stop())
handle('capture:list', () => capture.list())
handle('capture:clear', () => capture.clear())

handle('capture:cert-info', () => mitm.info())
handle('capture:cert-install', async event => {
  const info = mitm.info()
  const ok = await confirmHighRisk(event, {
    title: '安装根证书',
    message: '将把 DataForge 抓包根证书安装到当前用户的受信任根证书颁发机构',
    tone: 'accent',
    detail: [
      `证书：${info.commonName}`,
      `指纹：${info.fingerprint}`,
      '',
      '安装后，本机上信任系统证书的程序都会接受由该证书签发的站点证书，HTTPS 内容可被抓包工具解密。',
      '只在你自己的电脑上安装；调试结束后可在「管理用户证书」中手动删除。',
    ].join('\n'),
    confirmLabel: '安装证书',
  })
  if (!ok) return { ok: false, canceled: true, error: '已取消安装证书' }
  return mitm.install()
})
handle('capture:cert-export', async event => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '导出根证书',
    defaultPath: 'DataForge-Capture-CA.crt',
    filters: [{ name: '证书文件', extensions: ['crt', 'pem', 'cer'] }],
  }
  const picked = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
  try {
    fs.copyFileSync(mitm.certificatePath(), picked.filePath)
    return { ok: true, path: picked.filePath }
  } catch (error) {
    return { ok: false, error: error.message }
  }
})

handle('capture:cert-uninstall', async event => {
  const info = mitm.info()
  const ok = await confirmHighRisk(event, {
    title: '卸载根证书',
    message: '将从当前用户的受信任根证书颁发机构中删除 DataForge 抓包根证书',
    detail: [
      `证书：${info.commonName}`,
      `指纹：${info.fingerprint}`,
      '',
      '卸载后 HTTPS 抓包将无法解密，直到重新安装证书。',
    ].join('\n'),
    confirmLabel: '卸载证书',
  })
  if (!ok) return { ok: true, canceled: true }
  return mitm.uninstall()
})

handle('capture:cert-regenerate', async event => {
  const info = mitm.info()
  const ok = await confirmHighRisk(event, {
    title: '重新生成根证书',
    message: '当前根证书有效期过长，将重新生成一张并替换本地文件',
    detail: [
      `现有指纹：${info.fingerprint}`,
      `有效期至：${info.notAfter}`,
      '',
      '生成后需要重新「安装到系统」，旧证书不会自动从系统信任区移除，',
      '如不再使用请在证书管理器里手动删除旧证书。',
    ].join('\n'),
    confirmLabel: '重新生成',
  })
  if (!ok) return { ok: true, canceled: true }
  return mitm.regenerate()
})

handle('loadtest:start', async (event, payload) => {
  const plan = loadtest.preview(payload)
  if (!plan.ok) return plan
  const ok = await confirmHighRisk(event, {
    title: '启动压测',
    message: `即将向 ${plan.url} 发起压测`,
    detail: [
      `${plan.method} · ${plan.summary}`,
      '',
      '目标服务会收到大量真实请求，请确认这是你有权压测的地址；',
      '压测期间可以随时停止，已发出的请求无法撤回。',
    ].join('\n'),
    confirmLabel: '开始压测',
    tone: 'accent',
  })
  if (!ok) return { ok: true, canceled: true }
  return loadtest.start(event.sender, payload)
})
handle('loadtest:stop', () => loadtest.stop())
handle('loadtest:state', () => loadtest.state())

handle('sessions:list', () => sessions.list())
handle('sessions:save', (_event, payload) => sessions.save(payload))
handle('sessions:remove', (_event, id) => sessions.remove(id))

// 导出格式由 payload.format 决定（csv / json / xlsx），主进程负责选文件与流式写入
handle('export:start', (event, payload) => exporter.start(BrowserWindow.fromWebContents(event.sender), payload))
handle('export:chunk', (_event, token, rows) => exporter.chunk(token, rows))
handle('export:end', (_event, token) => exporter.end(token))
handle('export:cancel', (_event, token) => exporter.cancel(token))

handle('ssh:pick-key', async event => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: '选择 SSH 私钥',
    properties: ['openFile', 'showHiddenFiles'],
    defaultPath: path.join(app.getPath('home'), '.ssh'),
  })
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true }
  try {
    pathGrants.grant(result.filePaths[0], 'sshKey')
  } catch {
    return { ok: false, error: '无法登记私钥路径' }
  }
  return { ok: true, path: result.filePaths[0] }
})

/** SQLite 连接只需要一个本地库文件，路径一律通过原生对话框授权 */
handle('sqlite:pick-file', async event => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '选择 SQLite 数据库文件',
    properties: ['openFile', 'showHiddenFiles'],
    filters: [
      { name: 'SQLite 数据库', extensions: ['db', 'sqlite', 'sqlite3', 'db3'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  }
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true }
  try {
    pathGrants.grant(result.filePaths[0], 'sqlite')
  } catch {
    return { ok: false, error: '无法登记 SQLite 文件路径' }
  }
  return { ok: true, path: result.filePaths[0] }
})

handle('sqlite:create-file', async event => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  const options = {
    title: '新建 SQLite 数据库文件',
    defaultPath: path.join(app.getPath('documents'), 'database.db'),
    filters: [{ name: 'SQLite 数据库', extensions: ['db'] }],
  }
  const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return { ok: false, canceled: true }
  // 用户可能省略扩展名，统一补成 .db，避免后续打开时难以识别
  const file = /\.(?:db|sqlite|sqlite3|db3)$/i.test(result.filePath) ? result.filePath : result.filePath + '.db'
  try {
    if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.alloc(0))
    pathGrants.grant(file, 'sqlite')
  } catch (error) {
    return { ok: false, error: error.message }
  }
  return { ok: true, path: file }
})

app.whenReady().then(() => {
  app.setAppUserModelId(APP_ID)
  if (app.isPackaged) {
    registerAppProtocol()
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
  }
  // 先加固再建窗口：web-contents-created 要在第一个窗口创建之前注册
  hardenApp()
  // 上次异常退出可能残留系统代理，启动时恢复
  void systemProxy.restoreFromCrash()
  createWindow()
  applySettings()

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
