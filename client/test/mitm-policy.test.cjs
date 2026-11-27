/**
 * 抓包证书策略测试：有效期上限、私钥封装格式与旧文件迁移。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { policy, packKey, unpackKey } = require('../electron/mitm.cjs').__testing

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----\n'

test('证书有效期：根证书不超过 2 年，站点证书不超过 1 年', () => {
  const { caYears, siteDays } = policy()
  assert.ok(caYears <= 2, `根证书有效期过长：${caYears} 年`)
  assert.ok(siteDays <= 365, `站点证书有效期过长：${siteDays} 天`)
  assert.ok(siteDays < caYears * 365, '站点证书不应长于根证书')
})

test('私钥封装：可往返读取', async () => {
  const packed = await packKey(PEM)
  const data = JSON.parse(packed)
  assert.equal(data.version, 2)
  // Node 环境没有 safeStorage，走明文降级分支
  assert.equal(typeof data.encrypted, 'boolean')
  const restored = await unpackKey(packed)
  assert.equal(restored.pem, PEM)
  assert.equal(restored.legacyPlain, false)
})

test('旧版明文 PEM 私钥可读，并标记为待迁移', async () => {
  const restored = await unpackKey(PEM)
  assert.equal(restored.pem, PEM)
  assert.equal(restored.legacyPlain, true)
})

test('损坏的私钥文件直接报错，不返回空密钥', async () => {
  await assert.rejects(() => unpackKey('{}'), /格式不正确/)
  await assert.rejects(() => unpackKey('{"version":2}'), /格式不正确/)
})
