/**
 * 接口测试多环境：主进程存储层的归一化。
 * 这是「多环境切换」功能的安全与兼容底线：
 * - 旧版文件（version: 1，没有 environments）读进来按无环境处理；
 * - 环境 id 只允许安全字符、按 id 去重、最多 20 套；
 * - activeEnvironmentId 指向不存在的环境时按「不使用环境」处理。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const apiGlobals = require('../electron/api-globals.cjs')
const { normalizeStore, normalizeEnvironments } = apiGlobals.__testing
const { MAX_ENVIRONMENTS } = apiGlobals

const BASE = { headers: [], variables: [] }

test('旧版数据（无 environments）兼容读取', () => {
  const store = normalizeStore({ version: 1, headers: [], variables: [{ enabled: true, key: 'baseUrl', value: 'x' }] })
  assert.ok(store)
  assert.deepEqual(store.environments, [])
  assert.equal(store.activeEnvironmentId, '')
  assert.equal(store.version, 2)
})

test('环境归一化：id 只允许安全字符，名字留空回落默认', () => {
  const list = normalizeEnvironments([
    { id: 'env-dev', name: '  dev  ', variables: [{ enabled: true, key: 'token', value: 't' }] },
    { id: 'env bad id!', name: 'x', variables: [] },
    { id: '', name: 'x', variables: [] },
    { id: 'a'.repeat(65), name: '超长', variables: [] },
    { name: '缺 id', variables: [] },
    'not-an-object',
  ])
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'env-dev')
  assert.equal(list[0].name, 'dev')
  assert.equal(list[0].variables.length, 1)
})

test('环境按 id 去重（先出现的保留），最多 20 套', () => {
  const dup = normalizeEnvironments([
    { id: 'env-a', name: '第一', variables: [] },
    { id: 'env-a', name: '第二', variables: [] },
  ])
  assert.equal(dup.length, 1)
  assert.equal(dup[0].name, '第一')

  const many = normalizeEnvironments(
    Array.from({ length: 25 }, (_, index) => ({ id: `env-${index}`, name: `n${index}`, variables: [] })),
  )
  assert.equal(many.length, MAX_ENVIRONMENTS)
})

test('环境变量行会被归一化（空行丢弃、启用默认 true）', () => {
  const store = normalizeStore({
    ...BASE,
    environments: [{
      id: 'env-prod',
      variables: [
        { key: 'token', value: 't1' },
        { key: '', value: '' },
        { enabled: false, key: 'debug', value: '1' },
      ],
    }],
  })
  assert.equal(store.environments[0].variables.length, 2)
  assert.equal(store.environments[0].variables[1].enabled, false)
})

test('activeEnvironmentId 指向不存在的环境时按未使用处理', () => {
  const store = normalizeStore({
    ...BASE,
    environments: [{ id: 'env-a', name: 'a', variables: [] }],
    activeEnvironmentId: 'env-zzz',
  })
  assert.equal(store.activeEnvironmentId, '')

  const ok = normalizeStore({
    ...BASE,
    environments: [{ id: 'env-a', name: 'a', variables: [] }],
    activeEnvironmentId: 'env-a',
  })
  assert.equal(ok.activeEnvironmentId, 'env-a')
})

test('环境名字过长会被截断，空数组字段缺失时按空处理', () => {
  const store = normalizeStore({
    ...BASE,
    environments: [{ id: 'env-x', name: 'n'.repeat(80) }],
  })
  assert.equal(store.environments[0].name.length, 60)
  assert.deepEqual(store.environments[0].variables, [])
})
