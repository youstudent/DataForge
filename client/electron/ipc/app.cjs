/**
 * 应用域 IPC：版本信息、连接配置、接口测试存储、Cookie 与会话列表。
 * 这些通道只读写用户数据目录里的文件，不触达数据库驱动。
 */
const config = require('../config.cjs')
const apiStore = require('../api-store.cjs')
const apiGlobals = require('../api-globals.cjs')
const apiCookies = require('../api-cookies.cjs')
const credentials = require('../credentials.cjs')
const sessions = require('../sessions.cjs')

module.exports = function registerAppIpc(ctx) {
  const { handle, app } = ctx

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

  handle('sessions:list', () => sessions.list())
  handle('sessions:save', (_event, payload) => sessions.save(payload))
  handle('sessions:remove', (_event, id) => sessions.remove(id))
}
