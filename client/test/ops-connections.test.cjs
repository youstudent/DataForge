/**
 * SSH 连接导入/导出的字段归一化测试。
 * 导入的 JSON 来自外部文件，必须过滤缺主机、端口越界等脏数据，
 * 否则会把非法条目写进连接列表，连点一次就产生一次无意义的连接失败。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { normalizeConnection } = require('../electron/ops.cjs').__testing

test('归一化：补齐默认值并去除首尾空白', () => {
  assert.deepEqual(
    normalizeConnection({ host: ' 10.0.0.1 ', user: '  ', name: '', port: '2222', group: ' 生产 ' }),
    {
      name: '10.0.0.1',
      host: '10.0.0.1',
      port: 2222,
      user: 'root',
      group: '生产',
      authType: 'password',
      keyPath: '',
    },
  )
})

test('归一化：端口缺省为 22', () => {
  assert.equal(normalizeConnection({ host: 'example.com' }).port, 22)
  assert.equal(normalizeConnection({ host: 'example.com', port: 0 }).port, 22)
})

test('归一化：缺少主机或端口越界返回 null', () => {
  assert.equal(normalizeConnection({}), null)
  assert.equal(normalizeConnection({ host: '   ' }), null)
  assert.equal(normalizeConnection({ host: 'a.com', port: 70000 }), null)
  assert.equal(normalizeConnection({ host: 'a.com', port: -1 }), null)
  assert.equal(normalizeConnection({ host: 'a.com', port: 22.5 }), null)
})

test('归一化：非对象输入返回 null', () => {
  assert.equal(normalizeConnection(null), null)
  assert.equal(normalizeConnection('a.com'), null)
  assert.equal(normalizeConnection(42), null)
})

test('归一化：不携带登录密码等敏感字段', () => {
  const result = normalizeConnection({ host: 'a.com', password: 'secret', privateKey: 'PEM', passphrase: 'x' })
  assert.deepEqual(Object.keys(result).sort(), ['authType', 'group', 'host', 'keyPath', 'name', 'port', 'user'])
})

test('归一化：保留私钥认证方式与路径', () => {
  const result = normalizeConnection({ host: 'a.com', authType: 'key', keyPath: ' C:/keys/id_ed25519 ' })
  assert.equal(result.authType, 'key')
  assert.equal(result.keyPath, 'C:/keys/id_ed25519')
})
