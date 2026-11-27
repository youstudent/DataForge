/**
 * CSV 相关测试：导出转义（公式注入）、导入解析、文件访问令牌。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { neutralize, escapeCsv } = require('../electron/export.cjs').__testing
const {
  readRows, previewByToken, normalizeDelimiter, grantFile, resolveGrant, releaseGrant,
} = require('../electron/csv.cjs')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-csv-test-'))
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))

function tempFile(name, content) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, content, 'utf8')
  return file
}

async function parse(content, delimiter) {
  const file = tempFile('case-' + Math.random().toString(36).slice(2) + '.csv', content)
  const rows = []
  for await (const row of readRows(file, delimiter)) rows.push(row)
  return rows
}

test('导出：公式注入前缀被中和', () => {
  assert.equal(neutralize('=1+1'), "'=1+1")
  assert.equal(neutralize('+1+1'), "'+1+1")
  assert.equal(neutralize('-1+1'), "'-1+1")
  assert.equal(neutralize('@SUM(A1)'), "'@SUM(A1)")
  assert.equal(neutralize('\tabc'), "'\tabc")
  assert.equal(neutralize('\rabc'), "'\rabc")
  // 纯数字保持原样，避免负数和正数被当成文本
  assert.equal(neutralize('-5'), '-5')
  assert.equal(neutralize('+5'), '+5')
  assert.equal(neutralize('-5.25'), '-5.25')
  assert.equal(neutralize('1e10'), '1e10')
  // 中文、空值、普通文本
  assert.equal(neutralize('普通文本'), '普通文本')
  assert.equal(neutralize(''), '')
})

test('导出：单元格引号转义与空值', () => {
  assert.equal(escapeCsv('a"b'), '"a""b"')
  assert.equal(escapeCsv('line1\nline2'), '"line1\nline2"')
  assert.equal(escapeCsv(null), '""')
  assert.equal(escapeCsv(undefined), '""')
  assert.equal(escapeCsv(0), '"0"')
  assert.equal(escapeCsv('=cmd'), '"\'=cmd"')
})

test('导入：分隔符归一化', () => {
  assert.equal(normalizeDelimiter(','), ',')
  assert.equal(normalizeDelimiter(';'), ';')
  assert.equal(normalizeDelimiter('\t'), '\t')
  assert.equal(normalizeDelimiter('tab'), '\t')
  assert.equal(normalizeDelimiter('\\t'), '\t')
  assert.equal(normalizeDelimiter('|'), '|')
  assert.equal(normalizeDelimiter('x'), ',')
  assert.equal(normalizeDelimiter(undefined), ',')
})

test('导入：引号、转义引号、引号内换行与 CRLF', async () => {
  const rows = await parse('id,name,note\r\n1,"Smith, John","他说 ""你好"""\r\n2,"多行\n备注",plain\r\n')
  assert.deepEqual(rows, [
    ['id', 'name', 'note'],
    ['1', 'Smith, John', '他说 "你好"'],
    ['2', '多行\n备注', 'plain'],
  ])
})

test('导入：UTF-8 BOM、空行与自定义分隔符', async () => {
  const rows = await parse('\uFEFFa;b;c\n1;2;3\n\n4;5;6\n', ';')
  assert.deepEqual(rows, [
    ['a', 'b', 'c'],
    ['1', '2', '3'],
    ['4', '5', '6'],
  ])
})

test('文件令牌：选中文件后只能按令牌读取，重新选择会吊销旧令牌', () => {
  const first = tempFile('first.csv', 'a\n1\n')
  const second = tempFile('second.csv', 'b\n2\n')

  const tokenA = grantFile(first)
  assert.equal(resolveGrant(tokenA), path.resolve(first))

  const tokenB = grantFile(second)
  assert.equal(resolveGrant(tokenB), path.resolve(second))
  assert.throws(() => resolveGrant(tokenA), /文件授权已失效/)

  releaseGrant(tokenB)
  assert.throws(() => resolveGrant(tokenB), /文件授权已失效/)
  assert.throws(() => resolveGrant(''), /请先选择 CSV 文件/)
})

test('文件令牌：不存在的文件不会发放令牌', () => {
  assert.throws(() => grantFile(path.join(dir, 'missing.csv')))
})

test('预览：只接受令牌，直接传路径无效', async () => {
  const file = tempFile('preview.csv', 'id;name\n1;甲\n2;乙\n3;丙\n')
  const token = grantFile(file)

  const ok = await previewByToken(token, { delimiter: ';', limit: 2 })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.rows, [['id', 'name'], ['1', '甲']])
  assert.equal(ok.delimiter, ';')

  // 渲染层即使拿到真实路径也读不到文件，必须走令牌
  const denied = await previewByToken(file, {})
  assert.equal(denied.ok, false)
  assert.match(denied.error, /授权已失效/)
})
