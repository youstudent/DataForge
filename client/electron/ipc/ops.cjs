/**
 * 运维域 IPC：SSH 会话、SFTP 传输、主机指纹与操作审计。
 * SFTP 删除和清空审计属于高风险操作，先经主进程确认再执行。
 */
const ops = require('../ops.cjs')
const audit = require('../audit.cjs')

module.exports = function registerOpsIpc(ctx) {
  const { handle, confirmHighRisk, BrowserWindow, getSettings, emitTo } = ctx

  handle('ops:test', (_event, payload) => ops.testConnection(payload, getSettings().timeout))
  handle('ops:connect', (event, payload) => ops.connect(payload, event.sender, getSettings().timeout))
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
  handle('ops:host-key-inspect', (_event, payload) => ops.inspectHostKey(payload, getSettings().timeout))
  handle('ops:host-key-trust', (event, payload) => ops.trustHostKey(
    BrowserWindow.fromWebContents(event.sender),
    payload,
    getSettings().timeout,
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
}
