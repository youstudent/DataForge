const { app, safeStorage } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

/**
 * 凭据按用途分文件存储，使用 Electron safeStorage 加密后写入用户数据目录。
 * - connections：数据库 / SSH 连接密码
 * - ai：AI 助手 API Key
 * 分开存储后，「清除已保存密码」不会连带删除 AI Key。
 */
const SCOPES = {
  connections: 'credentials.json',
  ai: 'ai-credentials.json',
}
const DEFAULT_SCOPE = 'connections'
/** 旧版本把 AI Key 和连接密码写在同一个文件里的固定 ID */
const LEGACY_AI_ID = '__ai__'

/**
 * 密码绑定：保存密码时登记 host/port/user，之后只有完全一致的目标才能复用。
 * 这样渲染层即使被注入、把 payload 里的 host 改成攻击者服务器，
 * 主进程也不会拿用户已保存的密码去认证一个不同的目标。
 */
const DEFAULT_PORTS = { db: 3306, ssh: 22 }

/** 归一化绑定目标；缺少主机或端口非法时返回 null（= 不可绑定） */
function normalizeTarget(raw, kind) {
  if (!raw || typeof raw !== 'object') return null
  const host = String(raw.host || '').trim().toLowerCase()
  if (!host) return null
  const port = Number(raw.port) || DEFAULT_PORTS[kind] || 0
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port, user: String(raw.user || '').trim() }
}

function sameTarget(a, b) {
  if (!a || !b) return false
  return a.host === b.host && Number(a.port) === Number(b.port) && a.user === b.user
}

function targetLabel(target) {
  if (!target) return '未知目标'
  return `${target.user ? target.user + '@' : ''}${target.host}:${target.port}`
}

function scopeFile(scope) {
  const name = SCOPES[scope] || SCOPES[DEFAULT_SCOPE]
  return path.join(app.getPath('userData'), name)
}

function filePath(scope = DEFAULT_SCOPE) {
  return scopeFile(scope)
}

/**
 * 系统加密是否可用。Electron 45 起同步的 isEncryptionAvailable 已弃用，
 * 这里统一走异步接口（加密/解密同样使用异步 API）。
 */
async function available() {
  try {
    if (!safeStorage || typeof safeStorage.isAsyncEncryptionAvailable !== 'function') return false
    return Boolean(await safeStorage.isAsyncEncryptionAvailable())
  } catch {
    return false
  }
}

function readFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

function readStore(scope = DEFAULT_SCOPE) {
  return readFile(scopeFile(scope))
}

function writeFileAtomic(file, store) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = file + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(store, null, 2), 'utf8')
    fs.renameSync(temp, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

function writeStore(store, scope = DEFAULT_SCOPE) {
  return writeFileAtomic(scopeFile(scope), store)
}

async function encrypt(value) {
  const buffer = await safeStorage.encryptStringAsync(String(value))
  return buffer.toString('base64')
}

/**
 * 解密成 { text, resealed }。resealed 只在系统密钥轮换时非空（新密钥下的密文），
 * 由调用方写回文件；解密失败返回空串，避免把密文当成密码使用。
 */
async function decryptValue(payload) {
  if (!payload) return { text: '', resealed: '' }
  try {
    const result = await safeStorage.decryptStringAsync(Buffer.from(String(payload), 'base64'))
    if (!result.shouldReEncrypt) return { text: result.result, resealed: '' }
    return { text: result.result, resealed: await encrypt(result.result) }
  } catch {
    return { text: '', resealed: '' }
  }
}

/** 旧版本存放在连接凭据文件里的 AI Key，读取前先迁移到独立文件 */
function migrateLegacyAiKey() {
  const legacyFile = scopeFile(DEFAULT_SCOPE)
  const store = readFile(legacyFile)
  const entry = store[LEGACY_AI_ID]
  if (!entry) return
  try {
    const aiStore = readFile(scopeFile('ai'))
    if (!aiStore[LEGACY_AI_ID]) aiStore[LEGACY_AI_ID] = entry
    writeFileAtomic(scopeFile('ai'), aiStore)
    delete store[LEGACY_AI_ID]
    writeFileAtomic(legacyFile, store)
  } catch {
    /* 迁移失败时保留旧数据，不影响读取 */
  }
}

/**
 * 只更新非空字段，留空表示沿用已有凭据。
 * 每个槽位保存时都登记目标：没有目标的密码不允许落盘，
 * 否则它会退化成「任何主机都能用」的通用密码。
 *
 * 两个槽位（供不同模块共用同一个凭据库）：
 * - password 槽：MySQL 工作台的数据库登录密码（绑 db 目标），
 *   或运维模块的 SSH 登录密码（只有 ssh 目标时绑 ssh 目标）；
 * - sshPassword 槽：工作台的 SSH 隧道密码，或运维的私钥口令（绑 ssh 目标）。
 */
async function save(id, password, sshPassword, scope = DEFAULT_SCOPE, targets = null) {
  if (!id) return { ok: false, error: '缺少连接标识' }
  if (!(await available())) return { ok: false, error: '系统加密服务不可用，密码未保存，重启后需重新输入' }

  // AI Key 与连接无关，不做绑定
  const aiScope = scope === 'ai'
  const dbTarget = aiScope ? null : normalizeTarget(targets && targets.db, 'db')
  const sshTarget = aiScope ? null : normalizeTarget(targets && targets.ssh, 'ssh')

  // password 槽绑定到调用方声明的目标：优先 db，没有 db 目标时绑 ssh（运维场景）
  const passwordTarget = dbTarget || sshTarget
  if (!aiScope && password && !passwordTarget) {
    return { ok: false, error: '缺少连接目标（host/port/user），密码未保存' }
  }
  if (!aiScope && sshPassword && !sshTarget) {
    return { ok: false, error: '缺少 SSH 连接目标，密码未保存' }
  }

  const store = readStore(scope)
  const current = store[id] && typeof store[id] === 'object' ? store[id] : {}
  const next = { ...current }
  try {
    if (password) {
      next.password = await encrypt(password)
      if (!aiScope) {
        next.passwordTarget = passwordTarget
        next.passwordKind = dbTarget ? 'db' : 'ssh'
        delete next.dbTarget
      }
    }
    if (sshPassword) {
      next.sshPassword = await encrypt(sshPassword)
      if (!aiScope) next.sshTarget = sshTarget
    }
  } catch (error) {
    return { ok: false, error: error.message }
  }

  if (!next.password && !next.sshPassword) delete store[id]
  else store[id] = next
  return writeStore(store, scope)
}

/** 供主进程内部取用，不回传渲染进程 */
async function get(id, scope = DEFAULT_SCOPE) {
  if (scope === 'ai') migrateLegacyAiKey()
  const store = readStore(scope)
  const entry = id ? store[id] : null
  if (!entry || typeof entry !== 'object') return { password: '', sshPassword: '' }
  const password = await decryptValue(entry.password)
  const sshPassword = await decryptValue(entry.sshPassword)
  // 系统密钥轮换后按新密钥写回，避免旧密文以后解不开
  if (password.resealed || sshPassword.resealed) {
    const next = { ...entry }
    if (password.resealed) next.password = password.resealed
    if (sshPassword.resealed) next.sshPassword = sshPassword.resealed
    store[id] = next
    writeStore(store, scope)
  }
  return { password: password.text, sshPassword: sshPassword.text }
}

/**
 * 纯逻辑：判断某个已加密字段能否在给定目标上复用。
 * 与文件读写解耦，便于单独回归（不依赖 electron 的 safeStorage / userData）。
 */
function matchBinding(encrypted, bound, target, kind) {
  if (!encrypted) return { ok: false, code: 'missing', error: '没有保存的密码' }
  // 升级前保存的密码没有目标信息，无法判断归属，只能要求重新输入一次
  if (!bound) {
    return {
      ok: false,
      code: 'rebind',
      error: '出于安全考虑，升级前保存的密码不再自动复用，请重新输入一次（保存后会与当前主机绑定）',
    }
  }
  const wanted = normalizeTarget(target, kind)
  if (!wanted) return { ok: false, code: 'rebind', error: '缺少连接目标信息，请重新输入密码' }
  if (!sameTarget(bound, wanted)) {
    return {
      ok: false,
      code: 'mismatch',
      error: `保存的密码只适用于 ${targetLabel(bound)}，当前目标是 ${targetLabel(wanted)}，请重新输入密码`,
    }
  }
  return { ok: true }
}

/**
 * 取出可复用的密码：只有与保存时登记的 host/port/user 完全一致才返回明文。
 * slot 表示凭据用途：'primary' = 数据库登录（工作台）/ SSH 登录（运维），
 * 'secondary' = SSH 隧道密码（工作台）/ 私钥口令（运维）。
 * 返回 { ok: true, password } 或 { ok: false, code, error }；
 * code 让调用方区分「没存过密码」（可继续让服务器判断）和「目标不一致」（必须重新输入）。
 */
async function resolve(id, slot, target, scope = DEFAULT_SCOPE) {
  if (scope === 'ai') return { ok: true, password: (await get(id, scope)).password }

  const store = readStore(scope)
  const entry = id ? store[id] : null
  if (!entry || typeof entry !== 'object') return { ok: false, code: 'missing', error: '没有保存的密码' }

  const secondary = slot === 'secondary'
  const encrypted = secondary ? entry.sshPassword : entry.password
  // password 槽兼容上一轮内测写入的 dbTarget 字段（当时还没有 passwordTarget）
  const bound = secondary ? entry.sshTarget : (entry.passwordTarget ?? entry.dbTarget)
  const check = matchBinding(encrypted, bound, target, secondary ? 'ssh' : 'db')
  if (!check.ok) return check
  const decrypted = await decryptValue(encrypted)
  // 系统密钥轮换后按新密钥写回
  if (decrypted.resealed) {
    store[id] = { ...entry, [secondary ? 'sshPassword' : 'password']: decrypted.resealed }
    writeStore(store, scope)
  }
  return { ok: true, password: decrypted.text }
}

/**
 * 是否存有密码。传入 targets 时只报告与当前目标匹配的条目，
 * 避免界面上显示「已保存，留空沿用」但实际连不上。
 */
async function has(id, scope = DEFAULT_SCOPE, targets = null) {
  if (scope === 'ai') migrateLegacyAiKey()
  const entry = id ? readStore(scope)[id] : null
  const empty = { ok: true, password: false, sshPassword: false }
  if (!entry || typeof entry !== 'object') return empty
  if (scope === 'ai') return { ok: true, password: Boolean(entry.password), sshPassword: Boolean(entry.sshPassword) }

  const passwordBound = entry.passwordTarget ?? entry.dbTarget
  const passwordKind = entry.passwordKind ?? 'db'
  const matches = (encrypted, bound, raw, kind) => {
    if (!encrypted || !bound) return false
    if (!targets) return true
    const wanted = normalizeTarget(raw, kind)
    // 未提供该类目标（例如没有开启 SSH 隧道）时不做限制
    return wanted ? sameTarget(bound, wanted) : true
  }
  return {
    ok: true,
    password: matches(
      entry.password,
      passwordBound,
      passwordKind === 'ssh' ? targets && targets.ssh : targets && targets.db,
      passwordKind,
    ),
    sshPassword: matches(entry.sshPassword, entry.sshTarget, targets && targets.ssh, 'ssh'),
  }
}

function clear(id, scope = DEFAULT_SCOPE) {
  const store = readStore(scope)
  if (!id || !store[id]) return { ok: true }
  delete store[id]
  return writeStore(store, scope)
}

/** 只清空连接凭据；AI Key 存在独立文件，不受影响 */
function clearAll(scope = DEFAULT_SCOPE) {
  if (scope !== 'ai') migrateLegacyAiKey()
  return writeStore({}, scope)
}

module.exports = {
  available,
  filePath,
  save,
  get,
  resolve,
  has,
  clear,
  clearAll,
  normalizeTarget,
  sameTarget,
  matchBinding,
  SCOPES,
  DEFAULT_SCOPE,
}
