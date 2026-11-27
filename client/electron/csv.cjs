const fs = require('node:fs')
const path = require('node:path')
const { StringDecoder } = require('node:string_decoder')

const DELIMITERS = new Set([',', ';', '\t', '|'])

function normalizeDelimiter(value) {
  const text = String(value ?? ',')
  if (text === '\\t' || text.toLowerCase() === 'tab') return '\t'
  return DELIMITERS.has(text) ? text : ','
}

function resolveFile(filePath) {
  const resolved = path.resolve(String(filePath || ''))
  const stat = fs.statSync(resolved)
  if (!stat.isFile()) throw new Error('请选择 CSV 文件')
  return resolved
}

/**
 * 文件访问令牌：路径只由主进程的文件选择器产生并保存在主进程中，
 * 渲染层拿到的只是不可推导的令牌，无法读取任意本地文件。
 */
const grants = new Map()
const GRANT_TTL = 30 * 60 * 1000
let grantSeq = 0

function pruneGrants() {
  const now = Date.now()
  for (const [token, entry] of grants) {
    if (now - entry.createdAt > GRANT_TTL) grants.delete(token)
  }
}

/** 选择文件后发放令牌，同时吊销上一次未使用的令牌，避免权限累积 */
function grantFile(filePath) {
  const resolved = resolveFile(filePath)
  grants.clear()
  const token = 'file-' + (++grantSeq) + '-' + Math.random().toString(36).slice(2, 10)
  grants.set(token, { path: resolved, createdAt: Date.now() })
  return token
}

function resolveGrant(token) {
  pruneGrants()
  const key = String(token || '')
  if (!key) throw new Error('请先选择 CSV 文件')
  const entry = grants.get(key)
  if (!entry) throw new Error('文件授权已失效，请重新选择文件')
  return entry.path
}

function releaseGrant(token) {
  grants.delete(String(token || ''))
  return { ok: true }
}

/**
 * 按行流式解析 CSV，支持引号、转义引号、引号内换行、CRLF 和 UTF-8 BOM。
 * 返回的每一行都是字符串数组；空行会被跳过。
 */
async function* readRows(filePath, delimiter = ',') {
  const stream = fs.createReadStream(resolveFile(filePath))
  const decoder = new StringDecoder('utf8')
  const separator = normalizeDelimiter(delimiter)
  let field = ''
  let row = []
  let quoted = false
  let afterQuote = false
  let firstChunk = true
  let started = false
  let rowHadQuote = false

  const finishRow = () => {
    row.push(field)
    field = ''
    const quotedRow = rowHadQuote
    rowHadQuote = false
    if (row.length === 1 && row[0] === '' && !quotedRow) {
      row = []
      return null
    }
    const value = row
    row = []
    return value
  }

  const process = (text, rows) => {
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]
      if (quoted) {
        started = true
        if (afterQuote) {
          if (char === '"') {
            field += '"'
            afterQuote = false
            continue
          }
          quoted = false
          afterQuote = false
        } else if (char === '"') {
          afterQuote = true
          continue
        } else {
          if (char !== '\r') field += char
          continue
        }
      }
      if (char === '"' && field === '') {
        quoted = true
        started = true
        rowHadQuote = true
        continue
      }
      if (char === separator) {
        row.push(field)
        field = ''
        started = true
        continue
      }
      if (char === '\n') {
        const value = finishRow()
        if (value) rows.push(value)
        started = false
        continue
      }
      if (char === '\r') continue
      field += char
      started = true
    }
  }

  try {
    for await (const chunk of stream) {
      let text = decoder.write(chunk)
      if (firstChunk) {
        text = text.replace(/^\uFEFF/, '')
        firstChunk = false
      }
      const rows = []
      process(text, rows)
      for (const value of rows) yield value
    }
    const tail = decoder.end()
    if (tail) {
      const rows = []
      process(tail, rows)
      for (const value of rows) yield value
    }
    if (quoted && afterQuote) {
      quoted = false
      afterQuote = false
    }
    if (started || field !== '' || row.length) {
      const value = finishRow()
      if (value) yield value
    }
  } finally {
    stream.destroy()
  }
}

async function preview(filePath, options = {}) {
  const delimiter = normalizeDelimiter(options.delimiter)
  const limit = Math.min(Math.max(Number(options.limit) || 30, 1), 200)
  const rows = []
  try {
    for await (const row of readRows(filePath, delimiter)) {
      rows.push(row)
      if (rows.length >= limit) break
    }
    return { ok: true, rows, delimiter }
  } catch (error) {
    return { ok: false, error: error.message }
  }
}

/** 渲染层入口：只接受令牌，不接受路径 */
function previewByToken(token, options = {}) {
  let filePath = ''
  try {
    filePath = resolveGrant(token)
  } catch (error) {
    return Promise.resolve({ ok: false, error: error.message })
  }
  return preview(filePath, options)
}

module.exports = {
  readRows,
  preview,
  previewByToken,
  normalizeDelimiter,
  resolveFile,
  grantFile,
  resolveGrant,
  releaseGrant,
}