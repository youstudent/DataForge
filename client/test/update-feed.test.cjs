/**
 * 自更新清单解析单测：版本比较、更新源协议约束、平台安装包选择与文件名清洗。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  checkFeedUrl,
  compareVersions,
  parseFeed,
  sanitizeFileName,
} = require('../electron/update-feed.cjs')

test('版本比较：按主次修订号比较，支持 v 前缀', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('v1.2.0', '1.1.9'), 1)
  assert.equal(compareVersions('1.0.1', '1.0.2'), -1)
  assert.equal(compareVersions('2.0', '2.0.0'), 0)
  // 正式版高于同号预发布版
  assert.equal(compareVersions('2.0.0', '2.0.0-beta.1'), 1)
  assert.equal(compareVersions('2.0.0-beta.1', '2.0.0'), -1)
})

test('更新源：只接受 https，本机回环允许 http，元数据地址拒绝', () => {
  assert.equal(checkFeedUrl('https://updates.example.com/latest.json').ok, true)
  assert.equal(checkFeedUrl('http://updates.example.com/latest.json').ok, false)
  assert.equal(checkFeedUrl('http://127.0.0.1:8080/latest.json').ok, true)
  assert.equal(checkFeedUrl('file:///tmp/latest.json').ok, false)
  assert.equal(checkFeedUrl('https://169.254.169.254/latest.json').ok, false)
  assert.equal(checkFeedUrl('').ok, false)
})

test('清单解析：有更新时选出当前平台安装包并回填校验值', () => {
  const feed = {
    version: '0.3.0',
    notes: '修复若干问题',
    pubDate: '2026-11-27T10:00:00Z',
    assets: {
      win32: { url: 'https://dl.example.com/DataForge-0.3.0-win.exe', sha256: 'a'.repeat(64) },
      darwin: { url: 'https://dl.example.com/DataForge-0.3.0.dmg', sha256: 'b'.repeat(64) },
    },
  }
  const win = parseFeed(feed, { platform: 'win32', current: '0.2.0' })
  assert.equal(win.ok, true)
  assert.equal(win.hasUpdate, true)
  assert.equal(win.latest, '0.3.0')
  assert.equal(win.downloadUrl, 'https://dl.example.com/DataForge-0.3.0-win.exe')
  assert.equal(win.fileName, 'DataForge-0.3.0-win.exe')
  assert.equal(win.sha256, 'a'.repeat(64))

  const mac = parseFeed(feed, { platform: 'darwin', current: '0.2.0' })
  assert.equal(mac.downloadUrl, 'https://dl.example.com/DataForge-0.3.0.dmg')
})

test('清单解析：已是最新时不返回下载信息', () => {
  const result = parseFeed({ version: '0.2.0', assets: { win32: { url: 'https://dl.example.com/a.exe' } } }, {
    platform: 'win32',
    current: '0.2.0',
  })
  assert.equal(result.ok, true)
  assert.equal(result.hasUpdate, false)
  assert.equal(result.downloadUrl, '')
})

test('清单解析：缺平台安装包、缺版本号、安装包地址不安全时给出可展示错误', () => {
  const newer = { version: '9.9.9', assets: {} }
  const missing = parseFeed(newer, { platform: 'linux', current: '0.1.0' })
  assert.equal(missing.ok, true)
  assert.equal(missing.hasUpdate, true)
  assert.match(missing.error, /linux/)

  assert.equal(parseFeed({ assets: {} }, { platform: 'win32', current: '0.1.0' }).ok, false)
  assert.equal(parseFeed(null, {}).ok, false)

  const unsafe = parseFeed({
    version: '9.9.9',
    assets: { win32: { url: 'http://evil.example.com/a.exe' } },
  }, { platform: 'win32', current: '0.1.0' })
  assert.equal(unsafe.ok, true)
  assert.equal(unsafe.downloadUrl, '')
  assert.match(unsafe.error, /https/)

  // 非法 sha256 不参与强校验，避免把所有人挡在更新之外
  const badHash = parseFeed({
    version: '9.9.9',
    assets: { win32: { url: 'https://dl.example.com/a.exe', sha256: 'not-a-hash' } },
  }, { platform: 'win32', current: '0.1.0' })
  assert.equal(badHash.sha256, '')
})

test('文件名清洗：去掉路径与非法字符，保留扩展名', () => {
  assert.equal(sanitizeFileName('../../evil.exe'), 'evil.exe')
  assert.equal(sanitizeFileName('DataForge:0.2.0?.exe'), 'DataForge-0.2.0-.exe')
  assert.equal(sanitizeFileName('', 'fallback.exe'), 'fallback.exe')
})
