/**
 * Electron 运行时自检：验证需要真实网络栈 / 系统凭据的能力。
 *
 *   npm run verify:electron
 *
 * 覆盖：
 * 1. 接口调试的出站目标拦截（元数据地址、file://、重定向跳转）与大响应截断
 * 2. 抓包根证书的有效期策略、私钥加密存储与旧明文私钥迁移
 * 3. 凭据与目标主机绑定、路径白名单、落盘加密（safeStorage 真机行为）
 * 4. AI 会话加密与明文迁移、AI 隐私设置归一化
 *
 * 只在有桌面会话的机器上跑（CI 里没有 xvfb 时不要接进流水线）。
 */
const { app, safeStorage } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-verify-'))
app.setPath('userData', path.join(workDir, 'user-data'))

const results = []
function check(name, pass, detail) {
  results.push({ name, pass: Boolean(pass) })
  const suffix = detail === undefined ? '' : ' ' + JSON.stringify(detail)
  console.log(`${pass ? '[PASS]' : '[FAIL]'} ${name}${suffix}`)
}

async function verifyHttp() {
  const proxy = require('../electron/http.cjs')
  const big = Buffer.alloc(3 * 1024 * 1024, 0x61)
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
      return
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(big)
      return
    }
    if (req.url === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Set-Cookie': ['dfsess=xyz; Path=/; HttpOnly'],
      })
      res.end('ok')
      return
    }
    if (req.url === '/cookie-echo') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ cookie: req.headers.cookie || '' }))
      return
    }
    if (req.url === '/multipart') {
      // 回显原始请求体，便于断言 multipart 拼装结果
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(Buffer.concat(chunks).toString('utf8'))
      })
      return
    }
    if (req.url === '/slow') {
      // 慢响应：用于验证自定义超时与主动取消
      setTimeout(() => {
        try {
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('late')
        } catch {
          /* 客户端已取消 */
        }
      }, 1200)
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    const blocked = await proxy.request({ url: 'http://169.254.169.254/latest/meta-data/' })
    check('拦截元数据地址', blocked.ok === false && /禁止访问/.test(blocked.error), blocked.error)

    const fileBlocked = await proxy.request({ url: 'file:///etc/passwd' })
    check('拒绝 file:// 协议', fileBlocked.ok === false, fileBlocked.error)

    const normal = await proxy.request({ url: `http://127.0.0.1:${port}/ok` })
    check('本地接口正常返回', normal.ok === true && normal.status === 200, { status: normal.status })

    const withHeader = await proxy.request({
      url: `http://127.0.0.1:${port}/ok`,
      headers: { 'X-DataForge-Test': 'yes' },
    })
    check('回传本次请求头供界面展示',
      Array.isArray(withHeader.requestHeaders)
        && withHeader.requestHeaders.some(item => item.name === 'X-DataForge-Test' && item.value === 'yes'),
      withHeader.requestHeaders)

    const redirect = await proxy.request({ url: `http://127.0.0.1:${port}/redirect` })
    check('拦截跳转到元数据地址', redirect.ok === false && /重定向目标被拒绝/.test(redirect.error), redirect.error)

    const huge = await proxy.request({ url: `http://127.0.0.1:${port}/big` })
    check('大响应按上限截断', huge.ok === true && huge.truncated === true && huge.body.length <= 2 * 1024 * 1024, {
      size: huge.size,
      bodyLen: huge.body.length,
    })

    const uploadFile = path.join(workDir, 'upload.txt')
    fs.writeFileSync(uploadFile, 'hello-upload', 'utf8')
    const uploadToken = require('../electron/upload-grants.cjs').grant(uploadFile).token
    const multipart = await proxy.request({
      url: `http://127.0.0.1:${port}/multipart`,
      method: 'POST',
      formFields: [{ key: 'name', value: 'test' }],
      files: [{ field: 'file', token: uploadToken, fileName: 'upload.txt' }],
    })
    check('multipart 请求体拼装正确',
      multipart.ok === true
        && /name="name"/.test(multipart.body)
        && /"file"; filename="upload.txt"/.test(multipart.body)
        && /hello-upload/.test(multipart.body),
      { status: multipart.status, body: String(multipart.body).slice(0, 120) })

    const cookieJar = require('../electron/api-cookies.cjs')
    cookieJar.clear()
    await proxy.request({ url: `http://127.0.0.1:${port}/login` })
    check('响应 Set-Cookie 写入 Cookie 罐',
      cookieJar.list().some(item => item.name === 'dfsess' && item.value === 'xyz' && item.httpOnly),
      cookieJar.list().map(item => `${item.name}=${item.value}`))

    const autoCookie = await proxy.request({ url: `http://127.0.0.1:${port}/cookie-echo` })
    check('后续请求自动携带 Cookie', /dfsess=xyz/.test(autoCookie.body), autoCookie.body)
    check('回传自动携带的 Cookie 供界面展示', autoCookie.cookieHeader === 'dfsess=xyz', autoCookie.cookieHeader)

    const manualCookie = await proxy.request({
      url: `http://127.0.0.1:${port}/cookie-echo`,
      headers: { Cookie: 'manual=1' },
    })
    check('手写 Cookie 优先', /manual=1/.test(manualCookie.body) && !/dfsess/.test(manualCookie.body), manualCookie.body)
    check('手写 Cookie 时不回传自动 Cookie', !manualCookie.cookieHeader, manualCookie.cookieHeader)

    const noCookie = await proxy.request({ url: `http://127.0.0.1:${port}/cookie-echo`, useCookies: false })
    check('关闭后不携带 Cookie', noCookie.body.includes('"cookie":""'), noCookie.body)

    cookieJar.clear()
    const clearedCookie = await proxy.request({ url: `http://127.0.0.1:${port}/cookie-echo` })
    check('清空后不再携带 Cookie', clearedCookie.body.includes('"cookie":""'), clearedCookie.body)

    const timedOut = await proxy.request({ url: `http://127.0.0.1:${port}/slow`, timeout: 1000 })
    check('自定义超时生效', timedOut.ok === false && /请求超时（1 秒）/.test(timedOut.error), timedOut.error)

    const pendingRequest = proxy.request({ url: `http://127.0.0.1:${port}/slow`, id: 'cancel-check' })
    setTimeout(() => proxy.cancel('cancel-check'), 150)
    const cancelled = await pendingRequest
    check('可取消进行中的请求', cancelled.ok === false && cancelled.error === '请求已取消', cancelled.error)
    check('取消已结束的请求返回提示', proxy.cancel('missing-request').ok === false)
  } finally {
    server.close()
  }
}

async function verifyCertificate() {
  const mitm = require('../electron/mitm.cjs')
  const info = await mitm.info()
  const days = Math.round((new Date(info.notAfter).getTime() - Date.now()) / 86400000)

  check('根证书有效期不超过 2 年', days > 700 && days <= 740, { days, caYears: info.caYears })
  check('私钥标记为已加密', info.keyProtected === true)
  check('标识旧版超长有效期证书', info.legacyPolicy === false)

  const keyFile = path.join(app.getPath('userData'), 'mitm-certs', 'rootCA.key')
  const stored = fs.readFileSync(keyFile, 'utf8')
  const parsed = JSON.parse(stored)
  check('磁盘私钥为加密信封', parsed.encrypted === true && !/BEGIN RSA/.test(stored))

  // 模拟旧版本留下的明文私钥：重新加载模块后应自动迁移
  const plainPem = (await safeStorage.decryptStringAsync(Buffer.from(parsed.key, 'base64'))).result
  fs.writeFileSync(keyFile, plainPem, 'utf8')
  const modulePath = require.resolve('../electron/mitm.cjs')
  delete require.cache[modulePath]
  const reloaded = require('../electron/mitm.cjs')
  const migrated = await reloaded.info()
  check('明文私钥迁移为加密存储', JSON.parse(fs.readFileSync(keyFile, 'utf8')).encrypted === true)
  check('迁移后指纹不变', migrated.fingerprint === info.fingerprint)

  const regenerated = await reloaded.regenerate()
  check('重新生成后指纹变化', regenerated.fingerprint !== info.fingerprint)
  const newDays = Math.round((new Date(regenerated.notAfter).getTime() - Date.now()) / 86400000)
  check('重新生成后仍为 2 年', newDays > 700 && newDays <= 740, { newDays })

  const capture = require('../electron/capture.cjs')
  check('上游证书校验默认开启', capture.info().verifyUpstream === true)
}

async function verifyApiStore() {
  const apiStore = require('../electron/api-store.cjs')
  const sample = {
    version: 2,
    folders: [{ id: 'f1', name: '目录', parentId: null, open: true, createdAt: 1 }],
    items: [{
      id: 'i1', name: '接口', method: 'GET', url: 'https://example.com/api',
      params: [], headers: [], bodyMode: 'none', bodyText: '', formFields: [], rawType: '',
      authMode: 'none', authToken: '', authUser: '', authPassword: '',
      folderId: 'f1', createdAt: 1, updatedAt: 1,
    }],
  }

  const saved = await apiStore.saveStore(sample)
  check('接口数据写入用户目录', saved.ok === true, saved.path)

  const loaded = await apiStore.loadStore()
  check('接口数据回读一致',
    Boolean(loaded)
    && loaded.items.length === 1
    && loaded.folders.length === 1
    && loaded.items[0].folderId === 'f1')

  const empty = await apiStore.saveStore({ version: 2, folders: [], items: [] })
  check('允许保存空列表', empty.ok === true)

  const bad = await apiStore.saveStore({ foo: 'bar' })
  check('拒绝非法数据写入', bad.ok === false, bad.error)
}

async function verifyApiGlobals() {
  const apiGlobals = require('../electron/api-globals.cjs')

  const saved = await apiGlobals.saveStore({
    version: 1,
    headers: [{ enabled: true, key: 'X-Global', value: 'yes', desc: '公共头' }],
    variables: [{ enabled: true, key: 'baseUrl', value: 'https://example.com', desc: '' }],
  })
  check('公共配置写入用户目录', saved.ok === true, saved.path)

  const loaded = await apiGlobals.loadStore()
  check('公共配置回读一致',
    Boolean(loaded)
    && loaded.headers.length === 1
    && loaded.variables.length === 1
    && loaded.variables[0].key === 'baseUrl')

  const blank = await apiGlobals.saveStore({
    version: 1,
    headers: [{ enabled: true, key: '', value: '', desc: '' }],
    variables: [],
  })
  check('公共配置丢弃空行', blank.ok === true && (await apiGlobals.loadStore()).headers.length === 0)

  const bad = await apiGlobals.saveStore({ headers: 'x' })
  check('拒绝非法公共配置', bad.ok === false, bad.error)

  // 多环境：落盘加密、回读还原、非法 id 丢弃、激活 id 回退
  const envSaved = await apiGlobals.saveStore({
    version: 2,
    headers: [],
    variables: [{ enabled: true, key: 'baseUrl', value: 'https://dev.example.com', desc: '' }],
    environments: [
      { id: 'env-prod', name: 'prod', variables: [{ enabled: true, key: 'token', value: 'prod-secret-token', desc: '' }] },
      { id: 'env bad id!', name: '坏 id', variables: [{ enabled: true, key: 'x', value: '1', desc: '' }] },
      { id: 'env-prod', name: '重复 id', variables: [] },
    ],
    activeEnvironmentId: 'env-prod',
  })
  check('环境配置写入', envSaved.ok === true, envSaved.error)
  const envLoaded = await apiGlobals.loadStore()
  const prod = envLoaded && envLoaded.environments.find(env => env.id === 'env-prod')
  check('环境变量不以明文落盘', !fs.readFileSync(apiGlobals.filePath(), 'utf8').includes('prod-secret-token'))
  check('环境变量可原样还原', Boolean(prod) && prod.variables[0].value === 'prod-secret-token')
  check('非法与重复环境被丢弃', Boolean(envLoaded) && envLoaded.environments.length === 1)
  check('默认变量与环境变量互不串扰',
    Boolean(envLoaded)
    && envLoaded.variables[0].value === 'https://dev.example.com'
    && prod.variables[0].key === 'token')

  const badActive = await apiGlobals.saveStore({
    version: 2,
    headers: [],
    variables: [],
    environments: [{ id: 'env-a', name: 'a', variables: [] }],
    activeEnvironmentId: 'env-zzz',
  })
  check('激活环境失效时按未使用处理', badActive.ok === true && (await apiGlobals.loadStore()).activeEnvironmentId === '')
}

/** 本轮安全加固的真机回归：这些逻辑依赖 safeStorage / userData，只能在 Electron 里验 */
async function verifySecurity() {
  const secretBox = require('../electron/secret-box.cjs')
  const credentials = require('../electron/credentials.cjs')
  const pathGrants = require('../electron/path-grants.cjs')
  const apiStore = require('../electron/api-store.cjs')
  const apiGlobals = require('../electron/api-globals.cjs')
  const sessions = require('../electron/sessions.cjs')
  const ai = require('../electron/ai.cjs')
  const { DatabaseSync } = require('node:sqlite')

  const encrypted = await safeStorage.isAsyncEncryptionAvailable()
  check('系统凭据加密可用', encrypted === true)

  // 1. 凭据 ↔ 目标主机绑定
  const savedBinding = await credentials.save('conn-binding', 'db-pass', 'ssh-pass', undefined, {
    db: { host: 'db.internal', port: 3306, user: 'root' },
    ssh: { host: 'bastion.internal', port: 22, user: 'deploy' },
  })
  check('按目标保存凭据成功', savedBinding.ok === true, savedBinding.error)

  const sameTarget = await credentials.resolve('conn-binding', 'primary', { host: 'DB.internal', port: 3306, user: 'root' })
  check('目标一致时取回密码', sameTarget.ok === true && sameTarget.password === 'db-pass')

  const stolen = await credentials.resolve('conn-binding', 'primary', { host: 'evil.example.com', port: 3306, user: 'root' })
  check('换主机后拒绝复用密码', stolen.ok === false && stolen.code === 'mismatch', stolen.code)

  const otherPort = await credentials.resolve('conn-binding', 'primary', { host: 'db.internal', port: 13306, user: 'root' })
  check('换端口后拒绝复用密码', otherPort.ok === false && otherPort.code === 'mismatch')

  const tunnelPass = await credentials.resolve('conn-binding', 'secondary', { host: 'bastion.internal', port: 22, user: 'deploy' })
  check('隧道密码按 ssh 目标取回', tunnelPass.ok === true && tunnelPass.password === 'ssh-pass')
  const sshStolen = await credentials.resolve('conn-binding', 'secondary', { host: 'other.internal', port: 22, user: 'deploy' })
  check('SSH 密码同样受目标绑定', sshStolen.ok === false && sshStolen.code === 'mismatch')

  const noTarget = await credentials.save('conn-no-target', 'db-pass')
  check('缺少目标时拒绝保存密码', noTarget.ok === false, noTarget.error)

  // 运维模块的 SSH 登录密码存的是 password 槽 + 只有 ssh 目标（回归：曾因强制要求 db 目标而保存失败）
  const savedOps = await credentials.save('conn-ops', 'ops-login-pass', '', undefined, {
    ssh: { host: 'ops.internal', port: 4560, user: 'root' },
  })
  check('运维密码（仅 ssh 目标）保存成功', savedOps.ok === true, savedOps.error)
  const opsPass = await credentials.resolve('conn-ops', 'primary', { host: 'ops.internal', port: 4560, user: 'root' })
  check('运维密码可按目标取回', opsPass.ok === true && opsPass.password === 'ops-login-pass')
  const opsStolen = await credentials.resolve('conn-ops', 'primary', { host: 'evil.example.com', port: 22, user: 'root' })
  check('运维密码同样拒绝换主机复用', opsStolen.ok === false && opsStolen.code === 'mismatch')

  // 2. 路径白名单：只认对话框登记过的路径
  const fakeDb = path.join(workDir, 'picked.db')
  fs.writeFileSync(fakeDb, '')
  check('未授权路径被拒绝', pathGrants.allowed(fakeDb, 'sqlite') === false)
  pathGrants.grant(fakeDb, 'sqlite')
  check('对话框授权后允许使用', pathGrants.allowed(fakeDb, 'sqlite') === true)
  check('路径类别之间互不影响', pathGrants.allowed(fakeDb, 'sshKey') === false)
  check('白名单落盘', fs.existsSync(path.join(app.getPath('userData'), 'path-grants.json')))

  // 3. 接口调试凭据：落盘是密文，回读是明文
  await apiStore.saveStore({
    version: 2,
    folders: [],
    items: [{
      id: 'api-secret',
      name: '含凭据的接口',
      folderId: null,
      method: 'GET',
      url: 'https://api.example.com/v1/me',
      authMode: 'bearer',
      authToken: 'tok-123456',
      authPassword: 'pw-123456',
      headers: [
        { enabled: true, key: 'Authorization', value: 'Bearer tok-123456', desc: '' },
        { enabled: true, key: 'Accept', value: 'application/json', desc: '' },
      ],
    }],
  })
  const rawStore = fs.readFileSync(apiStore.filePath(), 'utf8')
  check('接口凭据不以明文落盘', !rawStore.includes('tok-123456') && !rawStore.includes('pw-123456'))
  check('认证字段落盘为密文', rawStore.includes('enc:v1:'))
  const reopened = await apiStore.loadStore()
  const reopenedItem = reopened && reopened.items[0]
  check('接口凭据可原样还原',
    Boolean(reopenedItem) && reopenedItem.authToken === 'tok-123456' && reopenedItem.authPassword === 'pw-123456')
  check('认证类请求头还原', Boolean(reopenedItem) && reopenedItem.headers[0].value === 'Bearer tok-123456')
  check('普通请求头保持明文', Boolean(reopenedItem) && reopenedItem.headers[1].value === 'application/json')

  // 升级前写入的明文凭据：读取时应当被就地改写成密文
  const legacyStoreFile = apiStore.filePath()
  fs.writeFileSync(legacyStoreFile, JSON.stringify({
    version: 2,
    folders: [],
    items: [{
      id: 'api-legacy',
      name: '旧接口',
      method: 'GET',
      url: 'https://api.example.com/legacy',
      authMode: 'bearer',
      authToken: 'legacy-token-9',
      headers: [{ enabled: true, key: 'Authorization', value: 'Bearer legacy-token-9', desc: '' }],
    }],
  }, null, 2), 'utf8')
  const migratedStore = await apiStore.loadStore()
  const migratedRaw = fs.readFileSync(legacyStoreFile, 'utf8')
  check('历史明文接口凭据被就地加密', !migratedRaw.includes('legacy-token-9'))
  check('历史明文接口凭据仍可读取',
    Boolean(migratedStore) && migratedStore.items[0].authToken === 'legacy-token-9')

  const legacyGlobalsFile = apiGlobals.filePath()
  fs.writeFileSync(legacyGlobalsFile, JSON.stringify({
    version: 1,
    headers: [{ enabled: true, key: 'Authorization', value: 'Bearer legacy-global-7', desc: '' }],
    variables: [{ enabled: true, key: 'access_token', value: 'legacy-global-7', desc: '' }],
  }, null, 2), 'utf8')
  const migratedGlobals = await apiGlobals.loadStore()
  const migratedGlobalsRaw = fs.readFileSync(legacyGlobalsFile, 'utf8')
  check('历史明文公共配置被就地加密', !migratedGlobalsRaw.includes('legacy-global-7'))
  check('历史明文公共配置仍可读取',
    Boolean(migratedGlobals) && migratedGlobals.variables[0].value === 'legacy-global-7')

  // 4. AI 会话：落盘加密 + 历史明文行就地加密
  await sessions.save({
    id: 'session-1',
    title: '会话一',
    turns: [{ role: 'user', content: 'select * from users' }],
  })
  const sessionFile = sessions.dbPath()
  sessions.close()
  const reader = new DatabaseSync(sessionFile)
  const storedRow = reader.prepare('SELECT payload FROM sessions WHERE id = ?').get('session-1')
  reader.close()
  check('AI 会话内容不以明文落库', encrypted ? !storedRow.payload.includes('users') : true)
  const reopenedSession = await sessions.list()
  check('AI 会话可正常回读',
    reopenedSession.ok === true && reopenedSession.sessions[0].turns[0].content === 'select * from users')
  sessions.close()

  // 直接塞一条明文行，模拟升级前的数据；再次打开时应就地加密
  const legacyWriter = new DatabaseSync(sessionFile)
  legacyWriter.prepare(
    'INSERT OR REPLACE INTO sessions (id, title, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?)',
  ).run('session-legacy', '旧会话', Date.now(), Date.now(), JSON.stringify({
    id: 'session-legacy',
    title: '旧会话',
    turns: [{ role: 'user', content: 'legacy-plain-sql' }],
  }))
  legacyWriter.close()
  const migrated = await sessions.list()
  check('历史明文会话仍可读取', migrated.ok === true && migrated.sessions.some(item => item.id === 'session-legacy'))
  sessions.close()
  const verifier = new DatabaseSync(sessionFile)
  const legacyRow = verifier.prepare('SELECT payload FROM sessions WHERE id = ?').get('session-legacy')
  verifier.close()
  check('历史明文会话被就地加密', encrypted ? !legacyRow.payload.includes('legacy-plain-sql') : true)

  // 5. AI 隐私设置：默认开启脱敏，保存后归一化
  check('AI 默认开启敏感字段脱敏', (await ai.getConfig()).privacy.maskSensitive === true)
  const savedPrivacy = await ai.saveConfig({
    baseUrl: 'https://api.example.com/v1',
    model: 'test-model',
    privacy: { maskSensitive: false, blockedTables: [' Users ', 'users', 'demo.orders'] },
  })
  check('AI 隐私设置保存成功', savedPrivacy.ok === true, savedPrivacy.error)
  const privacy = (await ai.getConfig()).privacy
  check('隐私设置归一化后回读',
    privacy.maskSensitive === false
    && privacy.blockedTables.length === 2
    && privacy.blockedTables.includes('users')
    && privacy.blockedTables.includes('demo.orders'),
    privacy)
}

/** 导出链路：csv / json / xlsx 都要能真正落盘（依赖 dialog 与 exceljs） */
async function verifyExport() {
  const { dialog } = require('electron')
  const exporter = require('../electron/export.cjs')
  const originalDialog = dialog.showSaveDialog
  const outDir = path.join(workDir, 'exports')
  fs.mkdirSync(outDir, { recursive: true })
  // 用桩替掉保存对话框：扩展名来自 export.cjs 生成的默认文件名
  dialog.showSaveDialog = async (_win, options) => {
    const ext = path.extname((options && options.defaultPath) || '') || '.csv'
    return { canceled: false, filePath: path.join(outDir, `check${ext}`) }
  }

  try {
    for (const format of ['csv', 'json', 'xlsx']) {
      const started = await exporter.start(null, {
        columns: ['id', 'note'],
        fileName: 'check',
        title: `导出 ${format}`,
        format,
      })
      check(`导出 ${format}：建立会话`, started.ok === true && Boolean(started.token), started.error)
      if (!started.ok) continue

      const wrote = await exporter.chunk(started.token, [[1, '=1+1'], [2, null]])
      check(`导出 ${format}：写入分片`, wrote.ok === true, wrote.error)

      const done = await exporter.end(started.token)
      const saved = done.ok === true && Boolean(done.path) && fs.existsSync(done.path)
      check(`导出 ${format}：落盘完成`, saved && done.count === 2, done.error)
      if (!saved) continue

      if (format === 'csv') {
        const text = fs.readFileSync(done.path, 'utf8')
        check('导出 CSV：公式前缀被中和', text.includes("'=1+1"))
      }
      if (format === 'json') {
        const parsed = JSON.parse(fs.readFileSync(done.path, 'utf8'))
        check('导出 JSON：可解析且空值保留', parsed.length === 2 && parsed[1].note === null)
      }
      if (format === 'xlsx') {
        check('导出 Excel：文件非空', fs.statSync(done.path).size > 512)
      }
    }

    const started = await exporter.start(null, { columns: ['id'], fileName: 'cancel-check', format: 'csv' })
    if (started.ok && started.token) {
      await exporter.chunk(started.token, [[1]])
      await exporter.cancel(started.token)
      check('导出取消后不残留文件', !fs.existsSync(started.path))
    }
  } finally {
    dialog.showSaveDialog = originalDialog
  }
}

app.whenReady().then(async () => {
  try {
    await verifyCertificate()
    await verifyHttp()
    await verifyApiStore()
    await verifyApiGlobals()
    await verifySecurity()
    await verifyExport()
  } catch (error) {
    check('自检过程未抛异常', false, error && error.message)
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* 目录被占用时忽略 */
    }
    const pass = results.every(item => item.pass)
    console.log(pass ? `ALL_PASS (${results.length})` : 'FAILED')
    app.exit(pass ? 0 : 3)
  }
})

setTimeout(() => {
  console.log('TIMEOUT')
  app.exit(9)
}, 40000)
