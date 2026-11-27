/**
 * 文件域 IPC：SQL 文件、文本导入导出、上传文件令牌与原生文件选择器。
 * 所有真实路径只由主进程的对话框产生，渲染层拿到的是授权令牌或已校验的内容。
 */
const fs = require('node:fs')
const path = require('node:path')
const uploadGrants = require('../upload-grants.cjs')
const pathGrants = require('../path-grants.cjs')
const exporter = require('../export.cjs')

/** 本次运行中由文件对话框授权过的 SQL 路径，渲染层不能直接指定任意路径写入 */
const sqlFileGrants = new Set()
const MAX_SQL_FILE_BYTES = 8 * 1024 * 1024
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024

module.exports = function registerFileIpc(ctx) {
  const { handle, app, dialog, BrowserWindow } = ctx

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
}
