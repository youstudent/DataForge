/**
 * 应用内风格的高风险操作确认窗口。
 * 由主进程创建并持有结果，渲染层无法伪造「用户已确认」，同时保持与主界面一致的视觉。
 */
const { BrowserWindow, ipcMain } = require('electron')
const path = require('node:path')

// 卡片四周留白，用于显示投影（与 confirm.html 的 body padding 保持一致）
const PAD = 40
// 与应用内确认框一致：卡片宽 560px，两侧再留出投影空间
const CARD_WIDTH = 560
const WIDTH = CARD_WIDTH + PAD * 2
const MIN_CARD_HEIGHT = 150
const MIN_HEIGHT = MIN_CARD_HEIGHT + PAD * 2
const MAX_HEIGHT = 560

/** 同一时间只弹一个确认窗口，避免多个操作叠加 */
let queue = Promise.resolve()

function request(parent, options = {}) {
  const run = () => open(parent, options)
  const result = queue.then(run, run)
  queue = result.then(() => {}, () => {})
  return result
}

function centerOn(parent, win) {
  try {
    if (!parent || parent.isDestroyed()) {
      win.center()
      return
    }
    const bounds = parent.getBounds()
    const [width, height] = win.getSize()
    win.setPosition(
      Math.round(bounds.x + (bounds.width - width) / 2),
      Math.round(bounds.y + (bounds.height - height) / 2),
    )
  } catch {
    win.center()
  }
}

function open(parent, options) {
  return new Promise(resolve => {
    let settled = false
    const win = new BrowserWindow({
      width: WIDTH,
      height: MIN_HEIGHT,
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      modal: Boolean(parent && !parent.isDestroyed()),
      show: false,
      frame: false,
      transparent: true,
      hasShadow: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'confirm-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 固定 1 倍缩放：Chromium 会按 origin 记住缩放级别，避免影响尺寸计算
        zoomFactor: 1,
      },
    })

    const finish = choice => {
      if (settled) return
      settled = true
      ipcMain.removeListener('confirm:resolve', onResolve)
      ipcMain.removeListener('confirm:resize', onResize)
      try {
        win.destroy()
      } catch {
        /* 已销毁 */
      }
      resolve(Boolean(choice))
    }

    const onResolve = (event, choice) => {
      if (event.sender !== win.webContents) return
      finish(choice)
    }

    let maxHeight = MAX_HEIGHT
    try {
      if (parent && !parent.isDestroyed()) {
        const bounds = parent.getBounds()
        maxHeight = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, bounds.height - 80))
      }
    } catch {
      /* 忽略 */
    }

    let shown = false
    // 页面上报的是卡片自身高度，窗口还要加上四周留白
    const applyHeight = cardHeight => {
      const wanted = Math.ceil(Number(cardHeight) || MIN_CARD_HEIGHT) + PAD * 2
      const value = Math.max(MIN_HEIGHT, Math.min(maxHeight, wanted))
      win.setContentSize(WIDTH, value)
      if (shown) return
      shown = true
      centerOn(parent, win)
      win.show()
      win.focus()
    }

    // 页面渲染完成后会上报卡片高度，避免长文案被裁掉或出现滚动条
    const onResize = (event, height) => {
      if (event.sender !== win.webContents) return
      applyHeight(height)
    }

    ipcMain.on('confirm:resolve', onResolve)
    ipcMain.on('confirm:resize', onResize)
    win.on('closed', () => finish(false))
    // 页面加载失败或渲染进程崩溃时按「取消」处理，避免调用方一直等待
    win.webContents.on('did-fail-load', () => finish(false))
    win.webContents.on('render-process-gone', () => finish(false))

    win.webContents.on('did-finish-load', () => {
      // Chromium 会按 origin 记住缩放级别（历史遗留的 2 倍会撑大卡片），这里强制归位
      win.webContents.setZoomFactor(1)
      win.webContents.send('confirm:init', {
        title: String(options.title || '确认操作'),
        message: String(options.message || ''),
        detail: String(options.detail || ''),
        confirmLabel: String(options.confirmLabel || '继续'),
        tone: options.tone === 'accent' ? 'accent' : 'danger',
        theme: options.theme === 'dark' ? 'dark' : 'light',
        accent: String(options.accent || ''),
        fontScale: Number(options.fontScale) || 1.18,
      })
      // 兜底：页面未上报高度时也要把窗口显示出来
      setTimeout(async () => {
        if (shown) return
        try {
          const height = await win.webContents.executeJavaScript(
            'Math.ceil(document.querySelector(".confirm").getBoundingClientRect().height)',
          )
          applyHeight(height)
        } catch {
          applyHeight(MIN_HEIGHT)
        }
      }, 400)
    })

    win.loadFile(path.join(__dirname, 'confirm.html'))
  })
}

module.exports = { request }
