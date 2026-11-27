const { app, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const ExcelJS = require('exceljs')

/** token -> { writer, filePath, format, count } */
const sessions = new Map()
let seq = 0

const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/

/** 支持导出的格式；扩展名与下拉框里的名字都由这里决定 */
const FORMATS = {
  csv: { ext: 'csv', label: 'CSV（逗号分隔）' },
  json: { ext: 'json', label: 'JSON（对象数组）' },
  xlsx: { ext: 'xlsx', label: 'Excel 工作簿' },
}

/** Excel 单表行数与单元格字符数上限（超出会写坏文件，必须提前拦） */
const MAX_XLSX_ROWS = 1048576
const MAX_XLSX_CELL_CHARS = 32767

function normalizeFormat(value) {
  const text = String(value || '').toLowerCase()
  return FORMATS[text] ? text : 'csv'
}

/** 统一由格式决定扩展名，避免出现 result.csv.xlsx */
function baseName(raw) {
  const name = path.basename(String(raw || '') || 'result')
  return name.replace(/\.(csv|json|xlsx)$/i, '') || 'result'
}

/**
 * 防公式注入：Excel 会把 = + - @ 以及制表符/回车开头的单元格当公式或外链执行。
 * 纯数字（含正负号、科学计数法）保持原样，其余加前导单引号强制按文本处理。
 */
function neutralize(value) {
  const text = String(value)
  if (!text) return text
  if (/^[=@\t\r]/.test(text)) return "'" + text
  if (/^[+-]/.test(text) && !NUMERIC.test(text)) return "'" + text
  return text
}

function escapeCsv(value) {
  const text = value === null || value === undefined ? '' : neutralize(value)
  return '"' + text.replace(/"/g, '""') + '"'
}

function rowToObject(columns, row) {
  const item = {}
  columns.forEach((name, index) => {
    item[name] = row[index] === undefined ? null : row[index]
  })
  return item
}

/** xlsx 单元格：null 留空，字符串超过 Excel 上限时截断并计数 */
function xlsxCell(value, onTruncate) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' || typeof value === 'boolean') return value
  const text = String(value)
  if (text.length <= MAX_XLSX_CELL_CHARS) return text
  if (typeof onTruncate === 'function') onTruncate()
  return text.slice(0, MAX_XLSX_CELL_CHARS - 1) + '…'
}

/** 关闭写流并等句柄释放（Windows 上句柄未关时删文件会 EBUSY） */
function closeStream(stream) {
  return new Promise(resolve => {
    try {
      stream.destroy()
    } catch {
      /* 已关闭 */
    }
    if (stream.closed) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, 300)
    stream.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/** 删除半截文件；刚关闭的句柄在部分系统上要等一小会儿 */
function removeFile(file) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (!fs.existsSync(file)) return true
      fs.unlinkSync(file)
      return true
    } catch {
      /* 句柄未释放时重试 */
    }
  }
  return false
}

function createCsvWriter(file, columns) {
  const stream = fs.createWriteStream(file, { encoding: 'utf8' })
  if (columns.length) stream.write(columns.map(escapeCsv).join(',') + '\n')
  return {
    async write(rows) {
      if (!rows.length) return
      stream.write(rows.map(row => row.map(escapeCsv).join(',')).join('\n') + '\n')
    },
    async finish() {
      await new Promise(resolve => stream.end(resolve))
      return {}
    },
    abort: () => closeStream(stream),
  }
}

function createJsonWriter(file, columns) {
  const stream = fs.createWriteStream(file, { encoding: 'utf8' })
  let first = true
  stream.write('[\n')
  return {
    async write(rows) {
      if (!rows.length) return
      const text = rows.map(row => JSON.stringify(rowToObject(columns, row))).join(',\n')
      stream.write((first ? '' : ',\n') + text)
      first = false
    },
    async finish() {
      stream.write(first ? ']\n' : '\n]\n')
      await new Promise(resolve => stream.end(resolve))
      return {}
    },
    abort: () => closeStream(stream),
  }
}

function createXlsxWriter(file, columns) {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: file,
    useStyles: false,
    useSharedStrings: false,
  })
  const sheet = workbook.addWorksheet('data', { views: [{ state: 'frozen', ySplit: 1 }] })
  sheet.columns = columns.map(name => ({
    header: String(name),
    width: Math.min(48, Math.max(10, String(name).length + 4)),
  }))
  let rows = 0
  let truncated = 0
  return {
    async write(batch) {
      for (const row of batch) {
        if (rows >= MAX_XLSX_ROWS) {
          throw new Error(`超过 Excel 单表行数上限（${MAX_XLSX_ROWS} 行），请改用 CSV 或分页导出`)
        }
        const values = columns.map((_, index) => xlsxCell(row[index], () => { truncated += 1 }))
        await sheet.addRow(values).commit()
        rows += 1
      }
    },
    async finish() {
      await sheet.commit()
      await workbook.commit()
      return { truncated }
    },
    abort: () => closeStream(workbook.stream),
  }
}

function createWriter(format, file, columns) {
  if (format === 'json') return createJsonWriter(file, columns)
  if (format === 'xlsx') return createXlsxWriter(file, columns)
  return createCsvWriter(file, columns)
}

async function start(browserWindow, payload) {
  const format = normalizeFormat(payload && payload.format)
  const meta = FORMATS[format]
  const name = `${baseName(payload && payload.fileName)}.${meta.ext}`
  const result = await dialog.showSaveDialog(browserWindow, {
    title: (payload && payload.title) || '导出查询结果',
    defaultPath: path.join(app.getPath('downloads'), name),
    filters: [{ name: meta.label, extensions: [meta.ext] }],
  })
  if (result.canceled || !result.filePath) return { ok: false, canceled: true }

  const columns = Array.isArray(payload && payload.columns) ? payload.columns.map(String) : []
  try {
    const writer = createWriter(format, result.filePath, columns)
    const token = `export-${++seq}-${format}`
    sessions.set(token, { writer, filePath: result.filePath, format, count: 0 })
    return { ok: true, token, path: result.filePath, format }
  } catch (error) {
    return { ok: false, error: `无法创建导出文件：${error.message}` }
  }
}

async function chunk(token, rows) {
  const key = String(token || '')
  const session = sessions.get(key)
  if (!session) return { ok: false, error: '导出会话已结束' }
  const list = Array.isArray(rows) ? rows : []
  try {
    await session.writer.write(list)
    session.count += list.length
    return { ok: true }
  } catch (error) {
    sessions.delete(key)
    try {
      await session.writer.abort()
    } catch {
      /* 忽略 */
    }
    removeFile(session.filePath)
    return { ok: false, error: error.message }
  }
}

async function end(token) {
  const key = String(token || '')
  const session = sessions.get(key)
  if (!session) return { ok: false, error: '导出会话已结束' }
  sessions.delete(key)
  try {
    const extra = await session.writer.finish()
    return {
      ok: true,
      path: session.filePath,
      count: session.count,
      format: session.format,
      ...(extra || {}),
    }
  } catch (error) {
    removeFile(session.filePath)
    return { ok: false, error: `写入文件失败：${error.message}` }
  }
}

function cancelAll() {
  for (const token of [...sessions.keys()]) void cancel(token)
}

/** 取消导出：中断写入并删掉半截文件，避免留下打不开的产物 */
async function cancel(token) {
  const key = String(token || '')
  const session = sessions.get(key)
  if (!session) return { ok: true }
  sessions.delete(key)
  try {
    await session.writer.abort()
  } catch {
    /* 已结束 */
  }
  removeFile(session.filePath)
  return { ok: true }
}

module.exports = { start, chunk, end, cancel, cancelAll, FORMATS }

/** 单元测试专用出口：转义/格式判断/三种写入器都可单独回归 */
module.exports.__testing = {
  neutralize,
  escapeCsv,
  normalizeFormat,
  baseName,
  rowToObject,
  xlsxCell,
  createWriter,
  MAX_XLSX_CELL_CHARS,
  MAX_XLSX_ROWS,
}
