const { Client, utils } = require('ssh2')
const { app, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const credentials = require('./credentials.cjs')
const hostKeys = require('./ssh-host-key.cjs')
const overviewParser = require('./overview.cjs')
const audit = require('./audit.cjs')
const pathGrants = require('./path-grants.cjs')
const { feed } = require('./command-buffer.cjs')

/** 活跃的 SSH 终端会话：id -> { client, stream, meta, lineBuffer, connectedAt } */
const sessions = new Map()

/** 从会话里取审计所需的连接信息 */
function sessionMeta(id) {
  const session = sessions.get(String(id || ''))
  return session && session.meta
    ? session.meta
    : { connectionId: String(id || ''), connectionName: '', host: '', port: 0, username: '' }
}

/** 按主机端口反查会话信息，用于指纹操作这类没有会话 id 的事件 */
function metaForHost(host, port) {
  for (const session of sessions.values()) {
    if (session.meta && session.meta.host === host && Number(session.meta.port) === Number(port)) {
      return session.meta
    }
  }
  return { connectionId: '', connectionName: '', host: String(host || ''), port: Number(port) || 0, username: '' }
}

/** 写审计事件；失败不影响主流程 */
function recordEvent(meta, event) {
  try {
    audit.record({ ...meta, ...event })
  } catch {
    /* 忽略审计写入异常 */
  }
}

function recordSessionEvent(id, event) {
  recordEvent(sessionMeta(id), event)
}

/** 会话结束时记一条断开事件（同一会话只记一次） */
function recordDisconnect(session) {
  if (!session || session.auditClosed) return
  session.auditClosed = true
  const seconds = session.connectedAt
    ? Math.max(0, Math.round((Date.now() - session.connectedAt) / 1000))
    : 0
  recordEvent(session.meta || { connectionId: '' }, {
    category: 'session',
    action: 'disconnect',
    result: 'ok',
    detail: `会话持续 ${seconds} 秒`,
    source: 'system',
  })
}

/** 进行中的文件传输：连接 id -> 传输槽位，用于支持中途取消 */
const transfers = new Map()

/**
 * 登记一次传输。同一连接同时只允许一个传输，
 * 取消时通过关闭 SFTP 通道让底层 fastGet / fastPut 立即失败。
 */
function createTransferSlot(id) {
  const key = String(id || '')
  if (!key || transfers.has(key)) return null
  let abort
  const aborted = new Promise(resolve => { abort = resolve })
  const slot = {
    sftp: null,
    canceled: false,
    aborted,
    cancel() {
      if (slot.canceled) return
      slot.canceled = true
      try {
        if (slot.sftp) slot.sftp.end()
      } catch {
        /* 通道可能已被关闭 */
      }
      abort()
    },
  }
  transfers.set(key, slot)
  return { key, slot }
}

/**
 * 等待底层传输结束；被取消时返回 fallback 结果，
 * 并有 3 秒兜底，避免通道关闭后底层回调不返回导致界面卡在「传输中」。
 */
function runTransfer(slot, job, fallback) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    const finishCanceled = () => settle(resolve, fallback())
    slot.aborted.then(() => {
      timer = setTimeout(finishCanceled, 3000)
    })
    job.then(
      value => settle(resolve, slot.canceled ? fallback() : value),
      error => {
        if (slot.canceled) finishCanceled()
        else settle(reject, error)
      },
    )
  })
}

/** 取消该连接上正在进行的文件传输 */
function cancelTransfer(id) {
  const slot = transfers.get(String(id || ''))
  if (!slot) return { ok: false, error: '该连接没有正在进行的传输' }
  slot.cancel()
  return { ok: true }
}

/** 本次认证的目标主机：已保存的密码只允许在这个目标上复用 */
function authTarget(payload) {
  return {
    host: String((payload && payload.host) || '').trim(),
    port: Number(payload && payload.port) || 22,
    user: String((payload && payload.user) || 'root').trim() || 'root',
  }
}

/**
 * 显式传入的密码优先；否则按目标主机取出已保存的密码。
 * 目标与保存时不一致时直接拒绝，避免已保存的密码被发到别的主机。
 * slot：'primary' = 登录密码，'secondary' = 私钥口令（两个槽位绑定同一个 ssh 目标）。
 */
async function storedSecret(payload, explicit, slot = 'primary') {
  const direct = String(explicit || '')
  if (direct) return { ok: true, password: direct }
  const id = String((payload && payload.id) || '')
  if (!id) return { ok: true, password: '' }
  const result = await credentials.resolve(id, slot, authTarget(payload))
  if (result.ok) return result
  if (result.code === 'missing') return { ok: true, password: '' }
  return result
}

/** 单次握手/连接的超时，默认 15 秒，夹在 3–30 秒之间 */
function resolveTimeoutMs(timeoutSeconds) {
  return Math.max(3000, Math.min(30000, Math.round((Number(timeoutSeconds) || 15) * 1000)))
}

/** 读取并粗校验私钥文件；内容只在主进程内使用，从不回传渲染层 */
function readPrivateKey(keyPath) {
  const file = String(keyPath || '').trim()
  if (!file) return { ok: false, error: '请先选择 SSH 私钥文件' }
  // 只读取经原生对话框选中的私钥，避免渲染层用任意路径探测本地文件
  if (!pathGrants.allowed(file, 'sshKey')) {
    return { ok: false, error: '该私钥未经文件选择器授权，请点击「选择私钥」重新选择' }
  }
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return { ok: false, error: '所选路径不是文件' }
    if (stat.size > 256 * 1024) return { ok: false, error: '私钥文件过大，无法读取' }
    const content = fs.readFileSync(file, 'utf8')
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(content)) {
      return { ok: false, error: '所选文件不是 PEM/OpenSSH 私钥' }
    }
    return { ok: true, content }
  } catch (error) {
    return { ok: false, error: `读取私钥失败：${error.message}` }
  }
}

/**
 * 组装 ssh2 认证参数：
 * - password：调用方传入或从加密凭据库读取的登录密码
 * - key：私钥文件内容 + 口令（口令存在凭据库的 sshPassword 槽位）
 */
async function resolveAuth(payload) {
  if (payload && payload.authType === 'key') {
    const key = readPrivateKey(payload.keyPath)
    if (!key.ok) return { ok: false, error: key.error }
    // 密钥口令复用 secondary 槽位，同样受目标绑定约束
    const passphrase = await storedSecret(payload, payload.passphrase, 'secondary')
    if (!passphrase.ok) return { ok: false, error: passphrase.error }
    const auth = { privateKey: key.content }
    if (passphrase.password) auth.passphrase = passphrase.password
    return { ok: true, auth }
  }
  const password = await storedSecret(payload, payload.password)
  if (!password.ok) return { ok: false, error: password.error }
  if (!password.password) return { ok: false, error: '请填写登录密码' }
  return { ok: true, auth: { password: password.password } }
}

/** 把 ssh2 的英文错误转成可读的中文提示 */
function friendlyError(error) {
  const message = String((error && error.message) || '')
  if (/cannot parse privatekey|unsupported key format|failed to parse private/i.test(message)) {
    return '私钥格式无法解析，请确认选择的是 OpenSSH 或 PEM 私钥'
  }
  if (/encrypted private key detected, but no passphrase given/i.test(message)) {
    return '私钥已加密，请填写密钥口令'
  }
  if (/bad passphrase|incorrect passphrase|integrity check failed/i.test(message)) {
    return '私钥口令错误'
  }
  if (/no such file or directory|ENOENT/i.test(message)) return '找不到私钥文件，请重新选择'
  if (/authentication methods failed/i.test(message)) return '认证失败，请检查用户名、密码或私钥'
  if (/Host denied|verification failed|host key verification/i.test(message)) {
    return 'SSH 主机指纹校验未通过：主机不在 known_hosts 中或密钥已变更，可能存在中间人风险'
  }
  if (/timed out while waiting for handshake/i.test(message)) return 'SSH 握手超时，请检查网络与端口'
  if (/ECONNREFUSED/i.test(message)) return '目标主机拒绝了连接，请检查地址与端口'
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return '无法解析主机地址，请检查域名或网络'
  if (/EHOSTUNREACH|ENETUNREACH/i.test(message)) return '网络不可达，请检查本机网络连接'
  if (/ECONNRESET/i.test(message)) return '连接被重置，请检查目标主机状态'
  return message || '连接失败'
}

/** 使用 ssh2 尝试建立一次 SSH 连接，验证主机、端口与账号密码是否可用 */
async function testConnection(payload, timeoutSeconds) {
  const host = String((payload && payload.host) || '').trim()
  const port = Number(payload && payload.port) || 22
  const user = String((payload && payload.user) || 'root').trim() || 'root'
  if (!host) return { ok: false, error: '请填写主机地址' }
  const auth = await resolveAuth(payload)
  if (!auth.ok) return { ok: false, error: auth.error }

  const timeoutMs = resolveTimeoutMs(timeoutSeconds)

  const trusted = await hostKeys.ensureTrusted(host, port, { timeoutMs })
  if (!trusted.ok) return { ok: false, error: trusted.error }

  return new Promise(resolve => {
    let settled = false
    const client = new Client()
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        client.end()
      } catch {
        /* 关闭失败可忽略 */
      }
      resolve(result)
    }
    const timer = setTimeout(() => {
      finish({ ok: false, error: '连接超时，请检查主机地址、端口或网络' })
    }, timeoutMs + 1500)

    client.on('ready', () => finish({ ok: true }))
    client.on('error', error => finish({ ok: false, error: friendlyError(error) }))
    try {
      client.connect({
        host,
        port,
        username: user,
        ...auth.auth,
        readyTimeout: timeoutMs,
        // 只接受 known_hosts 中已记录的指纹，未知或不一致一律拒绝
        hostVerifier: hostKeys.verifier(host, port),
      })
    } catch (error) {
      finish({ ok: false, error: friendlyError(error) })
    }
  })
}

function sendTo(sender, payload) {
  try {
    if (!sender.isDestroyed()) sender.send('ops:stream', payload)
  } catch {
    /* 窗口已关闭时忽略推送 */
  }
}

function closeSession(id) {
  const session = sessions.get(id)
  if (!session) return
  sessions.delete(id)
  recordDisconnect(session)
  try {
    session.stream.close()
  } catch {
    /* 忽略 */
  }
  try {
    session.client.end()
  } catch {
    /* 忽略 */
  }
}

/** 建立 SSH 交互终端：申请 PTY shell，数据流推送到渲染进程 */
async function connect(payload, sender, timeoutSeconds) {
  const id = String((payload && payload.id) || '')
  const host = String((payload && payload.host) || '').trim()
  const port = Number(payload && payload.port) || 22
  const user = String((payload && payload.user) || 'root').trim() || 'root'
  const cols = Math.max(20, Math.min(400, Number(payload && payload.cols) || 120))
  const rows = Math.max(5, Math.min(200, Number(payload && payload.rows) || 32))

  if (!id) return { ok: false, error: '缺少连接标识' }
  if (!host) return { ok: false, error: '请填写主机地址' }
  const auth = await resolveAuth(payload)
  const meta = {
    connectionId: id,
    connectionName: String((payload && payload.name) || '').slice(0, 128),
    host,
    port,
    username: user,
  }
  const auditFailure = message => recordEvent(meta, {
    category: 'session',
    action: 'connect',
    result: 'failed',
    detail: message,
    source: 'system',
  })

  if (!auth.ok) {
    const message = auth.error === '请填写登录密码'
      ? '没有可用的登录密码，请编辑该连接后重新填写'
      : auth.error
    auditFailure(message)
    return { ok: false, error: message }
  }

  closeSession(id)
  const timeoutMs = resolveTimeoutMs(timeoutSeconds)

  // 连接前先校验主机指纹；首次连接由用户在原生对话框里确认
  const trusted = await hostKeys.ensureTrusted(host, port, { timeoutMs })
  if (!trusted.ok) {
    const message = trusted.error || '主机指纹校验失败'
    auditFailure(message)
    sendTo(sender, { id, type: 'exit', error: message })
    return { ok: false, error: message }
  }

  return new Promise(resolve => {
    let settled = false
    const client = new Client()
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      auditFailure('连接超时，请检查主机地址、端口或网络')
      finish({ ok: false, error: '连接超时，请检查主机地址、端口或网络' })
      try {
        client.end()
      } catch {
        /* 忽略 */
      }
    }, timeoutMs + 1500)

    client.on('error', error => {
      closeSession(id)
      const message = friendlyError(error)
      auditFailure(message)
      finish({ ok: false, error: message })
      sendTo(sender, { id, type: 'exit', error: message })
    })

    client.on('ready', () => {
      client.shell({ term: 'xterm-256color', cols, rows }, (error, stream) => {
        if (error) {
          const message = friendlyError(error)
          auditFailure(message)
          finish({ ok: false, error: message })
          try {
            client.end()
          } catch {
            /* 忽略 */
          }
          return
        }
        const session = {
          client,
          stream,
          meta,
          lineBuffer: '',
          connectedAt: Date.now(),
          // 终端输出里刚出现密码提示 → 下一条提交的行按密码处理，不写进审计
          awaitingSecret: false,
        }
        sessions.set(id, session)
        recordEvent(meta, {
          category: 'session',
          action: 'connect',
          result: 'ok',
          detail: `认证方式：${payload && payload.authType === 'key' ? '私钥' : '密码'}`,
          source: 'system',
        })
        stream.on('data', chunk => {
          trackPrompt(session, chunk.toString('utf8'))
          sendTo(sender, { id, type: 'data', data: chunk.toString('utf8') })
        })
        stream.stderr.on('data', chunk => sendTo(sender, { id, type: 'data', data: chunk.toString('utf8') }))
        stream.on('close', () => {
          const current = sessions.get(id)
          sessions.delete(id)
          recordDisconnect(current)
          try {
            client.end()
          } catch {
            /* 忽略 */
          }
          if (current) sendTo(sender, { id, type: 'exit' })
        })
        finish({ ok: true })
      })
    })

    try {
      client.connect({
        host,
        port,
        username: user,
        ...auth.auth,
        readyTimeout: timeoutMs,
        keepaliveInterval: 20000,
        // 只接受 known_hosts 中已记录的指纹
        hostVerifier: hostKeys.verifier(host, port),
      })
    } catch (error) {
      const message = friendlyError(error)
      auditFailure(message)
      finish({ ok: false, error: message })
    }
  })
}

/**
 * 密码提示符识别：sudo / ssh / mysql 等会在输出里以「Password:」结尾等待输入。
 * 这类输入不会回显，行缓冲只能拿到按键，所以必须靠提示符判断这一行是不是密码。
 */
const PASSWORD_PROMPT = /(password|passphrase|密码|口令)[^\n]{0,40}[:：]\s*$/i

function isPasswordPrompt(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').replace(/\r/g, '\n').split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line) return PASSWORD_PROMPT.test(line)
  }
  return false
}

/** 维护「正在等密码输入」标记；提示被后续输出覆盖时清掉，避免误伤下一条命令 */
function trackPrompt(session, text) {
  const raw = String(text || '')
  if (!raw) return
  if (isPasswordPrompt(raw)) {
    session.awaitingSecret = true
    return
  }
  const tail = raw.replace(/\r\n?/g, '\n').replace(/\r/g, '\n').split('\n').filter(line => line.trim()).pop() || ''
  // 末尾已不是「xxx:」形式，说明密码行已经提交过（或提示被命令输出覆盖）
  if (tail && !/[:：]\s*$/.test(tail)) session.awaitingSecret = false
}

/** 判定这一行是否按密码处理，并消耗标记（一行只挡一次） */
function consumeSecret(session) {
  const secret = Boolean(session && session.awaitingSecret)
  if (secret) session.awaitingSecret = false
  return secret
}

function write(id, data) {
  const session = sessions.get(String(id || ''))
  if (!session || typeof data !== 'string') return { ok: false }
  try {
    session.stream.write(data)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  // 审计：按回车还原命令行并落库（渲染层无权决定记录内容）
  try {
    const applied = feed(session.lineBuffer || '', data)
    session.lineBuffer = applied.buffer
    for (const line of applied.lines) {
      // 每提交一行消耗一次标记：密码行整行不落库，只留一句说明
      const secret = consumeSecret(session)
      const text = line.trim()
      if (!text) continue
      recordEvent(session.meta || { connectionId: String(id || '') }, {
        category: 'command',
        action: 'exec',
        detail: secret ? '（密码输入已隐藏）' : text,
        result: 'ok',
        source: 'terminal',
      })
    }
  } catch {
    /* 审计失败不影响终端输入 */
  }
  return { ok: true }
}

function resize(id, cols, rows) {
  const session = sessions.get(String(id || ''))
  if (!session) return { ok: false }
  try {
    session.stream.setWindow(
      Math.max(5, Math.min(200, Number(rows) || 32)),
      Math.max(20, Math.min(400, Number(cols) || 120)),
      0,
      0,
    )
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

function disconnect(id) {
  closeSession(String(id || ''))
  return { ok: true }
}

function hasSession(id) {
  return sessions.has(String(id || ''))
}

/* ── 服务器概览 ───────────────────────────────────────────────── */

/** 在既有会话上执行一段固定命令并收集输出（只读，命令写死在本模块） */
function execCapture(client, command, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    let timer = null
    const finish = result => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    timer = setTimeout(() => finish({ ok: false, error: '采集服务器信息超时' }), timeoutMs)
    client.exec(command, (error, stream) => {
      if (error) {
        finish({ ok: false, error: friendlyError(error) })
        return
      }
      let output = ''
      let stderr = ''
      stream.on('data', chunk => {
        // 输出上限，避免异常主机返回超长内容
        if (output.length < 512 * 1024) output += chunk.toString('utf8')
      })
      stream.stderr.on('data', chunk => {
        if (stderr.length < 8192) stderr += chunk.toString('utf8')
      })
      stream.on('close', () => finish({ ok: true, output, stderr }))
      stream.on('error', streamError => finish({ ok: false, error: friendlyError(streamError) }))
    })
  })
}

/** 采集服务器概览：主机、系统、负载、CPU、内存、磁盘、网络、Docker、systemd */
async function overview(id) {
  const session = sessions.get(String(id || ''))
  if (!session) return { ok: false, error: 'SSH 会话未连接' }
  const result = await execCapture(session.client, overviewParser.SCRIPT, 20000)
  if (!result.ok) return result
  try {
    return { ok: true, data: overviewParser.parseOverview(result.output) }
  } catch (error) {
    return { ok: false, error: `解析服务器信息失败：${error.message}` }
  }
}

/** 在现有 SSH 会话上执行一次 SFTP 操作，结束后关闭 SFTP 通道 */
function withSftp(id, handler) {
  const session = sessions.get(String(id || ''))
  if (!session) return Promise.resolve({ ok: false, error: 'SSH 会话未连接' })
  return new Promise(resolve => {
    session.client.sftp((error, sftp) => {
      if (error) {
        resolve({ ok: false, error: friendlyError(error) })
        return
      }
      const finish = result => {
        try {
          sftp.end()
        } catch {
          /* 忽略 */
        }
        resolve(result)
      }
      Promise.resolve()
        .then(() => handler(sftp))
        .then(finish)
        .catch(error => finish({ ok: false, error: String((error && error.message) || error) || 'SFTP 操作失败' }))
    })
  })
}

function sftpHome(id) {
  return withSftp(id, sftp => new Promise((resolve, reject) => {
    sftp.realpath('.', (error, resolved) => {
      if (error) reject(error)
      else resolve({ ok: true, path: resolved })
    })
  }))
}

function sftpList(id, remotePath) {
  const target = String(remotePath || '.').trim() || '.'
  return withSftp(id, sftp => new Promise((resolve, reject) => {
    sftp.readdir(target, (error, list) => {
      if (error) {
        reject(error)
        return
      }
      const entries = list.map(item => ({
        name: item.filename,
        type: item.attrs.isDirectory()
          ? 'directory'
          : item.attrs.isFile()
            ? 'file'
            : item.attrs.isSymbolicLink() ? 'link' : 'other',
        size: Number(item.attrs.size) || 0,
        modified: Number(item.attrs.mtime) || 0,
      }))
      entries.sort((a, b) => {
        const aDir = a.type === 'directory' ? 0 : 1
        const bDir = b.type === 'directory' ? 0 : 1
        return aDir - bDir || a.name.localeCompare(b.name)
      })
      resolve({ ok: true, path: target, entries })
    })
  }))
}

/** 记录一次 SFTP 操作结果 */
function auditSftp(id, action, detail, result) {
  recordSessionEvent(id, {
    category: 'sftp',
    action,
    detail: result && result.error ? `${detail}（${result.error}）` : detail,
    result: result && result.ok ? (result.canceled ? 'canceled' : 'ok') : 'failed',
    source: 'ui',
  })
}

function sftpMkdir(id, remotePath) {
  const target = String(remotePath || '').trim()
  if (!target) return Promise.resolve({ ok: false, error: '缺少目录路径' })
  return withSftp(id, sftp => new Promise((resolve, reject) => {
    sftp.mkdir(target, error => (error ? reject(error) : resolve({ ok: true })))
  })).then(result => {
    auditSftp(id, 'mkdir', target, result)
    return result
  })
}

function sftpRemove(id, remotePath, isDir) {
  const target = String(remotePath || '').trim()
  if (!target) return Promise.resolve({ ok: false, error: '缺少文件路径' })
  return withSftp(id, sftp => new Promise((resolve, reject) => {
    const done = error => (error ? reject(error) : resolve({ ok: true }))
    if (isDir) sftp.rmdir(target, done)
    else sftp.unlink(target, done)
  })).then(result => {
    auditSftp(id, 'delete', isDir ? `${target}（目录）` : target, result)
    return result
  })
}

/** 传输进度节流：每 120ms 或进度变化 1% 以上才推送一次，避免高频 IPC */
function createProgressReporter(onProgress) {
  if (typeof onProgress !== 'function') return () => {}
  let lastAt = 0
  let lastPercent = -1
  return payload => {
    const now = Date.now()
    const total = Number(payload.total) || 0
    const percent = total > 0 ? Math.floor((Number(payload.transferred) || 0) / total * 100) : 0
    if (now - lastAt < 120 && percent === lastPercent) return
    lastAt = now
    lastPercent = percent
    try {
      onProgress({ ...payload, percent, total })
    } catch {
      /* 进度回调失败不影响传输 */
    }
  }
}

/** 下载远程文件：弹出保存对话框后写入本地，返回保存路径 */
async function sftpDownload(win, id, remotePath, onProgress) {
  const target = String(remotePath || '').trim()
  if (!target) return { ok: false, error: '缺少文件路径' }
  const options = {
    title: '保存远程文件',
    defaultPath: path.basename(target),
  }
  const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }
  const localPath = picked.filePath
  const report = createProgressReporter(onProgress)
  return withSftp(id, sftp => {
    const created = createTransferSlot(id)
    if (!created) return Promise.resolve({ ok: false, error: '该连接已有文件传输正在进行' })
    const { key, slot } = created
    slot.sftp = sftp
    const job = new Promise((resolve, reject) => {
      sftp.fastGet(target, localPath, {
        step: (transferred, _chunk, total) => report({ name: path.basename(target), direction: 'download', transferred, total }),
      }, error => (
        error ? reject(error) : resolve({ ok: true, path: localPath })
      ))
    })
    return runTransfer(slot, job, () => {
      // 取消后清掉不完整的本地文件
      try {
        fs.unlinkSync(localPath)
      } catch {
        /* 文件可能尚未创建或已被占用 */
      }
      return { ok: true, canceled: true }
    }).finally(() => transfers.delete(key))
  }).then(result => {
    const detail = result.ok && !result.canceled
      ? `${target} → ${result.path || localPath}`
      : target
    auditSftp(id, 'download', detail, result)
    return result
  })
}

/** 上传本地文件到远程目录，支持多选，并按文件回报进度 */
async function sftpUpload(win, id, remoteDir, onProgress) {
  const dir = String(remoteDir || '').trim()
  if (!dir) return { ok: false, error: '缺少远程目录' }
  const options = {
    title: '选择要上传的文件',
    properties: ['openFile', 'multiSelections'],
  }
  const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true }
  const total = picked.filePaths.length
  return withSftp(id, sftp => {
    const created = createTransferSlot(id)
    if (!created) return Promise.resolve({ ok: false, error: '该连接已有文件传输正在进行' })
    const { key, slot } = created
    slot.sftp = sftp
    let uploaded = 0
    let pending = ''
    const job = (async () => {
      for (let index = 0; index < total; index += 1) {
        const local = picked.filePaths[index]
        const remote = path.posix.join(dir, path.basename(local))
        pending = remote
        const report = createProgressReporter(onProgress)
        report({ name: path.basename(local), direction: 'upload', transferred: 0, total: 0, index: index + 1, files: total })
        await new Promise((resolve, reject) => {
          sftp.fastPut(local, remote, {
            step: (transferred, _chunk, size) => report({
              name: path.basename(local),
              direction: 'upload',
              transferred,
              total: size,
              index: index + 1,
              files: total,
            }),
          }, error => (error ? reject(error) : resolve(undefined)))
        })
        uploaded += 1
        pending = ''
      }
      return { ok: true, count: total }
    })()
    return runTransfer(slot, job, () => {
      // 取消时清理未完成的远程文件
      if (pending) void removeRemoteFile(id, pending)
      return { ok: true, canceled: true, count: uploaded }
    }).finally(() => transfers.delete(key))
  }).then(result => {
    const count = Number(result.count) || 0
    auditSftp(id, 'upload', `${count} 个文件 → ${dir}`, result)
    return result
  })
}

/** 取消传输后异步清理未完成的远程文件（失败可忽略） */
function removeRemoteFile(id, remotePath) {
  return withSftp(id, sftp => new Promise(resolve => {
    sftp.unlink(remotePath, () => resolve({ ok: true }))
  }))
}

/* ── SSH 私钥 ─────────────────────────────────────────────────── */

/** 选择并校验私钥文件，返回路径与是否加密（内容不回传渲染层） */
async function pickKey(win) {
  const options = {
    title: '选择 SSH 私钥',
    properties: ['openFile', 'showHiddenFiles'],
    filters: [
      { name: '私钥文件', extensions: ['pem', 'key', 'openssh', 'rsa', 'ed25519', 'ecdsa'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  }
  const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true }

  const file = picked.filePaths[0]
  // 用户刚在原生对话框里选中：先登记授权，再读取内容
  try {
    pathGrants.grant(file, 'sshKey')
  } catch {
    return { ok: false, error: '无法登记私钥路径' }
  }
  const key = readPrivateKey(file)
  if (!key.ok) return { ok: false, error: key.error }

  let type = ''
  let encrypted = false
  try {
    const parsed = utils.parseKey(key.content)
    if (parsed instanceof Error) {
      // 无口令时加密私钥会报 passphrase 相关错误，这属于正常情况
      if (/passphrase/i.test(parsed.message)) encrypted = true
      else return { ok: false, error: `私钥无法解析：${parsed.message}` }
    } else {
      const list = Array.isArray(parsed) ? parsed : [parsed]
      type = (list[0] && list[0].type) || ''
    }
  } catch (error) {
    return { ok: false, error: `私钥无法解析：${error.message}` }
  }

  return { ok: true, path: file, name: path.basename(file), type, encrypted }
}

/* ── 主机指纹 ─────────────────────────────────────────────────── */

function normalizeHostPayload(payload) {
  const host = String((payload && payload.host) || '').trim()
  const port = Number(payload && payload.port) || 22
  if (!host) return null
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/** 探测服务器当前公钥并与本地 known_hosts 记录比对 */
async function inspectHostKey(payload, timeoutSeconds) {
  const target = normalizeHostPayload(payload)
  if (!target) return { ok: false, error: '主机地址或端口不合法' }
  return hostKeys.inspect(target.host, target.port, { timeoutMs: resolveTimeoutMs(timeoutSeconds) })
}

/** 用服务器当前公钥覆盖本地记录（主进程原生弹窗确认） */
async function trustHostKey(win, payload, timeoutSeconds) {
  const target = normalizeHostPayload(payload)
  if (!target) return { ok: false, error: '主机地址或端口不合法' }
  const result = await hostKeys.trustCurrent(target.host, target.port, {
    timeoutMs: resolveTimeoutMs(timeoutSeconds),
    parent: win,
  })
  recordEvent(metaForHost(target.host, target.port), {
    category: 'hostkey',
    action: 'trust',
    result: result.ok ? (result.canceled ? 'canceled' : 'ok') : 'failed',
    detail: `${target.host}:${target.port}${result.fingerprint ? ' ' + result.fingerprint : ''}`
      + (result.error ? `（${result.error}）` : ''),
    source: 'ui',
  })
  return result
}

/** 删除该主机的 known_hosts 记录 */
function forgetHostKey(payload) {
  const target = normalizeHostPayload(payload)
  if (!target) return { ok: false, error: '主机地址或端口不合法' }
  const result = hostKeys.removeKnown(target.host, target.port)
  recordEvent(metaForHost(target.host, target.port), {
    category: 'hostkey',
    action: 'forget',
    result: result.ok ? 'ok' : 'failed',
    detail: `${target.host}:${target.port}，删除 ${result.removed || 0} 条`
      + (result.error ? `（${result.error}）` : ''),
    source: 'ui',
  })
  return result
}

/** 渲染层上报的白名单审计事件（目前只有危险命令确认/取消） */
const RENDERER_EVENTS = new Set(['danger-confirm', 'danger-cancel'])

function recordRendererAudit(payload) {
  const action = String((payload && payload.action) || '')
  if (!RENDERER_EVENTS.has(action)) return { ok: false, error: '不支持的事件类型' }
  recordSessionEvent(String((payload && payload.connectionId) || ''), {
    category: 'command',
    action,
    detail: String((payload && payload.detail) || '').slice(0, 2000),
    result: action === 'danger-cancel' ? 'canceled' : 'ok',
    source: 'ui',
  })
  return { ok: true }
}

/* ── 连接导入 / 导出 ───────────────────────────────────────────── */

const MAX_IMPORT_BYTES = 2 * 1024 * 1024

/** 只保留可公开字段，登录密码永远不写入导出文件 */
function normalizeConnection(item) {
  if (!item || typeof item !== 'object') return null
  const host = String(item.host || '').trim()
  if (!host) return null
  const port = Number(item.port) || 22
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    name: String(item.name || '').trim() || host,
    host,
    port,
    user: String(item.user || '').trim() || 'root',
    group: String(item.group || '').trim(),
    authType: item.authType === 'key' ? 'key' : 'password',
    keyPath: String(item.keyPath || '').trim(),
  }
}

async function exportConnections(win, payload) {
  const list = Array.isArray(payload && payload.connections) ? payload.connections : []
  const connections = list.map(normalizeConnection).filter(Boolean)
  if (!connections.length) return { ok: false, error: '没有可导出的连接' }

  const options = {
    title: '导出 SSH 连接',
    defaultPath: path.join(app.getPath('documents'), 'dataforge-ssh-connections.json'),
    filters: [{ name: 'JSON', extensions: ['json'] }],
  }
  const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (picked.canceled || !picked.filePath) return { ok: true, canceled: true }

  const data = {
    app: 'DataForge',
    kind: 'ops-connections',
    version: 1,
    exportedAt: new Date().toISOString(),
    note: '不包含登录密码，导入后需要重新填写',
    connections,
  }
  try {
    fs.writeFileSync(picked.filePath, JSON.stringify(data, null, 2), 'utf8')
  } catch (error) {
    return { ok: false, error: `写入文件失败：${error.message}` }
  }
  return { ok: true, path: picked.filePath, count: connections.length }
}

async function importConnections(win) {
  const options = {
    title: '导入 SSH 连接',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  }
  const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || !picked.filePaths.length) return { ok: true, canceled: true }

  const file = picked.filePaths[0]
  let raw = ''
  try {
    if (fs.statSync(file).size > MAX_IMPORT_BYTES) return { ok: false, error: '文件过大，无法导入' }
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, error: `读取文件失败：${error.message}` }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: '文件不是合法的 JSON' }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed && parsed.connections) ? parsed.connections : null
  if (!list) return { ok: false, error: '文件格式不正确：缺少 connections 数组' }

  const connections = []
  let skipped = 0
  for (const item of list) {
    const normalized = normalizeConnection(item)
    if (normalized) connections.push(normalized)
    else skipped += 1
  }
  if (!connections.length) return { ok: false, error: '文件里没有有效的连接' }
  return { ok: true, connections, skipped }
}

module.exports = {
  testConnection,
  connect,
  write,
  resize,
  disconnect,
  hasSession,
  overview,
  sftpHome,
  sftpList,
  sftpMkdir,
  sftpRemove,
  sftpDownload,
  sftpUpload,
  cancelTransfer,
  exportConnections,
  importConnections,
  pickKey,
  inspectHostKey,
  trustHostKey,
  forgetHostKey,
  recordSessionEvent,
  recordRendererAudit,
}

/** 单元测试专用出口：导入字段归一化是纯函数 */
module.exports.__testing = {
  normalizeConnection,
  isPasswordPrompt,
  trackPrompt,
  consumeSecret,
}