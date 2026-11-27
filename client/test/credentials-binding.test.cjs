/**
 * 凭据与目标主机绑定：已保存的密码只能在保存时的同一 host/port/user 上复用。
 * 这些断言保证「渲染层被注入后把 payload 的 host 改成攻击者服务器」拿不到用户的密码。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  normalizeTarget,
  sameTarget,
  matchBinding,
} = require('../electron/credentials.cjs')

test('绑定目标归一化：主机小写、端口补默认值', () => {
  assert.deepEqual(
    normalizeTarget({ host: ' DB.Example.COM ', port: 3307, user: 'root' }, 'db'),
    { host: 'db.example.com', port: 3307, user: 'root' },
  )
  assert.deepEqual(normalizeTarget({ host: '10.0.0.5' }, 'db'), { host: '10.0.0.5', port: 3306, user: '' })
  assert.deepEqual(normalizeTarget({ host: '10.0.0.5' }, 'ssh'), { host: '10.0.0.5', port: 22, user: '' })
})

test('绑定目标归一化：缺主机或端口非法时不可绑定', () => {
  for (const raw of [null, undefined, {}, { host: '' }, { host: '   ' }, { host: 'a', port: -1 }, { host: 'a', port: 70000 }]) {
    assert.equal(normalizeTarget(raw, 'db'), null, `应拒绝：${JSON.stringify(raw)}`)
  }
  // 端口 0 与连接实现一致：回落默认端口（MySQL 3306 / SSH 22）
  assert.equal(normalizeTarget({ host: 'a', port: 0 }, 'db').port, 3306)
  assert.equal(normalizeTarget({ host: 'a', port: 0 }, 'ssh').port, 22)
})

test('目标比较包含主机、端口与用户名', () => {
  const bound = { host: 'db.example.com', port: 3306, user: 'root' }
  assert.equal(sameTarget(bound, { ...bound }), true)
  assert.equal(sameTarget(bound, { ...bound, host: 'evil.example.com' }), false)
  assert.equal(sameTarget(bound, { ...bound, port: 3307 }), false)
  assert.equal(sameTarget(bound, { ...bound, user: 'admin' }), false)
  assert.equal(sameTarget(bound, null), false)
})

test('目标一致才放行', () => {
  const bound = { host: 'db.example.com', port: 3306, user: 'root' }
  assert.equal(matchBinding('cipher', bound, { ...bound }, 'db').ok, true)
})

test('换成攻击者主机时拒绝复用密码', () => {
  const bound = { host: 'db.example.com', port: 3306, user: 'root' }
  const result = matchBinding('cipher', bound, { host: 'attacker.example.com', port: 3306, user: 'root' }, 'db')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'mismatch')
  assert.match(result.error, /请重新输入密码/)
})

test('端口或用户名不同同样拒绝', () => {
  const bound = { host: 'db.example.com', port: 3306, user: 'root' }
  assert.equal(matchBinding('cipher', bound, { host: 'db.example.com', port: 13306, user: 'root' }, 'db').code, 'mismatch')
  assert.equal(matchBinding('cipher', bound, { host: 'db.example.com', port: 3306, user: 'admin' }, 'db').code, 'mismatch')
})

test('没有保存密码时返回 missing，交给服务器判断', () => {
  const result = matchBinding('', { host: 'a', port: 3306, user: 'root' }, { host: 'a', port: 3306, user: 'root' }, 'db')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'missing')
})

test('升级前没有绑定信息的密码需要重新输入', () => {
  const result = matchBinding('cipher', null, { host: 'a', port: 3306, user: 'root' }, 'db')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'rebind')
})

test('缺少目标信息时拒绝，不允许「无目标」复用', () => {
  for (const target of [null, undefined, {}, { host: '' }]) {
    const result = matchBinding('cipher', { host: 'a', port: 3306, user: 'root' }, target, 'db')
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(target)}`)
    assert.equal(result.code, 'rebind')
  }
})
