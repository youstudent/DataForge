/**
 * IPC 载荷净化单测：Vue 的响应式对象是 Proxy，直接交给 ipcRenderer.invoke
 * 会报「An object could not be cloned.」，toPlain 必须递归解开并保持数据不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toPlain } from './ipc.ts'

/** 模拟 Vue reactive：对象与嵌套对象都会变成可读代理 */
function proxify<T extends object>(value: T): T {
  return new Proxy(value, {
    get(target, key, receiver) {
      const result = Reflect.get(target, key, receiver)
      return result && typeof result === 'object' ? proxify(result as object) : result
    },
  })
}

test('toPlain：还原被 Proxy 包裹的载荷，结构化克隆不再报错', () => {
  const raw = {
    database: 'edu_course',
    table: 'ecourse_course',
    checks: [] as Array<{ name: string; expression: string; enforced: boolean }>,
    originalStructure: {
      columns: [{ name: 'id', nullable: false }],
      indexes: [{ name: 'idx_course_date', columns: [{ name: 'course_id', subPart: null }] }],
    },
  }
  raw.checks.push({ name: 'ck_capacity', expression: 'capacity >= 0', enforced: true })

  const proxied = proxify(raw)
  // 复现问题：代理对象无法结构化克隆
  assert.throws(() => structuredClone(proxied), /could not be cloned/)

  const plain = toPlain(proxied)
  assert.doesNotThrow(() => structuredClone(plain))
  assert.deepEqual(plain, raw)
})

test('toPlain：跳过函数，保留 Date 等内建对象', () => {
  const at = new Date('2026-11-27T00:00:00Z')
  const plain = toPlain({
    at,
    applyToken: 'token-1',
    handler: () => 1,
    nested: { empty: undefined },
  })
  assert.equal(plain.at, at)
  assert.equal('handler' in plain, false)
  assert.doesNotThrow(() => structuredClone(plain))
})
