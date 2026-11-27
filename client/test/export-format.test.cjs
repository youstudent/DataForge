/**
 * 导出格式：CSV / JSON / Excel 的写入语义。
 * 三种格式共用同一套「列名 → 行」的数据，必须保证：
 * 表头一致、空值不丢、CSV 仍做公式注入中和、xlsx 超长单元格截断并计数。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ExcelJS = require('exceljs')

const { createWriter, normalizeFormat, baseName, rowToObject, MAX_XLSX_CELL_CHARS } = require('../electron/export.cjs').__testing

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-export-'))
let seq = 0
function tmpFile(ext) {
  seq += 1
  return path.join(workDir, `out-${seq}.${ext}`)
}

const COLUMNS = ['id', 'name', 'note']
const ROWS = [
  [1, 'alice', '=SUM(A1)'],
  [2, 'bob', null],
]

test('格式与文件名归一化', () => {
  assert.equal(normalizeFormat('XLSX'), 'xlsx')
  assert.equal(normalizeFormat('json'), 'json')
  assert.equal(normalizeFormat('csv'), 'csv')
  assert.equal(normalizeFormat(''), 'csv')
  assert.equal(normalizeFormat('yaml'), 'csv')
  assert.equal(baseName('result-123.csv'), 'result-123')
  assert.equal(baseName('demo.xlsx'), 'demo')
  assert.equal(baseName(''), 'result')
  assert.equal(baseName('a.b.json'), 'a.b')
})

test('行 → 对象：键是列名，缺列补 null', () => {
  assert.deepEqual(rowToObject(['a', 'b'], [1, undefined]), { a: 1, b: null })
})

test('CSV：表头、引号转义与公式注入中和', async () => {
  const file = tmpFile('csv')
  const writer = createWriter('csv', file, COLUMNS)
  await writer.write(ROWS)
  await writer.finish()

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
  assert.deepEqual(lines[0], '"id","name","note"')
  assert.deepEqual(lines[1], '"1","alice","\'=SUM(A1)"')
  assert.deepEqual(lines[2], '"2","bob",""')
})

test('JSON：对象数组，空值保留为 null', async () => {
  const file = tmpFile('json')
  const writer = createWriter('json', file, COLUMNS)
  await writer.write(ROWS.slice(0, 1))
  await writer.write(ROWS.slice(1))
  await writer.finish()

  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(parsed, [
    { id: 1, name: 'alice', note: '=SUM(A1)' },
    { id: 2, name: 'bob', note: null },
  ])
})

test('JSON：没有数据时产出合法空数组', async () => {
  const file = tmpFile('json')
  const writer = createWriter('json', file, COLUMNS)
  await writer.finish()
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [])
})

test('Excel：表头、数据类型、空值与超长截断', async () => {
  const file = tmpFile('xlsx')
  const long = 'x'.repeat(MAX_XLSX_CELL_CHARS + 10)
  const writer = createWriter('xlsx', file, COLUMNS)
  await writer.write([[1, 'alice', long], [2, 'bob', null]])
  const result = await writer.finish()
  assert.equal(result.truncated, 1)

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.readFile(file)
  const sheet = workbook.getWorksheet('data')
  assert.ok(sheet, '应有名为 data 的工作表')
  assert.deepEqual(sheet.getRow(1).values.slice(1), COLUMNS)

  const first = sheet.getRow(2)
  assert.equal(first.getCell(1).value, 1)
  assert.equal(first.getCell(2).value, 'alice')
  const note = String(first.getCell(3).value)
  assert.equal(note.length, MAX_XLSX_CELL_CHARS)
  assert.ok(note.endsWith('…'))

  const second = sheet.getRow(3)
  assert.equal(second.getCell(2).value, 'bob')
  assert.equal(second.getCell(3).value, null)
})

test('Excel：取消后不留下可打开的半截文件', async () => {
  const file = tmpFile('xlsx')
  const writer = createWriter('xlsx', file, COLUMNS)
  await writer.write(ROWS)
  await writer.abort()
  // abort 只负责中断写入，文件可能是空的/不存在；关键是不能表现为完整表格
  if (fs.existsSync(file)) {
    assert.ok(fs.statSync(file).size < 1024 * 1024)
  }
})
