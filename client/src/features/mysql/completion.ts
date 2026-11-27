/**
 * 结构感知补全：表名 / 视图名 / 库名 / 字段名 / 常用函数 / 常用语句模板。
 * 光标处在 `表.` 或 `库.表.` 之后时，按需异步读取该表字段（主进程有元数据缓存）。
 * 还会按当前子句收窄候选：FROM / JOIN / INTO 之后只给表与库，
 * WHERE / ON / GROUP BY 等子句里优先给语句涉及的表字段，其余情况给全集（含语句模板）。
 */
import { snippetCompletion } from '@codemirror/autocomplete'
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { splitSqlStatements } from './sql'

export interface CompletionTable {
  database: string
  name: string
  type: 'table' | 'view'
}

export interface SchemaCompletionOptions {
  /** 当前连接已加载的表与视图 */
  getTables: () => CompletionTable[]
  /** 当前默认库，用于未写库名的表 */
  getDatabase: () => string
  /** 按需读取某张表的字段名 */
  loadColumns: (database: string, table: string) => Promise<string[]>
}

const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'OUTER JOIN', 'CROSS JOIN', 'ON', 'USING',
  'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'REPLACE INTO',
  'CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'TRUNCATE TABLE', 'CREATE INDEX', 'DROP INDEX',
  'CREATE DATABASE', 'DROP DATABASE', 'CREATE VIEW', 'RENAME TABLE',
  'DISTINCT', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS NULL', 'IS NOT NULL', 'IN', 'BETWEEN',
  'LIKE', 'EXISTS', 'UNION', 'UNION ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'ASC', 'DESC', 'WITH', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'START TRANSACTION', 'COMMIT', 'ROLLBACK',
]

const FUNCTIONS = [
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'GROUP_CONCAT', 'IFNULL', 'COALESCE', 'NULLIF',
  'CONCAT', 'CONCAT_WS', 'SUBSTRING', 'TRIM', 'REPLACE', 'UPPER', 'LOWER', 'LENGTH',
  'NOW', 'CURDATE', 'DATE_FORMAT', 'DATE_ADD', 'DATE_SUB', 'DATEDIFF', 'UNIX_TIMESTAMP',
  'ROUND', 'CEIL', 'FLOOR', 'ABS', 'CAST', 'CONVERT', 'JSON_EXTRACT', 'JSON_UNQUOTE',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'SUM', 'IF', 'LAST_INSERT_ID',
]

const IDENT = '(?:`[^`]+`|[A-Za-z0-9_$]+)'
const QUALIFIER_RE = new RegExp(`(${IDENT}(?:\\s*\\.\\s*${IDENT})*)\\s*\\.\\s*$`)
const FROM_RE = new RegExp(
  `\\b(?:from|join|update|into)\\s+(${IDENT}(?:\\s*\\.\\s*${IDENT})?)(?:\\s+(?:as\\s+)?(${IDENT}))?`,
  'gi',
)

/** 这些词出现在表名后面时是子句关键字，不能当作别名 */
const NOT_ALIAS = new Set([
  'where', 'set', 'on', 'using', 'left', 'right', 'inner', 'outer', 'cross', 'join', 'straight_join',
  'group', 'order', 'limit', 'having', 'values', 'value', 'select', 'and', 'or', 'as', 'union',
  'for', 'lock', 'partition', 'ignore', 'force', 'use',
])

function unquote(text: string) {
  return text.replace(/`/g, '').trim()
}

function splitQualifier(text: string) {
  return text.split('.').map(part => unquote(part)).filter(Boolean)
}

/** 收集当前语句里的 表名 -> 别名 / 别名 -> 表名 映射 */
function aliasMap(text: string) {
  const aliases = new Map<string, string>()
  const tables: string[] = []
  FROM_RE.lastIndex = 0
  let match = FROM_RE.exec(text)
  while (match) {
    const parts = splitQualifier(match[1])
    const table = parts[parts.length - 1]
    if (table) tables.push(table)
    const alias = match[2] ? unquote(match[2]) : ''
    if (table && alias && !NOT_ALIAS.has(alias.toLowerCase())) {
      aliases.set(alias.toLowerCase(), table)
    }
    match = FROM_RE.exec(text)
  }
  return { aliases, tables }
}

interface SqlSnippet {
  /** 触发词：显示在补全列表里，也是匹配用的文本 */
  label: string
  /** 中文说明 */
  detail: string
  /** ${name} 是占位符，选中后用 Tab 依次切换 */
  template: string
}

/**
 * 常用语句模板。
 * label 特意写成「首个关键字 + 后续片段」：输入 `se` 时模板排在 `SELECT` 关键字前面，
 * 输入完整 `select` 时关键字仍然优先，避免按回车误插入整段模板。
 */
const SNIPPETS: SqlSnippet[] = [
  { label: 'select *', detail: '查询前 100 行', template: 'SELECT *\nFROM ${table}\nLIMIT 100;' },
  {
    label: 'select columns',
    detail: '查询指定字段',
    template: 'SELECT ${columns}\nFROM ${table}\nWHERE ${condition}\nLIMIT 100;',
  },
  {
    label: 'select count',
    detail: '统计行数',
    template: 'SELECT COUNT(*) AS total\nFROM ${table}\nWHERE ${condition};',
  },
  { label: 'insert into', detail: '插入一行数据', template: 'INSERT INTO ${table} (${columns})\nVALUES (${values});' },
  {
    label: 'update set',
    detail: '按条件更新',
    template: 'UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};',
  },
  { label: 'delete from', detail: '按条件删除', template: 'DELETE FROM ${table}\nWHERE ${condition};' },
  {
    label: 'inner join',
    detail: '两张表关联查询',
    template: 'SELECT *\nFROM ${table_a} AS a\nINNER JOIN ${table_b} AS b ON a.${id} = b.${id}\nLIMIT 100;',
  },
  {
    label: 'left join',
    detail: '左连接',
    template: 'LEFT JOIN ${table} AS ${alias} ON ${alias}.${column} = ${other}.${column}',
  },
  { label: 'group by', detail: '分组统计', template: 'GROUP BY ${column}' },
  { label: 'order by', detail: '排序', template: 'ORDER BY ${column} DESC' },
  {
    label: 'create table',
    detail: '建表模板',
    template: [
      'CREATE TABLE ${table} (',
      '  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,',
      "  name VARCHAR(128) NOT NULL DEFAULT '',",
      '  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,',
      '  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,',
      '  PRIMARY KEY (id)',
      ') ENGINE = InnoDB DEFAULT CHARSET = utf8mb4;',
    ].join('\n'),
  },
  { label: 'alter table add', detail: '新增字段', template: 'ALTER TABLE ${table}\n  ADD COLUMN ${column} ${type} NULL DEFAULT NULL;' },
  { label: 'create index', detail: '创建索引', template: 'CREATE INDEX ${index_name} ON ${table} (${column});' },
  { label: 'create view', detail: '创建视图', template: 'CREATE VIEW ${view} AS\nSELECT ${columns}\nFROM ${table};' },
  {
    label: 'with cte',
    detail: '公用表表达式',
    template: 'WITH ${cte} AS (\n  SELECT * FROM ${table}\n)\nSELECT * FROM ${cte}\nLIMIT 100;',
  },
  { label: 'explain select', detail: '查看执行计划', template: 'EXPLAIN SELECT * FROM ${table};' },
  { label: 'show tables', detail: '列出当前库的表', template: 'SHOW TABLES;' },
  { label: 'truncate table', detail: '清空表数据', template: 'TRUNCATE TABLE ${table};' },
  { label: 'drop table', detail: '删除表', template: 'DROP TABLE IF EXISTS ${table};' },
]

function keywordOptions(): Completion[] {
  return KEYWORDS.map(label => ({ label, type: 'keyword', boost: -2 }))
}

/** 语句模板：比关键字更容易被短前缀命中，但完整写全关键字时仍让位给关键字 */
function snippetOptions(): Completion[] {
  return SNIPPETS.map(item =>
    snippetCompletion(item.template, {
      label: item.label,
      type: 'keyword',
      detail: `模板 · ${item.detail}`,
      boost: 2,
    }),
  )
}

function functionOptions(): Completion[] {
  return FUNCTIONS.map(label => ({ label, type: 'function', boost: -1, detail: '函数' }))
}

/** 这些关键字后面跟的是表名 */
const CLAUSE_TABLE = new Set(['from', 'join', 'update', 'into', 'table', 'describe', 'desc', 'truncate'])
/** 这些关键字后面跟的是字段 / 表达式 */
const CLAUSE_COLUMN = new Set([
  'select', 'where', 'on', 'having', 'set', 'by', 'and', 'or', 'using', 'group', 'order', 'distinct',
])

type ClauseKind = 'table' | 'column' | 'any'

/** 从光标前的文本推断当前该补什么：表名、字段，还是不限 */
function clauseKind(before: string): ClauseKind {
  const words = before.toLowerCase().match(/[a-z_]+/g)
  if (!words || !words.length) return 'any'
  for (let index = words.length - 1; index >= 0; index -= 1) {
    const word = words[index]
    if (CLAUSE_TABLE.has(word)) return 'table'
    if (CLAUSE_COLUMN.has(word)) return 'column'
  }
  return 'any'
}

/**
 * 只取光标所在语句的文本。
 * 多语句脚本里，上一句的 FROM / TABLE 等词不应决定下一句该补什么，
 * 否则新语句里输入前缀只会剩表名，关键字与模板都被吞掉。
 */
function statementBefore(before: string): string {
  const split = splitSqlStatements(before)
  if (split.error) return before
  const direct = split.statements.find(item => before.length >= item.start && before.length <= item.end)
  if (direct) return before.slice(direct.start)
  // 光标落在最后一条语句之外（分号后另起的新语句还没记账）时，只看这段新文本
  const last = split.statements[split.statements.length - 1]
  return last ? before.slice(last.end) : before
}

export function createSchemaCompletion(options: SchemaCompletionOptions) {
  const columnCache = new Map<string, Promise<string[]>>()

  const columnsOf = (database: string, table: string) => {
    const key = `${database}.${table}`.toLowerCase()
    let pending = columnCache.get(key)
    if (!pending) {
      pending = options.loadColumns(database, table).catch(() => [])
      columnCache.set(key, pending)
    }
    return pending
  }

  const findTable = (name: string) => {
    const tables = options.getTables()
    const lower = name.toLowerCase()
    const exact = tables.filter(item => item.name.toLowerCase() === lower)
    if (exact.length) {
      const preferred = options.getDatabase()
      return exact.find(item => item.database === preferred) ?? exact[0]
    }
    return undefined
  }

  /** 语句里出现的表（最多 3 张）的字段，用于 WHERE / ON / SELECT 等子句里的补全 */
  const columnOptionsOfStatement = async (text: string): Promise<Completion[]> => {
    const { tables } = aliasMap(text)
    const seen = new Set<string>()
    const list: Completion[] = []
    for (const tableName of tables.slice(0, 3)) {
      const found = findTable(tableName)
      if (!found) continue
      const columns = await columnsOf(found.database, found.name)
      for (const name of columns) {
        const key = name.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        list.push({ label: name, type: 'property', detail: found.name, boost: 1 })
      }
    }
    return list
  }

  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[\w$`]*/)
    if (!word) return null

    const beforeWord = context.state.sliceDoc(Math.max(0, word.from - 64), word.from)
    const qualifierMatch = QUALIFIER_RE.exec(beforeWord)

    // 形如 `表.` / `库.表.` / `库.`：只补字段或该库下的表
    if (qualifierMatch) {
      const parts = splitQualifier(qualifierMatch[1])
      let database = options.getDatabase()
      let table = ''
      if (parts.length >= 2) {
        database = parts[parts.length - 2]
        table = parts[parts.length - 1]
      } else if (parts.length === 1) {
        const name = parts[0]
        const { aliases } = aliasMap(context.state.doc.toString())
        const resolved = aliases.get(name.toLowerCase())
        if (!resolved) {
          // `库.` 形式：列出该库下的表与视图
          const inDatabase = options.getTables().filter(item => item.database.toLowerCase() === name.toLowerCase())
          if (inDatabase.length) {
            return {
              from: word.from,
              options: inDatabase.map(item => ({
                label: item.name,
                type: item.type === 'view' ? 'interface' : 'class',
                detail: item.type === 'view' ? '视图' : '表',
              })),
              validFor: /^[\w$`]*$/,
            }
          }
        }
        const found = findTable(resolved || name)
        table = found ? found.name : (resolved || name)
        if (found) database = found.database
      }
      if (!table) return null

      const columns = await columnsOf(database, table)
      const picked = columns.filter(name => name.toLowerCase().startsWith(word.text.toLowerCase()))
      const list = picked.length ? picked : columns
      if (!list.length) return null
      return {
        from: word.from,
        options: [
          { label: '*', type: 'keyword', detail: '所有字段' },
          ...list.map(name => ({ label: name, type: 'property', detail: table })),
        ],
        validFor: /^[\w$`]*$/,
      }
    }

    if (!context.explicit && word.from === word.to) return null

    const tables = options.getTables()
    const databases = [...new Set(tables.map(item => item.database).filter(Boolean))]
    const tableOptions: Completion[] = tables.map(item => ({
      label: item.name,
      type: item.type === 'view' ? 'interface' : 'class',
      detail: item.type === 'view' ? `视图 · ${item.database}` : item.database,
      boost: item.database === options.getDatabase() ? 1 : 0,
    }))
    const databaseOptions: Completion[] = databases.map(name => ({
      label: name,
      type: 'namespace',
      detail: '数据库',
      boost: -1,
    }))

    const statementText = statementBefore(context.state.sliceDoc(0, word.from))
    const kind = clauseKind(statementText)

    // FROM / JOIN / INTO 之后只给表与库，避免一屏关键字干扰
    if (kind === 'table') {
      return {
        from: word.from,
        options: [...tableOptions, ...databaseOptions],
        validFor: /^[\w$`]*$/,
      }
    }

    // SELECT / WHERE / ON / GROUP BY 等子句里优先给语句涉及的表字段
    if (kind === 'column') {
      const columnOptions = await columnOptionsOfStatement(statementText)
      if (columnOptions.length) {
        return {
          from: word.from,
          options: [...columnOptions, ...functionOptions(), ...keywordOptions()],
          validFor: /^[\w$`]*$/,
        }
      }
    }

    // 已经完整写出关键字（如 select）时不再给模板，避免回车误插入整段语句
    const typed = word.text.toLowerCase()
    const exactKeyword = KEYWORDS.some(label => label.toLowerCase() === typed)

    return {
      from: word.from,
      options: [
        ...(exactKeyword ? [] : snippetOptions()),
        ...tableOptions,
        ...databaseOptions,
        ...functionOptions(),
        ...keywordOptions(),
      ],
      validFor: /^[\w$`]*$/,
    }
  }
}
