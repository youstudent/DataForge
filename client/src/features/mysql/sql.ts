export const starterSql = '-- 在此编写 SQL，按 Ctrl / ⌘ + Enter 运行\nSELECT VERSION() AS version;'

/** SQLite 的初始模板：没有 VERSION()，改用 sqlite_version() */
export const sqliteStarter = '-- 在此编写 SQL，按 Ctrl / ⌘ + Enter 运行\nSELECT sqlite_version() AS version;'

/** 生成新建数据库 SQL；名称和字符集需由调用方校验 */
export function buildCreateDatabaseSql(name: string, charset?: string, collation?: string) {
  const database = String(name).replace(/`/g, '``')
  return [
    `CREATE DATABASE \`${database}\``,
    charset ? `CHARACTER SET ${charset}` : '',
    collation ? `COLLATE ${collation}` : '',
  ].filter(Boolean).join(' ') + ';'
}

export interface SqlStatement {
  sql: string
  start: number
  end: number
  line: number
}

export interface SqlSplitResult {
  statements: SqlStatement[]
  error?: string
  errorOffset?: number
  errorLine?: number
}

function lineNumberAt(source: string, offset: number) {
  let line = 1
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1
  }
  return line
}

function hasExecutableSql(text: string) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/#[^\n]*/g, ' ')
    .trim().length > 0
}

/**
 * MySQL 客户端脚本切分：识别引号、反引号、行/块注释、DELIMITER 和分号。
 * 切分失败时返回错误位置，不执行任何语句。
 */
export function splitSqlStatements(source: string): SqlSplitResult {
  const text = String(source ?? '')
  const statements: SqlStatement[] = []
  let start = 0
  let index = 0
  let delimiter = ';'
  let state: 'normal' | 'single' | 'double' | 'backtick' | 'line' | 'block' = 'normal'
  let quoteStart = 0
  let blockStart = 0

  const push = (end: number) => {
    const raw = text.slice(start, end)
    const sql = raw.trim()
    if (sql && hasExecutableSql(sql)) {
      const leading = raw.match(/^\s*/)?.[0].length ?? 0
      statements.push({ sql, start, end, line: lineNumberAt(text, start + leading) })
    }
  }

  const fail = (message: string, offset: number): SqlSplitResult => ({
    statements,
    error: message,
    errorOffset: offset,
    errorLine: lineNumberAt(text, offset),
  })

  while (index < text.length) {
    if (state === 'normal' && (index === 0 || text[index - 1] === '\n')) {
      const directive = /^[ \t]*DELIMITER[ \t]+(\S+)[^\r\n]*(?:\r?\n|$)/i.exec(text.slice(index))
      if (directive) {
        if (hasExecutableSql(text.slice(start, index))) {
          return fail('DELIMITER 前存在未结束的语句', index)
        }
        delimiter = directive[1]
        index += directive[0].length
        start = index
        continue
      }
    }

    if (state === 'line') {
      if (text[index] === '\n') state = 'normal'
      index += 1
      continue
    }

    if (state === 'block') {
      if (text[index] === '*' && text[index + 1] === '/') {
        state = 'normal'
        index += 2
        continue
      }
      index += 1
      continue
    }

    if (state === 'single' || state === 'double' || state === 'backtick') {
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`'
      if (text[index] === '\\') {
        index += 2
        continue
      }
      if (text[index] === quote) {
        if (text[index + 1] === quote) {
          index += 2
          continue
        }
        state = 'normal'
        index += 1
        continue
      }
      index += 1
      continue
    }

    const char = text[index]
    if (char === "'" || char === '"' || char === '`') {
      state = char === "'" ? 'single' : char === '"' ? 'double' : 'backtick'
      quoteStart = index
      index += 1
      continue
    }
    if (char === '-' && text[index + 1] === '-' && (index + 2 >= text.length || /\s/.test(text[index + 2]))) {
      state = 'line'
      index += 2
      continue
    }
    if (char === '#') {
      state = 'line'
      index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      state = 'block'
      blockStart = index
      index += 2
      continue
    }
    if (delimiter && text.startsWith(delimiter, index)) {
      push(index)
      start = index + delimiter.length
      index = start
      continue
    }
    index += 1
  }

  if (state === 'single' || state === 'double' || state === 'backtick') {
    return fail('SQL 引号未闭合', quoteStart)
  }
  if (state === 'block') return fail('SQL 块注释未闭合', blockStart)
  push(text.length)
  return { statements }
}

/** 光标所在语句；光标位于语句间空白时优先取上一条 */
export function statementAtOffset(source: string, offset: number): SqlStatement | null {
  const split = splitSqlStatements(source)
  if (split.error || !split.statements.length) return null
  const point = Math.max(0, Math.min(offset, source.length))
  const direct = split.statements.find(statement => {
    const leading = source.slice(statement.start, statement.end).match(/^\s*/)?.[0].length ?? 0
    return point >= statement.start + leading && point <= statement.end
  })
  if (direct) return direct
  for (let index = split.statements.length - 1; index >= 0; index -= 1) {
    if (split.statements[index].end <= point) return split.statements[index]
  }
  return split.statements[0]
}
export type HighRiskKind =
  | 'update-without-where'
  | 'delete-without-where'
  | 'drop-table'
  | 'drop-database'
  | 'truncate'

export interface HighRiskStatement {
  line: number
  kind: HighRiskKind
  label: string
  target: string
  statement: string
}

interface AnalysisToken {
  value: string
  start: number
  end: number
  depth: number
}

const ANALYSIS_START_WORDS = new Set([
  'select', 'insert', 'replace', 'update', 'delete', 'create', 'alter', 'drop', 'truncate', 'rename',
  'call', 'grant', 'revoke', 'load', 'show', 'explain', 'describe', 'desc', 'set', 'use', 'analyze',
  'optimize', 'repair', 'check', 'lock', 'unlock', 'prepare', 'execute', 'deallocate', 'start', 'begin',
  'commit', 'rollback', 'savepoint', 'release', 'do', 'handler',
])

/** 把字符串、注释和反引号标识符替换为空格，保留字符位置用于切片原文 */
function maskSqlForAnalysis(sql: string, executableComments: boolean): string {
  const chars = sql.split('')
  const blank = (from: number, to: number) => {
    for (let index = from; index < to && index < chars.length; index += 1) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' '
    }
  }

  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      let end = index + 1
      while (end < sql.length) {
        if (sql[end] === '\\') {
          end += 2
          continue
        }
        if (sql[end] === quote) {
          if (sql[end + 1] === quote) {
            end += 2
            continue
          }
          end += 1
          break
        }
        end += 1
      }
      blank(index, end)
      index = end
      continue
    }
    if (char === '-' && sql[index + 1] === '-' && (index + 2 >= sql.length || /\s/.test(sql[index + 2]))) {
      let end = index + 2
      while (end < sql.length && sql[end] !== '\n') end += 1
      blank(index, end)
      index = end
      continue
    }
    if (char === '#') {
      let end = index + 1
      while (end < sql.length && sql[end] !== '\n') end += 1
      blank(index, end)
      index = end
      continue
    }
    if (char === '/' && sql[index + 1] === '*' && sql[index + 2] === '!') {
      if (executableComments) {
        // MySQL 可执行注释中的语句可能执行，只去掉标记让内容参与操作识别
        blank(index, index + 3)
        index += 3
        continue
      }
      const close = sql.indexOf('*/', index + 3)
      const end = close < 0 ? sql.length : close + 2
      blank(index, end)
      index = end
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      const close = sql.indexOf('*/', index + 2)
      const end = close < 0 ? sql.length : close + 2
      blank(index, end)
      index = end
      continue
    }
    index += 1
  }
  return chars.join('')
}

function tokenizeSql(masked: string): AnalysisToken[] {
  const tokens: AnalysisToken[] = []
  const pattern = /[A-Za-z_][A-Za-z0-9_$]*|[(),;]/g
  let depth = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(masked))) {
    const value = match[0].toLowerCase()
    const token = { value, start: match.index, end: pattern.lastIndex, depth }
    if (value === '(') {
      depth += 1
    } else if (value === ')') {
      depth = Math.max(0, depth - 1)
      token.depth = depth
    }
    tokens.push(token)
  }
  return tokens
}

function findAnalysisOperation(tokens: AnalysisToken[]) {
  for (const token of tokens) {
    if (token.depth !== 0 || token.value === '(' || token.value === ')' || token.value === ',' || token.value === ';') continue
    if (token.value === 'with' || token.value === 'recursive') continue
    if (ANALYSIS_START_WORDS.has(token.value)) return token
  }
  return null
}

function cleanTarget(value: string) {
  const text = value.replace(/\s+/g, ' ').replace(/^[,;\s]+|[,;\s]+$/g, '')
  return text.length > 220 ? text.slice(0, 220) + '…' : text
}

function updateTarget(sql: string, tokens: AnalysisToken[], operation: AnalysisToken) {
  const set = tokens.find(token => token.depth === 0 && token.start > operation.end && token.value === 'set')
  if (!set) return '—'
  const raw = sql.slice(operation.end, set.start).replace(/^(?:\s*(?:low_priority|ignore)\b)+/i, '')
  return cleanTarget(raw) || '—'
}

function deleteTarget(sql: string, tokens: AnalysisToken[], operation: AnalysisToken) {
  const from = tokens.find(token => token.depth === 0 && token.start > operation.end && token.value === 'from')
  if (!from) return '—'
  const ignored = new Set(['low_priority', 'quick', 'ignore'])
  const before = tokens.filter(token => token.depth === 0
    && token.start > operation.end && token.start < from.start
    && token.value !== ',' && token.value !== ';' && !ignored.has(token.value))
  if (before.length) return cleanTarget(sql.slice(before[0].start, from.start)) || '—'
  const stop = tokens.find(token => token.depth === 0 && token.start > from.end
    && ['using', 'where', 'order', 'limit'].includes(token.value))
  return cleanTarget(sql.slice(from.end, stop?.start ?? sql.length)) || '—'
}

function dropRisk(sql: string, tokens: AnalysisToken[], operation: AnalysisToken) {
  let kindToken: AnalysisToken | null = null
  let isTable = false
  for (const token of tokens) {
    if (token.depth !== 0 || token.start <= operation.end) continue
    if (token.value === 'temporary' || token.value === ';' || token.value === ',') continue
    if (token.value === 'table' || token.value === 'tables') {
      kindToken = token
      isTable = true
      break
    }
    if (token.value === 'database' || token.value === 'schema' || token.value === 'schemas') {
      kindToken = token
      isTable = false
      break
    }
    if (['view', 'index', 'trigger', 'procedure', 'function', 'event', 'user', 'tablespace'].includes(token.value)) return null
  }
  if (!kindToken) return null

  let start = kindToken.end
  const afterKind = tokens.find(token => token.depth === 0 && token.start >= kindToken!.end)
  if (afterKind?.value === 'if') {
    const exists = tokens.find(token => token.depth === 0 && token.start > afterKind.end)
    if (exists?.value === 'exists') start = exists.end
  }
  const target = cleanTarget(sql.slice(start).replace(/^(?:\s*if\s+exists\b)+/i, '')) || '—'
  return {
    kind: (isTable ? 'drop-table' : 'drop-database') as HighRiskKind,
    label: isTable ? 'DROP TABLE' : 'DROP DATABASE/SCHEMA',
    target,
  }
}

function analyzeHighRiskStatement(statement: SqlStatement): HighRiskStatement | null {
  const tokens = tokenizeSql(maskSqlForAnalysis(statement.sql, true))
  const operation = findAnalysisOperation(tokens)
  if (!operation) return null

  if (operation.value === 'update' || operation.value === 'delete') {
    // 可执行注释是否真的生效取决于服务器版本，WHERE 只认注释外的条件，避免误判为安全
    const whereTokens = tokenizeSql(maskSqlForAnalysis(statement.sql, false))
    const hasWhere = whereTokens.some(token => token.depth === 0 && token.start > operation.end && token.value === 'where')
    if (hasWhere) return null
    const isUpdate = operation.value === 'update'
    const target = isUpdate
      ? updateTarget(statement.sql, tokens, operation)
      : deleteTarget(statement.sql, tokens, operation)
    return {
      line: statement.line,
      kind: isUpdate ? 'update-without-where' : 'delete-without-where',
      label: isUpdate ? '无 WHERE 的 UPDATE' : '无 WHERE 的 DELETE',
      target,
      statement: statement.sql,
    }
  }

  if (operation.value === 'drop') {
    const risk = dropRisk(statement.sql, tokens, operation)
    return risk ? { line: statement.line, ...risk, statement: statement.sql } : null
  }

  if (operation.value === 'truncate') {
    const table = tokens.find(token => token.depth === 0 && token.start > operation.end && token.value === 'table')
    const target = cleanTarget(statement.sql.slice(table?.end ?? operation.end)) || '—'
    return {
      line: statement.line,
      kind: 'truncate',
      label: 'TRUNCATE TABLE',
      target,
      statement: statement.sql,
    }
  }

  return null
}

/** 识别无 WHERE 的 UPDATE/DELETE、DROP TABLE/DATABASE 和 TRUNCATE */
export function findHighRiskStatements(source: string): HighRiskStatement[] {
  const split = splitSqlStatements(source)
  if (split.error) return []
  return split.statements
    .map(analyzeHighRiskStatement)
    .filter((risk): risk is HighRiskStatement => Boolean(risk))
}

const KEYWORDS = [
  'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'GROUP BY', 'ORDER BY',
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'HAVING', 'LIMIT', 'OFFSET', 'AND', 'OR', 'ON', 'AS', 'DESC', 'ASC',
]

/** 极简 SQL 格式化：关键字大写 + 两级缩进 */
export function formatSql(source: string) {
  const lines = source.split('\n').map(line => line.trim()).filter(Boolean)
  if (!lines.length) return source
  return lines
    .map(line => {
      let text = line
      for (const keyword of KEYWORDS) {
        text = text.replace(new RegExp(`\\b${keyword}\\b`, 'gi'), keyword)
      }
      if (/^(AND|OR)\b/.test(text)) return '  ' + text
      if (/^(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|GROUP|ORDER|HAVING|LIMIT|UNION)\b/.test(text)) return text
      return '  ' + text
    })
    .join('\n')
}
