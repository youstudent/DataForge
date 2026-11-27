/**
 * 落盘凭据加密：接口调试里保存的 Bearer / Basic 凭据、认证类请求头，
 * 与数据库密码一样用系统凭据加密（safeStorage），不再以明文躺在 userData 目录里。
 *
 * 加密后在原字段位置写入 `enc:v1:<base64>` 字符串，读取时还原成明文，
 * 因此渲染层与协议结构都不用改；系统加密不可用时保持原样（与旧行为一致）。
 */
const { safeStorage } = require('electron')

const PREFIX = 'enc:v1:'
/** 名字看起来是凭据的行：Authorization / Cookie / *token* / *secret* / *api key* 等 */
const SECRET_NAME = /(authorization|cookie|token|secret|passw|api[-_]?key|access[-_]?key|signature)/i

function isSecretName(name) {
  return SECRET_NAME.test(String(name || ''))
}

function available() {
  try {
    return Boolean(safeStorage && safeStorage.isEncryptionAvailable())
  } catch {
    return false
  }
}

/** 加密单个字符串；空值、已加密值和不可用环境原样返回 */
function seal(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text || text.startsWith(PREFIX) || !available()) return text
  try {
    return PREFIX + safeStorage.encryptString(text).toString('base64')
  } catch {
    return text
  }
}

/** 还原单个字符串；解密失败按空值处理，避免把密文当成 token 发出去 */
function open(value) {
  const text = typeof value === 'string' ? value : ''
  if (!text.startsWith(PREFIX)) return text
  try {
    return safeStorage.decryptString(Buffer.from(text.slice(PREFIX.length), 'base64'))
  } catch {
    return ''
  }
}

/** [{ key, value, ... }] 结构：只处理名字像凭据的行 */
function sealRows(rows) {
  if (!Array.isArray(rows)) return rows
  return rows.map(row => (
    row && typeof row === 'object' && isSecretName(row.key) ? { ...row, value: seal(row.value) } : row
  ))
}

function openRows(rows) {
  if (!Array.isArray(rows)) return rows
  return rows.map(row => (
    row && typeof row === 'object' ? { ...row, value: open(row.value) } : row
  ))
}

module.exports = { seal, open, sealRows, openRows, isSecretName, available, PREFIX }
