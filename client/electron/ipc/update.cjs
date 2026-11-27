/**
 * 更新域 IPC：检查自建 latest.json、下载安装包、打开安装包或所在目录。
 * 下载进度通过 update:progress 推回渲染层。
 */
const update = require('../update.cjs')

module.exports = function registerUpdateIpc(ctx) {
  const { handle, emitTo } = ctx

  handle('update:check', (_event, url) => update.check(url))
  handle('update:download', (event, payload) => update.download(payload, progress => (
    emitTo(event.sender, 'update:progress', progress)
  )))
  handle('update:launch', (_event, filePath) => update.launch(filePath))
  handle('update:show-file', (_event, filePath) => update.showInFolder(filePath))
}
