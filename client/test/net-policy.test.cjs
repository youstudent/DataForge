/**
 * 出站目标的准入策略：接口调试与压测共用。
 * 这些断言保证「渲染层被注入后不能把应用当成内网/元数据跳板」。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { checkTarget, isLinkLocalIPv4, isBlockedIPv6 } = require('../electron/net-policy.cjs')
const loadtest = require('../electron/loadtest.cjs')

test('放行正常开发地址', () => {
  for (const url of [
    'https://api.example.com/v1/users',
    'http://127.0.0.1:3000/health',
    'http://localhost:8080',
    'http://192.168.1.20:9000',
    'http://10.0.4.12:3306',
    'https://example.com:8443/path?q=1',
  ]) {
    assert.equal(checkTarget(url).ok, true, `应放行：${url}`)
  }
})

test('拒绝非 HTTP 协议与空地址', () => {
  for (const url of ['file:///etc/passwd', 'ftp://example.com/a', 'javascript:alert(1)', 'data:text/plain,hi', '']) {
    const result = checkTarget(url)
    assert.equal(result.ok, false, `应拒绝：${url}`)
    assert.ok(result.error)
  }
})

test('拒绝云厂商元数据地址（SSRF 的关键目标）', () => {
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.tencentyun.com/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://169.254.169.254.:80/',
  ]) {
    const result = checkTarget(url)
    assert.equal(result.ok, false, `应拒绝：${url}`)
    assert.match(result.error, /禁止访问/)
  }
})

test('链路本地地址判定边界', () => {
  assert.equal(isLinkLocalIPv4('169.254.169.254'), true)
  assert.equal(isLinkLocalIPv4('169.254.0.1'), true)
  assert.equal(isLinkLocalIPv4('169.253.1.1'), false)
  assert.equal(isLinkLocalIPv4('10.0.0.1'), false)
  assert.equal(isLinkLocalIPv4('192.168.1.1'), false)
  assert.equal(isLinkLocalIPv4('not-an-ip'), false)

  assert.equal(isBlockedIPv6('fe80::1'), true)
  assert.equal(isBlockedIPv6('fd00:ec2::254'), true)
  assert.equal(isBlockedIPv6('2001:db8::1'), false)
})

test('压测计划摘要：目标、模式与并发', () => {
  const count = loadtest.preview({ url: 'https://example.com/api', method: 'post', mode: 'count', total: 500, concurrency: 20 })
  assert.equal(count.ok, true)
  assert.equal(count.method, 'POST')
  assert.match(count.summary, /20 并发/)
  assert.match(count.summary, /500 次请求/)

  const duration = loadtest.preview({ url: 'https://example.com/api', mode: 'duration', duration: 30, concurrency: 5 })
  assert.equal(duration.ok, true)
  assert.match(duration.summary, /持续 30 秒/)

  // 目标校验与接口调试一致
  assert.equal(loadtest.preview({ url: 'http://169.254.169.254/' }).ok, false)
  assert.equal(loadtest.preview({ url: 'file:///etc/passwd' }).ok, false)
  assert.equal(loadtest.preview({ url: '' }).ok, false)

  // 参数越界时按上限收敛，确认框里展示的也是收敛后的值
  const clamped = loadtest.preview({ url: 'https://example.com', mode: 'count', total: 999999, concurrency: 9999 })
  assert.equal(clamped.ok, true)
  assert.match(clamped.summary, /200 并发/)
})

test('压测跳转逐跳校验：不允许跳到元数据或非 HTTP 地址', () => {
  const { nextHop } = loadtest.__testing
  const from = new URL('https://api.example.com/v1/items')

  const sameSite = nextHop(from, '/v1/others')
  assert.equal(sameSite.ok, true)
  assert.equal(sameSite.url.toString(), 'https://api.example.com/v1/others')

  const absolute = nextHop(from, 'https://cdn.example.com/a')
  assert.equal(absolute.ok, true)

  // 先跳到元数据地址再读响应，是接口调试里明确要拦的路径
  for (const location of [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[fe80::1]/',
    'file:///etc/passwd',
  ]) {
    const result = nextHop(from, location)
    assert.equal(result.ok, false, `应拒绝跳转到：${location}`)
    assert.match(result.error, /被拒绝/)
  }

  assert.equal(nextHop(from, 'http://').ok, false)
})
