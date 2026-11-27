/**
 * 落盘凭据加密：接口调试里保存的 Bearer / Basic 凭据、认证类请求头，
 * 与数据库密码一样用系统凭据加密（safeStorage），不再以明文躺在 userData 目录里。
 *
 * 加密后在原字段位置写入 `enc:v1:<base64>` 字符串，读取时还原成明文，
 * 因此渲染层与协议结构都不用改；系统加密不可用时保持原样（与旧行为一致）。
 *
 * Electron 45 起同步的 encryptString / decryptString / isEncryptionAvailable 都已弃用，
 * 这里统一改用异步 API，调用方需要 await。
 */
const { safeStorage } = require('electron')

const PREFIX = 'enc:v1:'
/** 名字看起来是凭据的行：Authorization / Cookie / *token* / *secret* / *api key* 等 */
const SECRET_NAME = /(authorization|cookie|token|secret|passw|api[-_]?key|access[-_]?key|signature)/i

function isSecretName(name) {
  return SECRET_NAME.test(String(name || ''))
}

/** 异步判断系统加密是否可用（同步的 isEncryptionAvailable 已弃用） */
async function available() {
  try {
    if (!safeStorage || typeof safeStorage.isAsyncEncryptionAvailable !== 'function') return false
    return Boolean(await safeStorage.isAsyncEncryptionAvailable())
  } catch {
    return false
  }
}

/** 加密成 `enc:v1:<base64>`；失败时抛错，由调用方决定降级方式 */
async function encrypt(text) {
  const buffer = await safeStorage.encryptStringAsync(text)
  return PREFIX + buffer.toString('base64')
}

/**
 * 解密单个字符串，返回 { text, resealed }。
 * resealed 只在系统密钥轮换时非空（新密钥下的密文），由调用方决定何时落盘。
 * 解密失败按空值处理，避免把密文当成 token 发出去。
 */
async function openValue(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text.startsWith(PREFIX)) return { text, resealed: '' }
  try {
    const result = await safeStorage.decryptStringAsync(Buffer.from(text.slice(PREFIX.length), 'base64'))
    if (!result.shouldReEncrypt) return { text: result.result, resealed: '' }
    return { text: result.result, resealed: await encrypt(result.result) }
  } catch {
    return { text: '', resealed: '' }
  }
}

/** 加密单个字符串；空值、已加密值和不可用环境原样返回 */
async function seal(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text || text.startsWith(PREFIX) || !(await available())) return text
  try {
    return await encrypt(text)
  } catch {
    return text
  }
}

/** 还原单个字符串；decrypt 失败按空值处理，避免把密文当成 token 发出去 */
async function open(value) {
  return (await openValue(value)).text
}

/**
 * [{ key, value, ... }] 结构：只处理名字像凭据的行。
 * 传入 ctx 时，若系统建议用新密钥重写，会把 ctx.reseal 置为 true。
 */
async function sealRows(rows) {
  if (!Array.isArray(rows)) return rows
  return Promise.all(rows.map(async row => (
    row && typeof row === 'object' && isSecretName(row.key) ? { ...row, value: await seal(row.value) } : row
  )))
}

async function openRows(rows, ctx) {
  if (!Array.isArray(rows)) return rows
  return Promise.all(rows.map(async row => {
    if (!row || typeof row !== 'object') return row
    const { text, resealed } = await openValue(row.value)
    if (resealed && ctx) ctx.reseal = true
    return { ...row, value: text }
  }))
}

module.exports = { seal, open, openValue, sealRows, openRows, isSecretName, available, PREFIX }
