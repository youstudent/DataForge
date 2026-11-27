/**
 * 渲染层纯逻辑单测（Node 原生 TS 支持，无需额外测试运行器）。
 * 先覆盖 SQL 切分与高风险识别，这两块直接决定脚本执行与二次确认的正确性。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCreateDatabaseSql,
  findHighRiskStatements,
  splitSqlStatements,
  statementAtOffset,
} from './sql.ts'

test('切分：普通多条语句按分号拆分并保留行号', () => {
  const result = splitSqlStatements('SELECT 1;\n\nSELECT 2;')
  assert.equal(result.error, undefined)
  assert.equal(result.statements.length, 2)
  assert.equal(result.statements[0].sql, 'SELECT 1')
  assert.equal(result.statements[0].line, 1)
  assert.equal(result.statements[1].sql, 'SELECT 2')
  assert.equal(result.statements[1].line, 3)
})

test('切分：注释与空语句不会生成条目', () => {
  const result = splitSqlStatements('-- 注释\n;\n# 另一种注释\nSELECT 1;')
  assert.equal(result.error, undefined)
  assert.equal(result.statements.length, 1)
  // 行内注释会保留在语句文本里，执行时由数据库忽略
  assert.match(result.statements[0].sql, /SELECT 1$/)
})

test('切分：引号与反引号内的分号不拆语句', () => {
  const result = splitSqlStatements("SELECT ';' AS a; SELECT \";\" AS b; SELECT `a;b` FROM t;")
  assert.equal(result.statements.length, 3)
  assert.match(result.statements[1].sql, /AS b/)
  assert.match(result.statements[2].sql, /`a;b`/)
})

test('切分：未闭合引号返回错误位置', () => {
  const result = splitSqlStatements("SELECT 'oops")
  assert.equal(result.statements.length, 0)
  assert.equal(result.error, 'SQL 引号未闭合')
  assert.equal(result.errorLine, 1)
})

test('切分：DELIMITER 让存储过程内部的语句保持整体', () => {
  const source = [
    'DELIMITER //',
    'CREATE PROCEDURE p()',
    'BEGIN',
    '  SELECT 1;',
    'END//',
    'DELIMITER ;',
    'SELECT 2;',
  ].join('\n')
  const result = splitSqlStatements(source)
  assert.equal(result.error, undefined)
  assert.equal(result.statements.length, 2)
  assert.match(result.statements[0].sql, /CREATE PROCEDURE p/)
  assert.match(result.statements[0].sql, /END/)
  assert.equal(result.statements[1].sql, 'SELECT 2')
})

test('光标定位：落在语句内取当前语句，落在空白处取上一条', () => {
  const source = 'SELECT 1;\n\nSELECT 2;'
  assert.equal(statementAtOffset(source, 2)?.sql, 'SELECT 1')
  assert.equal(statementAtOffset(source, 13)?.sql, 'SELECT 2')
  assert.equal(statementAtOffset(source, 9)?.sql, 'SELECT 1')
})

test('高风险：UPDATE / DELETE 缺少 WHERE 被识别', () => {
  const risks = findHighRiskStatements('UPDATE users SET name = 1;\nDELETE FROM logs;')
  assert.deepEqual(risks.map(item => item.kind), ['update-without-where', 'delete-without-where'])
})

test('高风险：带 WHERE 的写操作不提示，DROP / TRUNCATE 始终提示', () => {
  const risks = findHighRiskStatements([
    'UPDATE users SET name = 1 WHERE id = 2;',
    'DELETE FROM logs WHERE id = 3;',
    'DROP TABLE tmp;',
    'TRUNCATE TABLE logs;',
  ].join('\n'))
  assert.deepEqual(risks.map(item => item.kind), ['drop-table', 'truncate'])
})

test('建库语句：反引号转义并拼接字符集', () => {
  assert.equal(
    buildCreateDatabaseSql('my`db', 'utf8mb4', 'utf8mb4_general_ci'),
    'CREATE DATABASE `my``db` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;',
  )
  assert.equal(buildCreateDatabaseSql('plain'), 'CREATE DATABASE `plain`;')
})
