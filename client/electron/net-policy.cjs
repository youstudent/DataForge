/**
 * 出站请求目标校验：接口调试（http.cjs）与压测（loadtest.cjs）共用。
 *
 * 目的不是限制正常开发调试，而是避免「渲染层被注入后把应用当成内网跳板」：
 * 只允许 http/https，并拦截云厂商元数据地址与链路本地地址这类高价值目标。
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/** 常见云厂商元数据主机名（含腾讯云、AWS、GCP、阿里云） */
const BLOCKED_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.tencentyun.com',
  'instance-data',
  'instance-data.ec2.internal',
])

/** 元数据服务的固定 IPv4 地址 */
const BLOCKED_IPV4 = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
])

function stripBrackets(hostname) {
  const text = String(hostname || '').trim().toLowerCase()
  return text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
}

function isIPv4(value) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value)
    && value.split('.').every(part => Number(part) >= 0 && Number(part) <= 255)
}

/** 169.254.0.0/16：链路本地，云厂商元数据都落在这个段 */
function isLinkLocalIPv4(value) {
  if (!isIPv4(value)) return false
  const [first, second] = value.split('.').map(Number)
  return first === 169 && second === 254
}

/** fe80::/10 链路本地与 fd00:ec2::254（AWS IPv6 元数据） */
function isBlockedIPv6(value) {
  const text = value.toLowerCase()
  if (text === 'fd00:ec2::254') return true
  return /^fe[89ab][0-9a-f]:/.test(text)
}

function blockedReason(hostname) {
  const host = stripBrackets(hostname).replace(/\.$/, '')
  if (!host) return '目标地址缺少主机名'
  if (BLOCKED_HOSTNAMES.has(host)) return `禁止访问元数据服务（${host}）`
  if (BLOCKED_IPV4.has(host) || isLinkLocalIPv4(host) || isBlockedIPv6(host)) {
    return `禁止访问链路本地/元数据地址（${host}）`
  }
  return ''
}

/**
 * 校验目标地址。
 * @returns {{ ok: true, url: URL } | { ok: false, error: string }}
 */
function checkTarget(rawUrl) {
  const text = String(rawUrl || '').trim()
  if (!text) return { ok: false, error: '请求地址不能为空' }

  let url
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: 'URL 格式不正确，请以 http:// 或 https:// 开头' }
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return { ok: false, error: '仅支持 http / https 协议' }
  }

  const reason = blockedReason(url.hostname)
  if (reason) return { ok: false, error: reason }

  return { ok: true, url }
}

module.exports = { checkTarget, blockedReason, isLinkLocalIPv4, isBlockedIPv6 }
