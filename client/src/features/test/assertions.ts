/** 断言求值：纯函数，便于单测与界面直接复用 */
// 带扩展名导入：渲染层单测用 Node 原生 TS 直接跑该模块，Node ESM 不做扩展名补全
import { readJsonPath, toVariableValue } from './extract.ts'
import type { ApiResponse, AssertionOperator } from './request'
import type { AssertionRow } from './requests'

export interface AssertionOutcome {
  row: AssertionRow
  pass: boolean
  /** 实际值（或失败原因） */
  actual: string
}

function compare(actual: string, expected: string, operator: AssertionOperator): boolean {
  switch (operator) {
    case 'eq':
      return actual === expected
    case 'neq':
      return actual !== expected
    case 'contains':
      return actual.includes(expected)
    case 'lt':
    case 'gt': {
      const left = Number(actual)
      const right = Number(expected)
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false
      return operator === 'lt' ? left < right : left > right
    }
    default:
      return false
  }
}

/** 只计算启用且填了期望值的断言；没有响应时统一记为未通过 */
export function evaluateAssertions(
  rows: AssertionRow[],
  response: ApiResponse | null,
  json: unknown,
): AssertionOutcome[] {
  const active = rows.filter(row => row.enabled && row.expected.trim())
  if (!active.length) return []
  return active.map(row => {
    if (!response) return { row, pass: false, actual: '尚未发送' }
    const expected = row.expected.trim()
    if (row.source === 'status') {
      const actual = String(response.status)
      return { row, pass: compare(actual, expected, row.operator), actual }
    }
    if (row.source === 'elapsed') {
      const actual = String(response.elapsed)
      return { row, pass: compare(actual, expected, row.operator), actual: `${actual} ms` }
    }
    if (row.source === 'body') {
      return { row, pass: compare(response.body, expected, row.operator), actual: describeBody(response.body) }
    }
    const result = readJsonPath(json, row.path)
    if (!result.ok) return { row, pass: false, actual: result.error ?? '路径解析失败' }
    const actual = toVariableValue(result.value)
    return { row, pass: compare(actual, expected, row.operator), actual: actual || '（空值）' }
  })
}

function describeBody(body: string): string {
  const text = body.trim()
  if (!text) return '（空响应）'
  return text.length > 80 ? `${text.slice(0, 80)}…（${text.length} 字符）` : text
}
