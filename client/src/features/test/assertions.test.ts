/**
 * 断言语义单测：状态码 / 耗时 / 响应体 / JSON 路径四种来源的判定，
 * 以及「未发送」「未启用」「未填期望值」的边界行为。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateAssertions } from './assertions.ts'
import type { ApiResponse } from './request.ts'

let rowSeq = 0
function row(overrides: Record<string, unknown> = {}) {
  rowSeq += 1
  return {
    id: rowSeq,
    enabled: true,
    source: 'status' as const,
    path: '',
    operator: 'eq' as const,
    expected: '200',
    ...overrides,
  }
}

function response(overrides: Partial<ApiResponse> = {}): ApiResponse {
  return {
    status: 200,
    statusText: 'OK',
    headers: [],
    requestHeaders: [],
    body: '{"code":0,"data":{"token":"abc","count":12},"list":[{"id":7}]}',
    contentType: 'application/json',
    size: 64,
    truncated: false,
    elapsed: 128,
    ...overrides,
  }
}

const JSON_BODY = JSON.parse('{"code":0,"data":{"token":"abc","count":12},"list":[{"id":7}]}')

test('断言：只计算启用且填写期望值的行，其余直接忽略', () => {
  const rows = [
    row({ expected: '200' }),
    row({ enabled: false }),
    row({ expected: '   ' }),
  ]
  const outcomes = evaluateAssertions(rows as never, response(), JSON_BODY)
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].pass, true)
  assert.deepEqual(evaluateAssertions([], response(), JSON_BODY), [])
})

test('断言：状态码与耗时支持 eq / neq / gt / lt，非数字比较一律不通过', () => {
  const rows = [
    row({ source: 'status', operator: 'gt', expected: '199' }),
    row({ source: 'status', operator: 'lt', expected: '300' }),
    row({ source: 'status', operator: 'neq', expected: '500' }),
    row({ source: 'status', operator: 'lt', expected: 'abc' }),
    row({ source: 'elapsed', operator: 'lt', expected: '500' }),
  ]
  const outcomes = evaluateAssertions(rows as never, response(), JSON_BODY)
  assert.deepEqual(outcomes.map(item => item.pass), [true, true, true, false, true])
  // 耗时失败提示带上实际毫秒数
  assert.equal(outcomes[4].actual, '128 ms')
})

test('断言：响应体按文本 contains / eq 判定，空响应给出占位文案', () => {
  const rows = [
    row({ source: 'body', operator: 'contains', expected: '"token":"abc"' }),
    row({ source: 'body', operator: 'eq', expected: 'nope' }),
    row({ source: 'body', operator: 'contains', expected: 'x' }),
  ]
  const outcomes = evaluateAssertions(rows as never, response({ body: '' }), JSON_BODY)
  assert.deepEqual(outcomes.map(item => item.pass), [false, false, false])
  assert.equal(outcomes[0].actual, '（空响应）')
})

test('断言：JSON 路径取到值后转成字符串比较，数字与字符串等价', () => {
  const rows = [
    row({ source: 'path', path: 'data.count', operator: 'eq', expected: '12' }),
    row({ source: 'path', path: 'list[0].id', operator: 'eq', expected: '7' }),
    row({ source: 'path', path: 'data.token', operator: 'contains', expected: 'ab' }),
    row({ source: 'path', path: 'data.count', operator: 'gt', expected: '10' }),
  ]
  const outcomes = evaluateAssertions(rows as never, response(), JSON_BODY)
  assert.deepEqual(outcomes.map(item => item.pass), [true, true, true, true])
})

test('断言：路径不存在时记为失败并把解析错误作为实际值', () => {
  const outcomes = evaluateAssertions(
    [row({ source: 'path', path: 'data.missing', operator: 'eq', expected: '1' }) as never],
    response(),
    JSON_BODY,
  )
  assert.equal(outcomes[0].pass, false)
  assert.equal(outcomes[0].actual, '找不到字段「missing」')
})

test('断言：尚未发送响应时统一未通过，不抛错', () => {
  const outcomes = evaluateAssertions(
    [
      row({ source: 'status' }),
      row({ source: 'path', path: 'data.count' }),
    ] as never,
    null,
    null,
  )
  assert.deepEqual(outcomes.map(item => item.pass), [false, false])
  assert.deepEqual(outcomes.map(item => item.actual), ['尚未发送', '尚未发送'])
})
