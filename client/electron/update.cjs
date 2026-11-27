/**
 * 自更新运行层：读取自建 latest.json、比较版本、下载安装包并校验 SHA-256。
 * 不引入 electron-updater：发布源是静态清单，检查与下载逻辑保持可审计。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { Readable } = require('node:stream')
const { app, net, shell } = require('electron')
const feedTools = require('./update-feed.cjs')

const FEED_TIMEOUT = 15000
const DOWNLOAD_TIMEOUT = 30 * 60 * 1000
const MAX_FEED_BYTES = 512 * 1024
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024
const PROGRESS_STEP = 256 * 1024

function updateDir() {
  return path.join(app.getPath('temp'), 'dataforge-update')
}

/** 下载新安装包前清掉上一次的产物，避免磁盘里堆积旧版本 */
function clearDir(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      try { fs.rmSync(path.join(dir, name), { force: true }) } catch { /* 占用中忽略 */ }
    }
  } catch {
    /* 目录不存在时无需清理 */
  }
}

function cleanup(file) {
  try { fs.rmSync(file, { force: true }) } catch { /* 删除失败不影响结果 */ }
}

function isDownloadedFile(filePath) {
  const resolved = path.resolve(String(filePath || ''))
  const dir = updateDir()
  return resolved.startsWith(dir + path.sep) && fs.existsSync(resolved)
}

async function check(rawUrl) {
  const checked = feedTools.checkFeedUrl(rawUrl)
  if (!checked.ok) return { ok: false, error: checked.error }

  let response
  try {
    response = await net.fetch(checked.url.href, {
      signal: AbortSignal.timeout(FEED_TIMEOUT),
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    })
  } catch (error) {
    return { ok: false, error: `无法连接更新源：${error.message}` }
  }
  if (!response.ok) return { ok: false, error: `更新源返回 HTTP ${response.status}` }

  let text = ''
  try {
    text = await response.text()
  } catch (error) {
    return { ok: false, error: `读取更新源失败：${error.message}` }
  }
  if (text.length > MAX_FEED_BYTES) return { ok: false, error: '更新源文件过大，请检查地址' }

  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    return { ok: false, error: '更新源不是合法的 JSON' }
  }
  return feedTools.parseFeed(data, { current: app.getVersion() })
}

/**
 * 流式下载并在写入过程中计算 SHA-256；
 * 清单提供了 sha256 时强校验，不一致直接删除文件。
 */
async function download(payload, onProgress) {
  const options = payload || {}
  const checked = feedTools.checkFeedUrl(options.url)
  if (!checked.ok) return { ok: false, error: checked.error }

  const dir = updateDir()
  fs.mkdirSync(dir, { recursive: true })
  clearDir(dir)
  const target = path.join(dir, feedTools.sanitizeFileName(options.fileName, 'update-installer'))

  let response
  try {
    response = await net.fetch(checked.url.href, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) })
  } catch (error) {
    return { ok: false, error: `下载更新失败：${error.message}` }
  }
  if (!response.ok || !response.body) return { ok: false, error: `下载更新失败：HTTP ${response.status}` }

  const total = Number(response.headers.get('content-length')) || 0
  const hash = crypto.createHash('sha256')
  let received = 0
  let reported = 0
  const source = Readable.fromWeb(response.body)
  const sink = fs.createWriteStream(target)

  try {
    await new Promise((resolve, reject) => {
      source.on('data', chunk => {
        received += chunk.length
        if (received > MAX_INSTALLER_BYTES) {
          source.destroy(new Error('安装包超过 1 GB，已停止下载'))
          return
        }
        hash.update(chunk)
        if (received - reported >= PROGRESS_STEP || (total && received >= total)) {
          reported = received
          onProgress?.({ received, total })
        }
      })
      source.on('error', reject)
      sink.on('error', reject)
      sink.on('finish', resolve)
      source.pipe(sink)
    })
  } catch (error) {
    cleanup(target)
    return { ok: false, error: `下载更新失败：${error.message}` }
  }

  const digest = hash.digest('hex')
  const expected = String(options.sha256 || '').trim().toLowerCase()
  if (/^[a-f0-9]{64}$/.test(expected) && digest !== expected) {
    cleanup(target)
    return { ok: false, error: '安装包校验失败（SHA-256 不一致），已删除文件' }
  }
  onProgress?.({ received, total: total || received })
  return { ok: true, path: target, bytes: received }
}

/** 只允许打开本次下载目录里的安装包，避免渲染层借 IPC 执行任意文件 */
async function launch(filePath) {
  if (!isDownloadedFile(filePath)) {
    return { ok: false, error: '只能安装由应用下载的更新包，请重新下载' }
  }
  const error = await shell.openPath(path.resolve(String(filePath)))
  return error ? { ok: false, error } : { ok: true }
}

function showInFolder(filePath) {
  if (!isDownloadedFile(filePath)) return { ok: false, error: '文件不存在，请重新下载' }
  shell.showItemInFolder(path.resolve(String(filePath)))
  return { ok: true }
}

module.exports = { check, download, launch, showInFolder, updateDir }
