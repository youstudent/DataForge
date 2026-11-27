/**
 * Excel / JSON 导入数据源测试：格式归一化、行列转换与错误提示。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ExcelJS = require('exceljs')

const {
  normalizeFormat, cellText, readImportRows, preview,
} = require('../electron/import-source.cjs')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-import-test-'))
test.after(() => fs.rmSync(dir, { recursive: true, force: true }))

function tempFile(name, content) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, content)
  return file
}

async function collect(file, options) {
  const rows = []
  for await (const row of readImportRows(file, options)) rows.push(row)
  return rows
}

test('格式归一化：缺省 CSV，未知格式回落 CSV', () => {
  assert.equal(normalizeFormat(undefined), 'csv')
  assert.equal(normalizeFormat(' XLSX '), 'xlsx')
  assert.equal(normalizeFormat('json'), 'json')
  assert.equal(normalizeFormat('xls'), 'csv')
})

test('cellText：数字、布尔、日期与富文本', () => {
  assert.equal(cellText(42), '42')
  assert.equal(cellText(true), '1')
  assert.equal(cellText(null), '')
  assert.equal(cellText({ richText: [{ text: 'a' }, { text: 'b' }] }), 'ab')
  assert.match(cellText(new Date(2024, 0, 2, 3, 4, 5)), /^2024-01-02 03:04:05$/)
})

test('JSON：对象数组按字段并集生成表头', async () => {
  const file = tempFile('rows.json', JSON.stringify([
    { id: 1, name: '张三' },
    { id: 2, name: '李四', note: null },
  ]))
  assert.deepEqual(await collect(file, { format: 'json' }), [
    ['id', 'name', 'note'],
    ['1', '张三', ''],
    ['2', '李四', ''],
  ])
})

test('JSON：兼容 { data: [...] } 包装与布尔值', async () => {
  const file = tempFile('wrapped.json', JSON.stringify({ data: [{ id: 1, ok: true }] }))
  assert.deepEqual(await collect(file, { format: 'json' }), [
    ['id', 'ok'],
    ['1', '1'],
  ])
})

test('JSON：二维数组原样转换', async () => {
  const file = tempFile('matrix.json', JSON.stringify([['a', 'b'], [1, 2]]))
  assert.deepEqual(await collect(file, { format: 'json' }), [['a', 'b'], ['1', '2']])
})

test('JSON：非数组或元素类型不符时报错', async () => {
  const object = tempFile('object.json', JSON.stringify({ id: 1 }))
  await assert.rejects(() => collect(object, { format: 'json' }), /JSON 需要是数组/)
  const mixed = tempFile('mixed.json', JSON.stringify([{ id: 1 }, 'x']))
  await assert.rejects(() => collect(mixed, { format: 'json' }), /需要是对象或数组/)
  const broken = tempFile('broken.json', '{ oops')
  await assert.rejects(() => collect(broken, { format: 'json' }), /JSON 解析失败/)
})

test('Excel：读取第一个工作表并转成字符串行', async () => {
  const file = path.join(dir, 'data.xlsx')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Sheet1')
  sheet.addRow(['id', 'name', 'active', 'created'])
  sheet.addRow([1, '张三', true, new Date(2024, 0, 2, 3, 4, 5)])
  sheet.addRow([2, '', false, null])
  await workbook.xlsx.writeFile(file)

  const rows = await collect(file, { format: 'xlsx' })
  assert.deepEqual(rows[0], ['id', 'name', 'active', 'created'])
  assert.equal(rows[1][0], '1')
  assert.equal(rows[1][1], '张三')
  assert.equal(rows[1][2], '1')
  assert.match(rows[1][3], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})

test('Excel：损坏文件给出可读错误', async () => {
  const file = tempFile('broken.xlsx', 'not a workbook')
  await assert.rejects(() => collect(file, { format: 'xlsx' }), /无法解析 Excel 文件/)
})

test('预览：JSON 对象数组标记表头锁定，最多 30 行', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({ id: index + 1 }))
  const file = tempFile('many.json', JSON.stringify(rows))
  const result = await preview(file, { format: 'json' })
  assert.equal(result.ok, true)
  assert.equal(result.headerLocked, true)
  assert.equal(result.rows.length, 30)
  assert.deepEqual(result.rows[0], ['id'])
})

test('预览：CSV 仍走原有解析', async () => {
  const file = tempFile('plain.csv', 'id,name\n1,张三\n')
  const result = await preview(file, { format: 'csv' })
  assert.equal(result.ok, true)
  assert.equal(result.format, 'csv')
  assert.equal(result.rows.length, 2)
})
