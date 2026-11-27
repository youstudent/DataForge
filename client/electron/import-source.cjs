const fs = require('node:fs')
const ExcelJS = require('exceljs')
const csv = require('./csv.cjs')

/** 支持导入的文件格式，csv 走流式解析，其余先整份读入内存 */
const FORMATS = new Set(['csv', 'xlsx', 'json'])
const MAX_EXCEL_ROWS = 200000
const MAX_JSON_BYTES = 50 * 1024 * 1024
const PREVIEW_ROWS = 30

function normalizeFormat(value) {
  const text = String(value || 'csv').trim().toLowerCase()
  return FORMATS.has(text) ? text : 'csv'
}

function formatDate(value) {
  const pad = number => String(number).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} `
    + `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`
}

/** 把 Excel 单元格的各种取值统一转成字符串，空值返回空串交给 NULL 逻辑处理 */
function cellText(value) {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return formatDate(value)
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map(part => part.text || '').join('')
    if (value.error) return ''
    if (value.result !== undefined) return cellText(value.result)
    if (value.text !== undefined) return String(value.text)
    return JSON.stringify(value)
  }
  return String(value)
}

async function readExcelRows(filePath) {
  const workbook = new ExcelJS.Workbook()
  try {
    await workbook.xlsx.readFile(filePath)
  } catch {
    throw new Error('无法解析 Excel 文件，请确认是 .xlsx 格式')
  }
  const sheet = workbook.worksheets[0]
  if (!sheet) return []
  if (sheet.actualRowCount > MAX_EXCEL_ROWS) {
    throw new Error(`Excel 超过 ${MAX_EXCEL_ROWS.toLocaleString('en-US')} 行，请拆分后再导入`)
  }
  const rows = []
  sheet.eachRow({ includeEmpty: false }, row => {
    const values = []
    for (let index = 1; index <= row.cellCount; index += 1) {
      values.push(cellText(row.getCell(index).value))
    }
    rows.push(values)
  })
  return rows
}

function readJsonRows(filePath) {
  const stat = fs.statSync(filePath)
  if (stat.size > MAX_JSON_BYTES) {
    throw new Error(`JSON 超过 ${Math.round(MAX_JSON_BYTES / 1024 / 1024)} MB，请拆分后再导入`)
  }
  let data
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    throw new Error('JSON 解析失败，请检查文件内容')
  }
  if (data && !Array.isArray(data) && typeof data === 'object') {
    // 兼容导出常见的包装结构：{ data: [...] } / { rows: [...] } / { items: [...] }
    const nested = ['data', 'rows', 'items', 'records'].map(key => data[key]).find(Array.isArray)
    if (nested) data = nested
  }
  if (!Array.isArray(data)) throw new Error('JSON 需要是数组，例如 [{ "id": 1 }]')
  if (!data.length) return { rows: [], objectMode: false }
  if (data.every(item => Array.isArray(item))) {
    return { rows: data.map(row => row.map(cellText)), objectMode: false }
  }
  if (!data.every(item => item && typeof item === 'object')) {
    throw new Error('JSON 数组元素需要是对象或数组')
  }
  // 字段顺序取前 100 条记录出现过的键，避免个别字段缺失导致列错位
  const keys = []
  const seen = new Set()
  for (const item of data.slice(0, 100)) {
    for (const key of Object.keys(item)) {
      if (seen.has(key)) continue
      seen.add(key)
      keys.push(key)
    }
  }
  const rows = [keys]
  for (const item of data) rows.push(keys.map(key => cellText(item[key])))
  return { rows, objectMode: true }
}

/**
 * 统一导入数据源：按格式产出与 CSV 一致的字符串行数组，
 * 后续批量插入逻辑无需区分文件类型。
 */
async function* readImportRows(filePath, options = {}) {
  const format = normalizeFormat(options.format)
  if (format === 'csv') {
    yield* csv.readRows(filePath, options.delimiter)
    return
  }
  const rows = format === 'json' ? readJsonRows(filePath).rows : await readExcelRows(filePath)
  for (const row of rows) yield row
}

async function preview(filePath, options = {}) {
  const format = normalizeFormat(options.format)
  if (format === 'csv') {
    const result = await csv.preview(filePath, { delimiter: options.delimiter, limit: PREVIEW_ROWS })
    return { ...result, format }
  }
  try {
    const rows = []
    let objectMode = false
    if (format === 'json') {
      const parsed = readJsonRows(filePath)
      objectMode = parsed.objectMode
      rows.push(...parsed.rows.slice(0, PREVIEW_ROWS))
    } else {
      const all = await readExcelRows(filePath)
      rows.push(...all.slice(0, PREVIEW_ROWS))
    }
    // JSON 对象数组自带字段行，首行必须当表头
    return { ok: true, rows, format, headerLocked: objectMode }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

module.exports = {
  FORMATS,
  normalizeFormat,
  cellText,
  readImportRows,
  preview,
  MAX_EXCEL_ROWS,
  MAX_JSON_BYTES,
}
