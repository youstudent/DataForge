/**
 * 本地持久化纯逻辑单测：覆盖连接清洗、标签恢复过滤与表视图状态归一化。
 * Node 环境没有 localStorage，这里用内存实现替代。
 */
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_HISTORY,
  persistTableViewState,
  readStoredHistory,
  readStoredQueryTabs,
  restoreTableViewState,
  sanitizeConnections,
  writeStoredHistory,
} from './persistence.ts'
import { setStorageFailureHandler } from '../../lib/storage.ts'
import type { ConnectionProfile, RunRecord, TableTab } from './workspace.ts'
import { starterSql } from './sql.ts'

const store = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)) },
    removeItem: (key: string) => { store.delete(key) },
    clear: () => store.clear(),
  },
})

beforeEach(() => store.clear())

const baseConnection: ConnectionProfile = {
  id: 'c1',
  name: '本地库',
  host: '127.0.0.1',
  port: 3306,
  username: 'root',
  database: 'demo',
  source: 'mysql',
  ssl: false,
  ssh: false,
  password: 'secret',
  sshPassword: 'secret2',
  status: 'connected',
  version: '8.0.36',
  tables: [{ name: 'users' }],
  objects: { tables: [], views: [], procedures: [], functions: [], triggers: [], events: [] },
  transaction: true,
}

test('连接持久化：只保留静态配置，凭据与运行时状态全部剔除', () => {
  const [plain] = sanitizeConnections([baseConnection])
  assert.equal(plain.host, '127.0.0.1')
  assert.equal(plain.name, '本地库')
  for (const key of [
    'password', 'sshPassword', 'status', 'version', 'tables', 'objects', 'databases',
    'objectsByDatabase', 'latency', 'lastConnectedAt', 'transaction',
  ]) {
    assert.equal(key in plain, false, `${key} 不应被持久化`)
  }
})

test('标签恢复：旧版空白「查询 1」不恢复，正常标签保留并补默认标题', () => {
  store.set('dataforge.queryTabs', JSON.stringify([
    { id: 'query-1', title: '查询 1', sql: starterSql },
    { id: 'query-2', sql: 'SELECT 2;', connectionId: 'c1' },
    { id: 'bad' },
  ]))
  const tabs = readStoredQueryTabs()
  assert.deepEqual(tabs.map(tab => tab.id), ['query-2'])
  assert.equal(tabs[0].title, '查询')
  assert.equal(tabs[0].connectionId, 'c1')
})

test('执行历史：写入时按上限截断，读取时丢弃空 SQL', () => {
  const list: RunRecord[] = Array.from({ length: MAX_HISTORY + 5 }, (_, index) => ({
    id: `run-${index + 1}`,
    at: '',
    timestamp: index,
    elapsed: '1ms',
    rows: 0,
    sql: `SELECT ${index};`,
    ok: true,
    connection: '',
    database: '',
  }))
  writeStoredHistory(list)
  const parsed = JSON.parse(store.get('dataforge.queryHistory') || '[]')
  assert.equal(parsed.length, MAX_HISTORY)

  store.set('dataforge.queryHistory', JSON.stringify([{ id: 'x', sql: '  ' }, { id: 'y', sql: 'SELECT 1' }]))
  assert.deepEqual(readStoredHistory().map(item => item.id), ['y'])
})

/** 只用到视图相关字段，其余按 TableTab 结构补空值 */
function tableTab(): TableTab {
  return {
    id: 't1', kind: 'table', title: 'users', table: 'users', database: 'demo', connectionId: 'c1',
    page: 1, pageSize: 50, total: 0, orderBy: [], filters: [], columnWidths: {}, hiddenColumns: [],
    conflictRows: [], committing: false, commitUnknown: false, view: 'data', structureLoading: false,
    structureError: '', loading: false, error: '', draft: { rows: {}, inserts: [] },
    result: {
      rawSets: [], activeSetIndex: 0, selectedIndex: 0, elapsed: '—', target: 'demo.users',
      messages: [], running: false, streaming: false, truncated: false, requestId: '', resultTab: 'result',
    },
  }
}

test('表视图：兼容旧版单列排序，并纠正过窄的列宽', () => {
  store.set('dataforge.view.c1::demo::users', JSON.stringify({
    filters: [{ column: 'name', operator: 'contains', value: 'a' }, { column: '', operator: 'equals', value: '' }],
    orderBy: { column: 'id', direction: 'desc' },
    hiddenColumns: ['secret'],
    columnWidths: { id: 12, name: 240 },
  }))
  const tab = tableTab()
  restoreTableViewState(tab)
  assert.deepEqual(tab.filters, [{ column: 'name', operator: 'contains', value: 'a' }])
  assert.deepEqual(tab.orderBy, [{ column: 'id', direction: 'desc' }])
  assert.deepEqual(tab.hiddenColumns, ['secret'])
  assert.deepEqual(tab.columnWidths, { id: 80, name: 240 })
})

test('表视图：写入后可按同一 连接+库+表 键读回', () => {
  const tab = tableTab()
  tab.filters = [{ column: 'name', operator: 'equals', value: 'bob' }]
  tab.orderBy = [{ column: 'id', direction: 'asc' }]
  tab.columnWidths = { id: 120 }
  persistTableViewState(tab)

  const restored = tableTab()
  restoreTableViewState(restored)
  assert.deepEqual(restored.filters, tab.filters)
  assert.deepEqual(restored.orderBy, tab.orderBy)
  assert.deepEqual(restored.columnWidths, tab.columnWidths)
})

// 放在最后：写入失败提示在模块内只触发一次
test('存储写入失败：通知一次，同会话后续失败不重复提示', () => {
  let calls = 0
  setStorageFailureHandler(() => { calls += 1 })
  const target = globalThis.localStorage
  const original = target.setItem
  target.setItem = () => { throw new Error('QuotaExceededError') }
  try {
    writeStoredHistory([{
      id: 'run-1', at: '', timestamp: 0, elapsed: '1ms', rows: 0,
      sql: 'SELECT 1', ok: true, connection: '', database: '',
    }])
    persistTableViewState(tableTab())
  } finally {
    target.setItem = original
  }
  assert.equal(calls, 1)
})
