/**
 * 本地路径白名单：只有经原生对话框选中的私钥 / SQLite 文件，渲染层才能按路径引用。
 * 这些断言保证「渲染层被注入后不能拿任意路径去读本地文件」。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const grants = require('../electron/path-grants.cjs')

const storeFile = path.join(os.tmpdir(), `dataforge-path-grants-${process.pid}.json`)
grants.__testing.useFile(storeFile)
try { fs.unlinkSync(storeFile) } catch { /* 首次运行没有文件 */ }

const sample = path.join(os.tmpdir(), 'sample.db')

test('未授权的路径一律拒绝', () => {
  assert.equal(grants.allowed(sample, 'sqlite'), false)
  assert.equal(grants.allowed('C:\\Windows\\win.ini', 'sshKey'), false)
  assert.equal(grants.allowed('', 'sqlite'), false)
})

test('对话框登记后允许，且类别之间互不影响', () => {
  grants.grant(sample, 'sqlite')
  assert.equal(grants.allowed(sample, 'sqlite'), true)
  // 同一路径换类别不算授权：SQLite 白名单不能被当成私钥授权
  assert.equal(grants.allowed(sample, 'sshKey'), false)
})

test('相对路径与等价写法归一化到同一项', () => {
  grants.grant(path.join(os.tmpdir(), 'other.db'), 'sqlite')
  const target = path.join(os.tmpdir(), 'other.db')
  assert.equal(grants.allowed(`  ${target}  `, 'sqlite'), true)
  assert.equal(grants.allowed(target.toUpperCase(), 'sqlite'), process.platform === 'win32')
})

test('白名单跨进程重启仍然有效（落盘 + 重新加载）', () => {
  grants.__testing.reset()
  assert.equal(grants.allowed(sample, 'sqlite'), true)
  const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.ok(Array.isArray(saved.sqlite) && saved.sqlite.length >= 1)
})

test('未知类别既不授权也不登记', () => {
  assert.equal(grants.allowed(sample, 'anything'), false)
  assert.throws(() => grants.grant(sample, 'anything'))
})
