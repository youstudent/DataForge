/** HTTPS MITM 证书：生成并持久化根证书，按域名动态签发站点证书，支持导出与安装到系统信任区 */
const { app, safeStorage } = require('electron')
const forge = require('node-forge')
const net = require('node:net')
const fs = require('node:fs')
const path = require('node:path')
const tls = require('node:tls')
const { execFile } = require('node:child_process')

const CA_COMMON_NAME = 'DataForge Capture CA'
/**
 * 根证书有效期从 10 年缩短到 2 年：私钥一旦泄露，可信窗口就是证书剩余寿命。
 * 站点证书不超过 1 年，且始终短于根证书。
 */
const CA_VALID_YEARS = 2
const SITE_VALID_DAYS = 365
const KEY_FILE_VERSION = 2

let ca = null
let caLoading = null
let siteKeys = null
const contexts = new Map()

function certDir() {
  return path.join(app.getPath('userData'), 'mitm-certs')
}

function caKeyFile() {
  return path.join(certDir(), 'rootCA.key')
}

function caCertFile() {
  return path.join(certDir(), 'rootCA.pem')
}

/** safeStorage 在部分 Linux 环境不可用（无 keyring），此时降级为明文并在界面提示 */
async function keyEncryptionAvailable() {
  try {
    if (!safeStorage || typeof safeStorage.isAsyncEncryptionAvailable !== 'function') return false
    return Boolean(await safeStorage.isAsyncEncryptionAvailable())
  } catch {
    return false
  }
}

/** 私钥落盘格式：默认用系统凭据加密，不可用时退化为明文 PEM */
async function packKey(pem) {
  if (!(await keyEncryptionAvailable())) {
    return JSON.stringify({ version: KEY_FILE_VERSION, encrypted: false, key: pem })
  }
  const encrypted = await safeStorage.encryptStringAsync(pem)
  return JSON.stringify({
    version: KEY_FILE_VERSION,
    encrypted: true,
    key: encrypted.toString('base64'),
  })
}

/** 兼容旧版本的明文 PEM 文件，读取后由调用方重写为加密格式 */
async function unpackKey(text) {
  const raw = String(text || '')
  if (raw.trim().startsWith('-----BEGIN')) return { pem: raw, legacyPlain: true }
  const data = JSON.parse(raw)
  if (!data || typeof data.key !== 'string') throw new Error('私钥文件格式不正确')
  if (!data.encrypted) return { pem: data.key, legacyPlain: false }
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(data.key, 'base64'))
  return { pem: decrypted.result, legacyPlain: false }
}

function resetCaches() {
  ca = null
  caLoading = null
  siteKeys = null
  contexts.clear()
}

function randomSerial() {
  return forge.util.bytesToHex(forge.random.getBytesSync(16)).replace(/^0+/, '') || '01'
}

function fingerprintOf(cert) {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()
  const digest = forge.md.sha256.create().update(der).digest().toHex().toUpperCase()
  return digest.match(/.{2}/g).join(':')
}

/**
 * 读取或生成根证书（CA），持久化在用户数据目录。
 * Electron 45 起 safeStorage 只提供异步加解密，所以这里必须是异步的；
 * 加载完成后缓存在内存里，TLS 回调等同步场景直接用 currentCA() 取。
 */
async function ensureCA() {
  if (ca) return ca
  if (!caLoading) caLoading = loadOrCreateCA().finally(() => { caLoading = null })
  return caLoading
}

/** 已加载的根证书；TLS 回调是同步的，调用前必须先 await ensureCA() */
function currentCA() {
  if (!ca) throw new Error('根证书尚未加载')
  return ca
}

async function loadOrCreateCA() {
  fs.mkdirSync(certDir(), { recursive: true })
  try {
    if (fs.existsSync(caKeyFile()) && fs.existsSync(caCertFile())) {
      const stored = await unpackKey(fs.readFileSync(caKeyFile(), 'utf8'))
      const certPem = fs.readFileSync(caCertFile(), 'utf8')
      ca = {
        keyPem: stored.pem,
        certPem,
        key: forge.pki.privateKeyFromPem(stored.pem),
        cert: forge.pki.certificateFromPem(certPem),
      }
      // 旧版本的明文私钥顺手迁移成加密存储
      if (stored.legacyPlain && (await keyEncryptionAvailable())) {
        try {
          fs.writeFileSync(caKeyFile(), await packKey(stored.pem), 'utf8')
        } catch {
          /* 迁移失败不影响本次使用 */
        }
      }
      return ca
    }
  } catch {
    /* 文件损坏时重新生成 */
  }

  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = randomSerial()
  cert.validity.notBefore = new Date(Date.now() - 86400000)
  cert.validity.notAfter = new Date(Date.now() + CA_VALID_YEARS * 365 * 86400000)

  const attrs = [
    { name: 'commonName', value: CA_COMMON_NAME },
    { name: 'organizationName', value: 'DataForge' },
  ]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ])
  cert.sign(keys.privateKey, forge.md.sha256.create())

  const keyPem = forge.pki.privateKeyToPem(keys.privateKey)
  const certPem = forge.pki.certificateToPem(cert)
  fs.writeFileSync(caKeyFile(), await packKey(keyPem), 'utf8')
  fs.writeFileSync(caCertFile(), certPem, 'utf8')

  ca = { keyPem, certPem, key: keys.privateKey, cert }
  return ca
}

/** 站点证书复用同一对密钥，只有签名需要 CA 私钥，签发速度快 */
function ensureSiteKeys() {
  if (!siteKeys) siteKeys = forge.pki.rsa.generateKeyPair(2048)
  return siteKeys
}

/** 为指定域名（或 IP）签发站点证书，返回 { keyPem, certPem } */
function issueCertificate(servername) {
  const root = currentCA()
  const keys = ensureSiteKeys()
  const name = servername || 'localhost'
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = randomSerial()
  cert.validity.notBefore = new Date(Date.now() - 86400000)
  cert.validity.notAfter = new Date(Date.now() + SITE_VALID_DAYS * 86400000)
  cert.setSubject([{ name: 'commonName', value: name }])
  cert.setIssuer(root.cert.subject.attributes)

  const altNames = net.isIP(name) !== 0
    ? [{ type: 7, ip: name }]
    : [{ type: 2, value: name }]
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
  ])
  cert.sign(root.key, forge.md.sha256.create())

  return {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert) + root.certPem,
  }
}

/** 获取某域名的 TLS 上下文（带缓存） */
function getSecureContext(servername) {
  const name = String(servername || 'localhost').toLowerCase()
  let context = contexts.get(name)
  if (!context) {
    const issued = issueCertificate(name)
    context = tls.createSecureContext({ key: issued.keyPem, cert: issued.certPem })
    contexts.set(name, context)
  }
  return context
}

/** 无 SNI 时使用的默认证书 */
function defaultCertificate() {
  return issueCertificate('localhost')
}

/** 根证书信息（供前端展示） */
async function info() {
  const root = await ensureCA()
  const notAfter = root.cert.validity.notAfter
  const remainingDays = Math.max(0, Math.round((notAfter.getTime() - Date.now()) / 86400000))
  return {
    ok: true,
    commonName: CA_COMMON_NAME,
    path: caCertFile(),
    fingerprint: fingerprintOf(root.cert),
    notAfter: notAfter.toISOString(),
    remainingDays,
    keyProtected: await keyEncryptionAvailable(),
    // 旧版本签发的 10 年证书：提示用户重新生成
    legacyPolicy: remainingDays > (CA_VALID_YEARS + 1) * 365,
    caYears: CA_VALID_YEARS,
  }
}

async function certificatePem() {
  return (await ensureCA()).certPem
}

async function certificatePath() {
  await ensureCA()
  return caCertFile()
}

/** 安装根证书到当前用户的「受信任的根证书颁发机构」（Windows 会弹出系统确认框） */
async function install() {
  await ensureCA()
  if (process.platform !== 'win32') {
    return { ok: false, error: '自动安装仅支持 Windows，请手动导入根证书' }
  }
  return new Promise(resolve => {
    execFile(
      'certutil',
      ['-addstore', '-user', 'Root', caCertFile()],
      { windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: String(stderr || error.message || '证书安装失败') })
          return
        }
        resolve({ ok: true })
      },
    )
  })
}

/** 执行系统证书命令；「找不到证书」按已卸载处理 */
function runCommand(command, args) {
  return new Promise(resolve => {
    execFile(command, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true })
        return
      }
      const text = String(stderr || error.message || '').trim()
      if (/0x80070490|找不到|not found|cannot find|unable to find/i.test(text)) {
        resolve({ ok: true, missing: true })
        return
      }
      resolve({ ok: false, error: text || '命令执行失败' })
    })
  })
}

/** 从系统信任区移除根证书（仅 Windows / macOS 支持自动卸载） */
async function uninstall() {
  await ensureCA()
  if (process.platform === 'win32') {
    return runCommand('certutil', ['-delstore', '-user', 'Root', CA_COMMON_NAME])
  }
  if (process.platform === 'darwin') {
    return runCommand('security', ['delete-certificate', '-c', CA_COMMON_NAME])
  }
  return { ok: false, error: '当前平台请手动从系统信任库中删除该证书' }
}

/** 重新生成根证书：旧文件直接替换，系统里已安装的旧证书需要用户手动清理 */
async function regenerate() {
  const before = await info()
  resetCaches()
  try {
    fs.rmSync(caKeyFile(), { force: true })
    fs.rmSync(caCertFile(), { force: true })
  } catch {
    /* 删除失败时 ensureCA 会继续使用旧文件 */
  }
  await ensureCA()
  return { ok: true, oldFingerprint: before.fingerprint, ...(await info()) }
}

module.exports = {
  ensureCA,
  getSecureContext,
  defaultCertificate,
  info,
  certificatePem,
  certificatePath,
  install,
  uninstall,
  regenerate,
}

/** 单元测试专用出口：证书策略与私钥封装是纯逻辑 */
module.exports.__testing = {
  policy: () => ({ caYears: CA_VALID_YEARS, siteDays: SITE_VALID_DAYS }),
  packKey,
  unpackKey,
  keyEncryptionAvailable,
}
