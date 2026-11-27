/**
 * known_hosts 解析测试：明文 / hashed / 通配符 / 端口写法 / 注释与 @revoked。
 * 这块逻辑直接决定 SSH 是否接受一台主机的公钥，误判的后果是中间人攻击。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const {
  parseKnownHosts, hostNames, keyTypeOf, fingerprintOf, fieldMatches, splitLine,
} = require('../electron/ssh-host-key.cjs').__testing

/** 构造一个 SSH 公钥 blob：4 字节长度 + 类型 + 负载 */
function keyBlob(type = 'ssh-ed25519', payload = 'AAAA') {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(typeBuffer.length, 0)
  return Buffer.concat([length, typeBuffer, Buffer.from(payload, 'ascii')])
}

/** 生成 OpenSSH 的 |1|salt|hash 形式 */
function hashedEntry(name, key) {
  const salt = crypto.randomBytes(20)
  const digest = crypto.createHmac('sha1', salt).update(name).digest()
  return `|1|${salt.toString('base64')}|${digest.toString('base64')} ssh-ed25519 ${key}`
}

test('主机名写法：默认端口与自定义端口', () => {
  assert.deepEqual(hostNames('example.com', 22), ['example.com'])
  assert.deepEqual(hostNames('example.com', 2222), ['example.com', '[example.com]:2222'])
  assert.deepEqual(hostNames(' example.com ', 0), ['example.com'])
})

test('密钥类型与指纹格式', () => {
  const blob = keyBlob('ssh-ed25519')
  assert.equal(keyTypeOf(blob), 'ssh-ed25519')
  assert.equal(keyTypeOf(Buffer.from('ab')), '')
  assert.match(fingerprintOf(blob), /^SHA256:[A-Za-z0-9+/]+$/)
  assert.equal(fingerprintOf(blob).endsWith('='), false)
})

test('明文条目：匹配主机、端口与逗号列表', () => {
  const key = keyBlob().toString('base64')
  const content = [
    '# 注释行',
    '',
    `example.com ssh-ed25519 ${key}`,
    `[example.com]:2222 ssh-ed25519 ${key}`,
    `a.test,b.test ssh-ed25519 ${key}`,
  ].join('\n')

  assert.deepEqual([...parseKnownHosts(content, 'example.com', 22)], [key])
  assert.deepEqual([...parseKnownHosts(content, 'example.com', 2222)], [key])
  assert.deepEqual([...parseKnownHosts(content, 'b.test', 22)], [key])
  assert.deepEqual([...parseKnownHosts(content, 'other.test', 22)], [])
})

test('通配符与否定前缀', () => {
  const key = keyBlob().toString('base64')
  const wildcard = `*.example.com ssh-ed25519 ${key}`
  const withNegation = `!bad.example.com,ok.example.com ssh-ed25519 ${key}`

  assert.deepEqual([...parseKnownHosts(wildcard, 'api.example.com', 22)], [key])
  // 否定项命中时整行不生效，正向规则也不再套用
  assert.deepEqual([...parseKnownHosts(withNegation, 'ok.example.com', 22)], [key])
  assert.deepEqual([...parseKnownHosts(withNegation, 'bad.example.com', 22)], [])
  // 单独一条通配符仍会匹配 bad（与 OpenSSH 行为一致）
  assert.deepEqual([...parseKnownHosts(wildcard, 'bad.example.com', 22)], [key])
})

test('hashed 条目：只对哈希命中的主机返回公钥', () => {
  const key = keyBlob().toString('base64')
  const content = hashedEntry('[secret.example.com]:2222', key)

  assert.deepEqual([...parseKnownHosts(content, 'secret.example.com', 2222)], [key])
  assert.deepEqual([...parseKnownHosts(content, 'secret.example.com', 22)], [])
  assert.deepEqual([...parseKnownHosts(content, 'other.example.com', 2222)], [])
})

test('@revoked 与格式异常的行必须被忽略', () => {
  const key = keyBlob().toString('base64')
  const content = [
    `@revoked example.com ssh-ed25519 ${key}`,
    `example.com ssh-ed25519`,
    'example.com',
    `example.com ssh-ed25519 ${key}`,
  ].join('\n')

  // 只剩最后一条合法记录（@revoked 不能当成可信主机密钥）
  assert.deepEqual([...parseKnownHosts(content, 'example.com', 22)], [key])
})

test('空内容与损坏的 hashed 条目不会抛错', () => {
  assert.deepEqual([...parseKnownHosts('', 'example.com', 22)], [])
  assert.deepEqual([...parseKnownHosts(null, 'example.com', 22)], [])
  assert.deepEqual([...parseKnownHosts('|1|| ssh-ed25519 AAAA', 'example.com', 22)], [])
})

test('fieldMatches：删除记录时的匹配口径与解析一致', () => {
  const names = hostNames('example.com', 2222)
  assert.equal(fieldMatches('example.com', names), true)
  assert.equal(fieldMatches('[example.com]:2222', names), true)
  assert.equal(fieldMatches('[example.com]:22', names), false)
  // OpenSSH 的通配符不匹配裸域名，只匹配带子域的主机
  assert.equal(fieldMatches('*.example.com', names), false)
  assert.equal(fieldMatches('*.example.com', hostNames('api.example.com', 22)), true)
  // 否定项命中时整行不匹配，删除时也不能误删别的记录
  assert.equal(fieldMatches('!example.com,*.example.com', names), false)
  assert.equal(fieldMatches('', names), false)
})

test('fieldMatches：hashed 条目按哈希命中判定', () => {
  const key = keyBlob().toString('base64')
  const field = hashedEntry('example.com', key).split(' ')[0]
  assert.equal(fieldMatches(field, hostNames('example.com', 22)), true)
  assert.equal(fieldMatches(field, hostNames('other.com', 22)), false)
})

test('splitLine：识别标记与字段，拒绝畸形行', () => {
  assert.equal(splitLine('# 注释'), null)
  assert.equal(splitLine('example.com ssh-ed25519'), null)
  assert.equal(splitLine('@unknown example.com ssh-ed25519 AAAA'), null)

  const revoked = splitLine('@revoked example.com ssh-ed25519 AAAA')
  assert.equal(revoked.marker, '@revoked')
  assert.equal(revoked.field, 'example.com')
  assert.equal(revoked.type, 'ssh-ed25519')
  assert.equal(revoked.data, 'AAAA')

  const plain = splitLine('example.com ssh-ed25519 AAAA')
  assert.equal(plain.marker, '')
  assert.equal(plain.field, 'example.com')
})
