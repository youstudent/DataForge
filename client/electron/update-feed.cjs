/**
 * 自更新清单解析（纯函数，便于单测）。
 *
 * latest.json 约定：
 * {
 *   "version": "0.2.0",
 *   "notes": "更新说明",
 *   "pubDate": "2026-11-27T10:00:00Z",
 *   "assets": {
 *     "win32": { "url": "https://example.com/DataForge-0.2.0-win-x64.exe", "sha256": "..." },
 *     "darwin": { "url": "https://example.com/DataForge-0.2.0-mac-arm64.dmg", "sha256": "..." },
 *     "linux": { "url": "https://example.com/DataForge-0.2.0-linux-x86_64.AppImage", "sha256": "..." }
 *   }
 * }
 * assets 也可直接写成 { "url": "...", "sha256": "..." } 表示单一平台。
 */
const { checkTarget } = require('./net-policy.cjs')

/** 更新源必须是 https；本机调试允许 http://127.0.0.1 或 localhost */
function checkFeedUrl(raw) {
  const checked = checkTarget(raw)
  if (!checked.ok) return checked
  const url = checked.url
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return { ok: false, error: '更新源必须是 https 地址（本机调试可用 127.0.0.1）' }
  }
  return { ok: true, url }
}

function parseVersion(value) {
  const text = String(value || '').trim().replace(/^v/i, '')
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/.exec(text)
  if (!match) return null
  return {
    parts: [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)],
    pre: String(match[4] || '').replace(/^[-+.]/, ''),
  }
}

/** 比较语义化版本：主版本号逐段比，正式版高于同号预发布版 */
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return 0
  for (let index = 0; index < 3; index += 1) {
    if (a.parts[index] !== b.parts[index]) return a.parts[index] > b.parts[index] ? 1 : -1
  }
  if (a.pre === b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  return a.pre > b.pre ? 1 : -1
}

/** 平台别名：清单里 win / windows / mac 等写法都能识别 */
const PLATFORM_ALIASES = {
  win32: ['win32', 'win', 'windows'],
  darwin: ['darwin', 'mac', 'macos'],
  linux: ['linux', 'appimage'],
}

function assetFor(feed, platform) {
  const assets = feed && feed.assets
  if (!assets || typeof assets !== 'object' || Array.isArray(assets)) return null
  for (const key of PLATFORM_ALIASES[platform] || []) {
    const asset = assets[key]
    if (asset && typeof asset === 'object' && typeof asset.url === 'string') return asset
  }
  if (typeof assets.url === 'string') return assets
  return null
}

/** 只保留文件名部分，避免清单里的路径穿越到更新目录之外 */
function sanitizeFileName(value, fallback = 'update-installer') {
  const base = String(value || '').split(/[\\/]/).pop() || ''
  const cleaned = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().slice(0, 120)
  return cleaned || fallback
}

/**
 * 解析清单并给出当前平台可用的安装包。
 * 不抛异常：所有问题都转成 ok:false / 可展示的 error。
 */
function parseFeed(feed, options = {}) {
  const platform = options.platform || process.platform
  const current = String(options.current || '').trim()
  if (!feed || typeof feed !== 'object') return { ok: false, error: '更新源返回格式不正确' }
  const latest = String(feed.version || '').trim()
  if (!parseVersion(latest)) return { ok: false, error: '更新源缺少合法的 version 字段' }

  const hasUpdate = compareVersions(latest, current) > 0
  const base = {
    ok: true,
    current,
    latest,
    hasUpdate,
    notes: String(feed.notes || '').slice(0, 8000),
    pubDate: String(feed.pubDate || ''),
  }
  if (!hasUpdate) return { ...base, downloadUrl: '', sha256: '', fileName: '' }

  const asset = assetFor(feed, platform)
  if (!asset) {
    return { ...base, downloadUrl: '', sha256: '', fileName: '', error: `更新源没有提供 ${platform} 平台的安装包` }
  }
  const checked = checkFeedUrl(asset.url)
  if (!checked.ok) return { ...base, downloadUrl: '', sha256: '', fileName: '', error: checked.error }

  const sha256 = String(asset.sha256 || '').trim().toLowerCase()
  return {
    ...base,
    downloadUrl: checked.url.href,
    sha256: /^[a-f0-9]{64}$/.test(sha256) ? sha256 : '',
    fileName: sanitizeFileName(asset.fileName || checked.url.pathname.split('/').pop(), `DataForge-${latest}-${platform}`),
  }
}

module.exports = {
  checkFeedUrl,
  compareVersions,
  parseFeed,
  parseVersion,
  sanitizeFileName,
}
