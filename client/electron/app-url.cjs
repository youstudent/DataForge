/**
 * 「应用自身页面」的地址判断，被三处信任边界共用：
 * - IPC：只接受应用页面发起的请求；
 * - 导航：拦截跳到站外的导航与重定向；
 * - 权限：只给应用页面放行剪贴板读写。
 *
 * 独立成模块（不依赖 electron）是为了能单独回归：
 * 字符串前缀判断曾经让 `http://127.0.0.1:5173.evil.tld` 蒙混过关。
 */

const DEV_URL = 'http://127.0.0.1:5173'
const APP_SCHEME = 'app'
const APP_HOST = 'dataforge'
const APP_ENTRY = `${APP_SCHEME}://${APP_HOST}/index.html`

/** 开发服务器地址：只接受与 DEV_URL 同源的前缀（后面必须是 / ? # 或结束） */
function isDevUrl(raw) {
  const url = String(raw || '')
  if (!url.startsWith(DEV_URL)) return false
  const next = url.charAt(DEV_URL.length)
  return next === '' || next === '/' || next === '?' || next === '#'
}

/** 是否为应用自身页面：开发环境是 dev server，打包环境是 app:// 入口页 */
function isAppUrl(raw, packaged) {
  const url = String(raw || '')
  if (!url) return false
  if (!packaged) return isDevUrl(url)
  try {
    const parsed = new URL(url)
    return parsed.protocol === `${APP_SCHEME}:`
      && parsed.host === APP_HOST
      && parsed.pathname === '/index.html'
  } catch {
    return false
  }
}

/** 来源判断：权限校验传进来的可能是 origin（没有路径）而不是完整页面地址 */
function isAppOrigin(raw, packaged) {
  const text = String(raw || '')
  if (!text) return false
  if (!packaged) return isDevUrl(text)
  try {
    const parsed = new URL(text)
    return parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST
  } catch {
    return false
  }
}

module.exports = {
  DEV_URL,
  APP_SCHEME,
  APP_HOST,
  APP_ENTRY,
  isDevUrl,
  isAppUrl,
  isAppOrigin,
}
