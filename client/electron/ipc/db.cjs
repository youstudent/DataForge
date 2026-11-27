/**
 * 数据库域 IPC：MySQL / Redis / SQLite 共用的连接、查询、表结构、导入导出通道。
 * 高风险操作（删表、清库、删对象）在这里调用主进程确认后再交给驱动执行。
 */
const path = require('node:path')
const credentials = require('../credentials.cjs')
const db = require('../db.cjs')
const redis = require('../redis.cjs')
const sqlite = require('../sqlite.cjs')
const csv = require('../csv.cjs')
const importSource = require('../import-source.cjs')
const pathGrants = require('../path-grants.cjs')
const exporter = require('../export.cjs')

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
async function passwordFor(id, slot, target, explicit) {
  const direct = String(explicit || '')
  if (direct) return { ok: true, password: direct }
  if (!id || !target) return { ok: true, password: '' }
  const result = await credentials.resolve(id, slot, target)
  if (result.ok) return result
  // 从来没保存过密码：交给服务器判断（Redis 等允许无密码连接）
  if (result.code === 'missing') return { ok: true, password: '' }
  return result
}

/** 一次解析出数据库密码与 SSH 密码 */
async function connectionSecrets(id, profile, password, sshPassword) {
  const pass = await passwordFor(id, 'primary', dbTargetOf(profile), password)
  if (!pass.ok) return pass
  const target = sshTargetOf(profile)
  const sshPass = target ? await passwordFor(id, 'secondary', target, sshPassword) : { ok: true, password: '' }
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

module.exports = function registerDbIpc(ctx) {
  const {
    handle, createTask, cancelTask, confirmHighRisk, BrowserWindow, dialog, getSettings, getMainWindow,
  } = ctx

  handle('db:test', async (_event, profile, password, sshPassword) => {
    if (profile && profile.source === 'sqlite') {
      const checked = sqliteFileAllowed(profile)
      return checked.ok ? sqlite.test(profile) : { ok: false, error: checked.error }
    }
    const secrets = await connectionSecrets(profile && profile.id, profile, password, sshPassword)
    if (!secrets.ok) return { ok: false, error: secrets.error }
    return profile && profile.source === 'redis'
      ? redis.test(profile, secrets.password, secrets.sshPassword, getSettings().timeout)
      : db.test(profile, secrets.password, secrets.sshPassword, getSettings().timeout)
  })
  handle('db:connect', async (_event, id, profile, password, sshPassword) => {
    if (profile && profile.source === 'sqlite') {
      const checked = sqliteFileAllowed(profile)
      return checked.ok ? sqlite.connect(id, profile) : { ok: false, error: checked.error }
    }
    const secrets = await connectionSecrets(id, profile, password, sshPassword)
    if (!secrets.ok) return { ok: false, error: secrets.error }
    return profile && profile.source === 'redis'
      ? redis.connect(id, profile, secrets.password, secrets.sshPassword, getSettings().timeout)
      : db.connect(id, profile, secrets.password, secrets.sshPassword, getSettings().timeout)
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
  // 新建例程 / 触发器 / 事件只支持 MySQL 驱动；SQLite 的触发器语法不同，走 SQL 编辑器
  handle('db:object-create', (_event, id, payload) => (
    sqlite.has(id)
      ? { ok: false, error: 'SQLite 暂不支持在对象树中新建对象，请使用 SQL 编辑器' }
      : db.objectCreate(id, payload)
  ))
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
    const result = await dialog.showOpenDialog(getMainWindow(), {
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
}
