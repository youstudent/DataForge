/**
 * 落盘凭据加密：接口调试保存的 Bearer/Basic 凭据与认证类请求头不再明文入库。
 * 纯 node 环境下 safeStorage 不可用，这里主要回归「哪些字段算凭据」与「失败时不丢数据」。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { isSecretName, seal, open, sealRows, openRows, available } = require('../electron/secret-box.cjs')

test('认证类字段被识别为凭据', () => {
  for (const name of [
    'Authorization',
    'authorization',
    'Cookie',
    'X-Api-Key',
    'x-api_key',
    'access_token',
    'client-secret',
    'X-Signature',
    'password',
  ]) {
    assert.equal(isSecretName(name), true, `应识别：${name}`)
  }
})

test('普通字段不被误伤', () => {
  for (const name of ['Content-Type', 'Accept', 'X-Trace-Id', 'page', 'q', '']) {
    assert.equal(isSecretName(name), false, `不应识别：${name}`)
  }
})

test('加密不可用时保持明文，避免把用户数据弄丢', async () => {
  if (await available()) return // Electron 内运行时由 verify:electron 覆盖
  assert.equal(await seal('token-123'), 'token-123')
  assert.equal(await seal(''), '')
  // 别的机器加密过的值在本机解不开：按空值处理，不会把密文当 token 发出去
  assert.equal(await open('enc:v1:AAAA'), '')
  assert.equal(await open('plain-token'), 'plain-token')
})

test('行列表：只在名字像凭据的行上做加解密，结构保持不变', async () => {
  const rows = [
    { enabled: true, key: 'Accept', value: 'application/json', desc: '' },
    { enabled: true, key: 'Authorization', value: 'Bearer abc', desc: '登录态' },
  ]
  const sealed = await sealRows(rows)
  assert.equal(sealed.length, 2)
  assert.equal(sealed[0].value, 'application/json')
  assert.equal(sealed[1].desc, '登录态')
  const opened = await openRows(rows)
  assert.equal(opened[0].value, 'application/json')
  assert.equal(opened[1].value, 'Bearer abc')
})
