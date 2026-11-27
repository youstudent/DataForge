/**
 * 应用自身页面的地址判断：IPC 信任边界、导航拦截与权限校验都依赖它。
 * 重点是「字符串前缀不能成为绕过手段」以及打包环境的精确匹配。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { isDevUrl, isAppUrl, isAppOrigin, APP_ENTRY } = require('../electron/app-url.cjs')

test('开发环境：只接受 dev server 同源地址', () => {
  for (const url of [
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5173/',
    'http://127.0.0.1:5173/index.html',
    'http://127.0.0.1:5173/?foo=1',
  ]) {
    assert.equal(isDevUrl(url), true, `应放行：${url}`)
  }
})

test('开发环境：域名前缀相似的地址被拒绝', () => {
  for (const url of [
    'http://127.0.0.1:5173.evil.tld/index.html',
    'http://127.0.0.1:51730/',
    'https://127.0.0.1:5173/',
    'https://example.com/',
    'file:///C:/Windows/win.ini',
    '',
  ]) {
    assert.equal(isDevUrl(url), false, `应拒绝：${url}`)
  }
})

test('打包环境：只认 app://dataforge/index.html', () => {
  assert.equal(isAppUrl(APP_ENTRY, true), true)
  for (const url of [
    'app://dataforge/other.html',
    'app://dataforge/',
    'app://evil/index.html',
    'http://127.0.0.1:5173/index.html',
    'file:///C:/Windows/win.ini',
    '',
  ]) {
    assert.equal(isAppUrl(url, true), false, `应拒绝：${url}`)
  }
})

test('权限来源判断：origin 没有路径也要能认出来', () => {
  assert.equal(isAppOrigin('app://dataforge', true), true)
  assert.equal(isAppOrigin('app://dataforge/', true), true)
  assert.equal(isAppOrigin('app://dataforge.evil.tld', true), false)
  assert.equal(isAppOrigin('http://127.0.0.1:5173', false), true)
  assert.equal(isAppOrigin('http://127.0.0.1:5173.evil.tld', false), false)
  assert.equal(isAppOrigin('', false), false)
})
