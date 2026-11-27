/**
 * E2E 冒烟：只在 DATAFORGE_SMOKE=1 时由 main.cjs 调用，走一遍真实渲染进程的主要页面。
 * 与 verify-electron（主进程能力自检）互补：这里断言的是「用户能看到并点得动」。
 * 任一检查失败以非 0 退出码结束，便于本地或流水线直接判定。
 */
const { app } = require('electron')
const fs = require('node:fs')

const TOTAL_TIMEOUT = 60000
const results = []

function check(name, pass, detail) {
  results.push({ name, pass: Boolean(pass) })
  const suffix = detail === undefined ? '' : ' ' + JSON.stringify(detail)
  console.log(`${pass ? '[PASS]' : '[FAIL]'} ${name}${suffix}`)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 等待页面加载完成；已经加载过时直接继续 */
function waitLoaded(contents) {
  if (!contents.isLoading()) return Promise.resolve()
  return new Promise(resolve => {
    contents.once('did-finish-load', resolve)
    contents.once('did-fail-load', (_event, code, description) => {
      console.error('[FAIL] 页面加载失败', code, description)
      app.exit(1)
    })
  })
}

async function run(win) {
  // 冒烟只看结果，不弹窗干扰；
  const bail = setTimeout(() => {
    console.error('[FAIL] 冒烟超时')
    app.exit(1)
  }, TOTAL_TIMEOUT)
  bail.unref?.()

  if (!win) {
    console.error('[FAIL] 主窗口未创建')
    app.exit(1)
    return
  }

  const contents = win.webContents
  contents.on('render-process-gone', (_event, details) => {
    console.error('[FAIL] 渲染进程退出', details && details.reason)
    app.exit(1)
  })

  // 不能 hide：隐藏窗口会暂停 CSS 过渡，命令面板的淡出不会结束。
  // 置为全透明即可不影响用户，同时保留正常的渲染与事件循环。
  try {
    win.setOpacity(0)
    win.setSkipTaskbar(true)
  } catch {
    /* 个别平台不支持透明度，冒烟继续 */
  }
  await waitLoaded(contents)
  // 等 Vue 挂载并跑完首屏的异步初始化
  await delay(800)

  const js = code => contents.executeJavaScript(code, true)

  check('窗口标题正确', await js('document.title') === 'DataForge')
  check('标题栏已渲染', await js(`Boolean(document.querySelector('.titlebar'))`))
  check('主导航入口齐全', await js(`document.querySelectorAll('.rail-btn').length >= 5`))
  check('空态引导可见', await js(`document.body.innerText.includes('没有打开的标签')`))

  // 命令面板：Ctrl+K 打开、Esc 关闭
  await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`)
  await delay(250)
  check('命令面板可打开', await js(`Boolean(document.querySelector('.palette'))`))
  const escaped = await js(`(() => {
    const target = document.activeElement || document.querySelector('.palette input')
    if (!target) return false
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    return true
  })()`)
  await delay(400)
  check('命令面板可关闭', await js(`!document.querySelector('.palette')`), { escaped })

  const clickRail = label => js(`(() => {
    const button = [...document.querySelectorAll('.rail-btn')].find(item => item.getAttribute('aria-label') === ${JSON.stringify(label)})
    if (!button) return false
    button.click()
    return true
  })()`)

  // 接口测试是异步 chunk：多等一会，确保样式与组件都加载完
  check('能进入接口测试页', await clickRail('接口测试'))
  await delay(1500)
  check('接口测试页已渲染', await js(`Boolean(document.querySelector('.api-page'))`))

  check('能进入设置页', await clickRail('设置'))
  await delay(1000)
  check('设置页已渲染', await js(`Boolean(document.querySelector('.settings-page'))`))
  check('设置页显示更新入口', await js(`Boolean(document.querySelector('.set-update-form input'))`))

  check('能返回数据库工作区', await clickRail('数据库对象'))
  await delay(500)
  check('工作区已渲染', await js(`Boolean(document.querySelector('.workbench-body'))`))

  const failed = results.filter(item => !item.pass)
  console.log(`[smoke] ${results.length - failed.length}/${results.length} 项通过`)
  clearTimeout(bail)
  // 临时 userData 只在本次冒烟使用，退出前尽力清掉（被 Chromium 占用时忽略）
  try {
    fs.rmSync(app.getPath('userData'), { recursive: true, force: true })
  } catch {
    /* 忽略清理失败 */
  }
  app.exit(failed.length ? 1 : 0)
}

module.exports = { run }
