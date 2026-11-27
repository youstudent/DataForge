/**
 * JSON 路径提取单测：响应变量提取与断言共用这段解析，
 * 路径写法、错误文案与变量字符串化都需要保持稳定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readJsonPath, toVariableValue } from './extract.ts'

const body = {
  code: 0,
  data: { token: 'abc', count: 12, list: [{ id: 7, name: 'first' }] },
  items: [{ id: 1 }, { id: 2 }],
}

test('路径：点号与数组下标两种写法都能取到值', () => {
  assert.deepEqual(readJsonPath(body, 'data.token'), { ok: true, value: 'abc' })
  assert.deepEqual(readJsonPath(body, 'data.list[0].name'), { ok: true, value: 'first' })
  assert.deepEqual(readJsonPath(body, 'items.1.id'), { ok: true, value: 2 })
  // 前后空格被忽略
  assert.deepEqual(readJsonPath(body, ' data.count '), { ok: true, value: 12 })
})

test('路径：空路径与全是分隔符的路径直接报格式错误', () => {
  assert.deepEqual(readJsonPath(body, ''), { ok: false, error: '请填写字段路径' })
  assert.deepEqual(readJsonPath(body, ' ... '), { ok: false, error: '路径格式不正确' })
})

test('路径：字段不存在、中途为 null、下标越界分别给出明确错误', () => {
  assert.deepEqual(readJsonPath(body, 'data.missing'), { ok: false, error: '找不到字段「missing」' })
  assert.deepEqual(readJsonPath({ data: null }, 'data.token'), { ok: false, error: '「data」为空，无法继续取值' })
  assert.deepEqual(readJsonPath(body, 'items[2]'), { ok: false, error: '数组下标「2」不存在' })
  assert.deepEqual(readJsonPath(body, 'data.count.x'), { ok: false, error: '「data.count」不是对象，无法继续取值' })
})

test('变量值：字符串原样，数字/布尔转文本，对象与数组转 JSON，空值给空串', () => {
  assert.equal(toVariableValue('abc'), 'abc')
  assert.equal(toVariableValue(12), '12')
  assert.equal(toVariableValue(false), 'false')
  assert.equal(toVariableValue(null), '')
  assert.equal(toVariableValue(undefined), '')
  assert.equal(toVariableValue({ a: 1 }), '{"a":1}')
  assert.equal(toVariableValue([1, 2]), '[1,2]')
})
