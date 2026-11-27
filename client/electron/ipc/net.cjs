/**
 * 出站网络域 IPC：HTTP 调试、抓包（含根证书）与压测。
 * 会在本机产生副作用（系统代理、根证书、真实流量）的操作都先经主进程确认。
 */
const fs = require('node:fs')
const httpProxy = require('../http.cjs')
const capture = require('../capture.cjs')
const mitm = require('../mitm.cjs')
const loadtest = require('../loadtest.cjs')
const systemProxy = require('../system-proxy.cjs')

module.exports = function registerNetIpc(ctx) {
  const { handle, confirmHighRisk, BrowserWindow, dialog } = ctx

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
    const info = await mitm.info()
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
      fs.copyFileSync(await mitm.certificatePath(), picked.filePath)
      return { ok: true, path: picked.filePath }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  handle('capture:cert-uninstall', async event => {
    const info = await mitm.info()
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
    const info = await mitm.info()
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
}
