/**
 * 操作审计存储测试：SQLite 落库、脱敏、筛选、分页、保留策略。
 * 用 node:sqlite 在临时目录建库，不触碰真实 userData。
 */
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const audit = require('../electron/audit.cjs')
const { openAt, redact, escapeCsv, toCsv } = audit.__testing

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-audit-'))
const file = path.join(dir, 'audit.db')
const db = openAt(file)

after(() => {
  audit.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

function write(connectionId, extra = {}) {
  return audit.record({
    connectionId,
    connectionName: 'prod-01',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    category: 'command',
    action: 'exec',
    detail: 'ls -la',
    result: 'ok',
    source: 'terminal',
    ...extra,
  })
}

test('脱敏：密码、token、URL 凭据与密钥前缀', () => {
  assert.equal(redact('mysql -uroot --password=Secr3t -e "select 1"').includes('Secr3t'), false)
  assert.ok(redact('mysql -uroot --password=Secr3t').includes('***'))
  assert.ok(redact('mysql -uroot -pSecr3t').includes('-p***'))
  assert.equal(redact('curl -H "Authorization: Bearer abc123"').includes('abc123'), false)
  assert.equal(redact('git clone https://user:pass@github.com/a/b').includes('pass'), false)
  assert.equal(redact('export AKIAIOSFODNN7EXAMPLE').includes('AKIAIOSFODNN7EXAMPLE'), false)
  // 端口参数不能被误伤
  assert.equal(redact('ssh -p 2222 root@host'), 'ssh -p 2222 root@host')
  assert.equal(redact('ls --path=/usr/bin'), 'ls --path=/usr/bin')
})

test('写入与查询：字段映射与倒序排列', () => {
  write('conn-order', { detail: 'first' })
  write('conn-order', { detail: 'second' })
  const result = audit.query({ connectionId: 'conn-order' })
  assert.equal(result.ok, true)
  assert.equal(result.total, 2)
  // 最新一条在前
  assert.equal(result.rows[0].detail, 'second')
  assert.equal(result.rows[0].connectionName, 'prod-01')
  assert.equal(result.rows[0].username, 'root')
  assert.equal(result.rows[0].port, 22)
  assert.equal(result.rows[0].result, 'ok')
  assert.ok(result.rows[0].createdAt > 0)
})

test('写入时自动脱敏并截断超长详情', () => {
  write('conn-redact', { detail: 'sshpass -pHunter2 ssh root@host' })
  const row = audit.query({ connectionId: 'conn-redact' }).rows[0]
  assert.equal(row.detail.includes('Hunter2'), false)

  write('conn-redact', { detail: 'x'.repeat(5000) })
  const long = audit.query({ connectionId: 'conn-redact' }).rows[0]
  assert.equal(long.detail.length, 4000)
})

test('筛选：类别、结果与凭据类事件', () => {
  write('conn-filter', { category: 'sftp', action: 'delete', result: 'canceled', detail: '/tmp/a.log' })
  write('conn-filter', { category: 'session', action: 'connect', result: 'failed', detail: '认证失败' })

  const sftp = audit.query({ connectionId: 'conn-filter', category: 'sftp' })
  assert.equal(sftp.total, 1)
  assert.equal(sftp.rows[0].action, 'delete')
  assert.equal(sftp.rows[0].result, 'canceled')

  const failed = audit.query({ connectionId: 'conn-filter', result: 'failed' })
  assert.equal(failed.total, 1)

  // 非法类别直接忽略，不抛错
  const bogus = audit.query({ connectionId: 'conn-filter', category: 'unknown' })
  assert.equal(bogus.total, 2)
})

test('关键字：LIKE 通配符按字面量匹配', () => {
  write('conn-like', { detail: 'echo 100% done' })
  write('conn-like', { detail: 'echo plain' })

  const percent = audit.query({ connectionId: 'conn-like', keyword: '%' })
  assert.equal(percent.total, 1)
  assert.equal(percent.rows[0].detail, 'echo 100% done')

  const underline = audit.query({ connectionId: 'conn-like', keyword: '_' })
  assert.equal(underline.total, 0)

  const plain = audit.query({ connectionId: 'conn-like', keyword: 'plain' })
  assert.equal(plain.total, 1)
})

test('分页：limit 与 offset', () => {
  for (let index = 0; index < 5; index += 1) write('conn-page', { detail: `cmd-${index}` })
  const first = audit.query({ connectionId: 'conn-page', limit: 2, offset: 0 })
  const second = audit.query({ connectionId: 'conn-page', limit: 2, offset: 2 })
  assert.equal(first.total, 5)
  assert.equal(first.rows.length, 2)
  assert.equal(second.rows.length, 2)
  assert.equal(first.rows[0].detail, 'cmd-4')
  assert.equal(second.rows[0].detail, 'cmd-2')
})

test('保留策略：prune 只删除过期记录', () => {
  write('conn-keep', { detail: 'fresh' })
  db.prepare(
    `INSERT INTO audit_events
      (created_at, connection_id, connection_name, host, port, username, session_id, category, action, detail, result, source)
     VALUES (?, ?, '', '', 0, '', '', 'command', 'exec', 'expired', 'ok', 'system')`,
  ).run(Date.now() - 10 * 86400000, 'conn-expired')

  assert.equal(audit.query({ connectionId: 'conn-expired' }).total, 1)
  const result = audit.prune(5)
  assert.equal(result.ok, true)
  assert.ok(result.removed >= 1)
  assert.equal(audit.query({ connectionId: 'conn-expired' }).total, 0)
  assert.equal(audit.query({ connectionId: 'conn-keep' }).total, 1)
})

test('CSV：表头、中文标签与公式注入中和', () => {
  const rows = [{
    createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    connectionName: 'prod-01',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    category: 'command',
    action: 'exec',
    detail: '=cmd|calc',
    result: 'ok',
    source: 'terminal',
  }]
  const csv = toCsv(rows)
  assert.ok(csv.startsWith('"时间","连接","主机"'))
  assert.ok(csv.includes('"执行命令"'))
  // 以 = 开头的单元格必须加前导单引号，避免 Excel 当公式执行
  assert.ok(csv.includes('"\'=cmd|calc"'))
  assert.ok(csv.includes('"成功"'))
  assert.equal(escapeCsv('a"b'), '"a""b"')
})

test('清空：删掉全部记录', () => {
  const result = audit.clear()
  assert.equal(result.ok, true)
  assert.equal(audit.query({}).total, 0)
})
