/**
 * AI 隐私规则：表级屏蔽 + 敏感字段脱敏。
 * 这些断言保证「发给模型的数据」不会带上被屏蔽的表，也不会带上密码/令牌之类的字段值。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  normalizePrivacy,
  isBlockedTable,
  blockedInSql,
  isSensitiveColumn,
  maskRows,
} = require('../electron/ai.cjs').__testing

test('默认开启脱敏、默认不屏蔽任何表', () => {
  const defaults = normalizePrivacy(null)
  assert.equal(defaults.maskSensitive, true)
  assert.deepEqual(defaults.blockedTables, [])
  assert.equal(normalizePrivacy({ maskSensitive: false }).maskSensitive, false)
})

test('屏蔽规则归一化：去空、小写、去重、限长', () => {
  const privacy = normalizePrivacy({
    blockedTables: ['  Users ', 'users', '', 42, 'x'.repeat(200), 'demo.orders'],
  })
  assert.deepEqual(privacy.blockedTables, ['users', '42', 'demo.orders'])
})

test('屏蔽规则数量上限 50 条', () => {
  const list = Array.from({ length: 80 }, (_, index) => `t${index}`)
  assert.equal(normalizePrivacy({ blockedTables: list }).blockedTables.length, 50)
})

test('表名匹配：单表名命中所有库，带库名只命中该库', () => {
  assert.equal(isBlockedTable('demo', 'users', ['users']), true)
  assert.equal(isBlockedTable('other', 'users', ['users']), true)
  assert.equal(isBlockedTable('demo', 'users', ['demo.users']), true)
  assert.equal(isBlockedTable('other', 'users', ['demo.users']), false)
})

test('表名匹配支持通配', () => {
  assert.equal(isBlockedTable('demo', 'order_payment_log', ['*payment*']), true)
  assert.equal(isBlockedTable('demo', 'user_profile', ['user_?rofile']), true)
  assert.equal(isBlockedTable('demo', 'orders', ['*payment*']), false)
  assert.equal(isBlockedTable('demo', 'orders', []), false)
})

test('SQL 里出现被屏蔽的表名就拒绝', () => {
  assert.equal(blockedInSql('select * from users limit 10', ['users']), 'users')
  assert.equal(blockedInSql('SELECT * FROM demo.users', ['demo.users']), 'demo.users')
  assert.equal(blockedInSql('select count(*) from order_payment_log', ['*payment*']), '*payment*')
  assert.equal(blockedInSql('select * from orders', ['users']), '')
  assert.equal(blockedInSql('select 1', []), '')
})

test('敏感字段识别：密码 / 令牌 / 联系方式', () => {
  for (const name of [
    'password', 'user_password', 'pwd', 'api_key', 'access_token', 'client_secret',
    'phone_number', 'mobile', 'email', 'id_card', 'bank_card_no', 'session_id',
    '密码', '手机号', '身份证',
  ]) {
    assert.equal(isSensitiveColumn(name), true, `应识别：${name}`)
  }
  for (const name of ['author', 'status', 'created_at', 'amount', 'name', 'description']) {
    assert.equal(isSensitiveColumn(name), false, `不应识别：${name}`)
  }
})

test('字段注释里写明是密码时同样脱敏', () => {
  assert.equal(isSensitiveColumn({ name: 'col1', comment: '用户密码' }), true)
  assert.equal(isSensitiveColumn({ name: 'col1', comment: '排序号' }), false)
})

test('脱敏只替换敏感列，null 保持 null', () => {
  const columns = [{ name: 'id' }, { name: 'user_password' }, { name: 'email' }, { name: 'status' }]
  const rows = [
    [1, 'p@ss', 'a@b.com', null],
    [2, null, null, 'ok'],
  ]
  // 空值本身不泄露内容，保持 null 让模型仍能区分「没值」与「被遮蔽」
  assert.deepEqual(maskRows(columns, rows, true), [
    [1, '***', '***', null],
    [2, null, null, 'ok'],
  ])
})

test('关闭脱敏时原样返回', () => {
  const columns = [{ name: 'user_password' }]
  const rows = [['p@ss']]
  assert.deepEqual(maskRows(columns, rows, false), [['p@ss']])
})

test('没有敏感列时不复制数据', () => {
  const columns = [{ name: 'id' }]
  const rows = [[1]]
  assert.equal(maskRows(columns, rows, true), rows)
})
