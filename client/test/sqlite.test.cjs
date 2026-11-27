/**
 * SQLite 驱动测试：连接本地库文件、查询流式推送、对象树、表数据读写。
 * 全程使用临时目录，不触碰真实用户数据。
 */
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const sqlite = require('../electron/sqlite.cjs')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-sqlite-'))
const file = path.join(dir, 'app.db')
fs.writeFileSync(file, Buffer.alloc(0))

const connectionId = 'sqlite-test'
const events = []
const sender = { send: (channel, payload) => events.push({ channel, payload }) }

/** 取出上一次查询的事件流（去掉 requestId 干扰） */
function streamEvents() {
  return events.map(item => item.payload)
}

function run(requestId, sql) {
  events.length = 0
  return sqlite.startQuery({ connectionId, requestId, sql }, sender)
}

after(async () => {
  await sqlite.disconnect(connectionId)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('SQLite：连接本地库文件并识别版本', async () => {
  const missing = await sqlite.test({ file: path.join(dir, 'missing.db') })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /不存在/)

  const tested = await sqlite.test({ file })
  assert.equal(tested.ok, true, tested.error)
  assert.match(tested.version, /^SQLite \d/)

  const connected = await sqlite.connect(connectionId, { file, name: '测试库', database: 'main' })
  assert.equal(connected.ok, true, connected.error)
  assert.equal(connected.database, 'main')
  assert.deepEqual(connected.databases, ['main'])
  assert.equal(sqlite.has(connectionId), true)
})

test('SQLite：DDL 与流式查询事件', async () => {
  const created = await run('ddl-1', 'CREATE TABLE user (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INTEGER, email TEXT UNIQUE)')
  assert.equal(created.ok, true)

  await run('dml-1', "INSERT INTO user (name, age, email) VALUES ('Ada', 36, 'ada@example.com')")
  await run('dml-2', "INSERT INTO user (name, age, email) VALUES ('Bob', 20, 'bob@example.com')")

  const streamed = await run('select-1', 'SELECT id, name FROM user ORDER BY id')
  assert.equal(streamed.ok, true)

  const payloads = streamEvents()
  const columns = payloads.find(item => item.type === 'columns')
  assert.deepEqual(columns.columns.map(column => column.name), ['id', 'name'])

  const rows = payloads.filter(item => item.type === 'rows').flatMap(item => item.rows)
  assert.deepEqual(rows, [[1, 'Ada'], [2, 'Bob']])

  const done = payloads.find(item => item.type === 'done')
  assert.equal(done.total, 2)
  assert.equal(done.truncated, false)

  // 写语句只上报影响行数
  await run('dml-3', "UPDATE user SET age = 37 WHERE name = 'Ada'")
  const affected = streamEvents().find(item => item.type === 'done')
  assert.equal(affected.affectedRows, 1)
})

test('SQLite：对象树按表 / 视图 / 触发器分组', async () => {
  await run('view-1', 'CREATE VIEW adult AS SELECT id, name FROM user WHERE age >= 18')
  await run('trigger-1', 'CREATE TRIGGER trg_user AFTER INSERT ON user BEGIN SELECT 1; END')

  const result = await sqlite.listObjects(connectionId, 'main')
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(result.objects.tables.map(item => item.name), ['user'])
  assert.equal(result.objects.tables[0].rows, '2')
  assert.deepEqual(result.objects.views.map(item => item.name), ['adult'])
  assert.deepEqual(result.objects.triggers.map(item => item.name), ['trg_user'])
  assert.deepEqual(result.objects.procedures, [])

  const databases = await sqlite.listDatabases(connectionId)
  assert.deepEqual(databases.databases, ['main'])
})

test('SQLite：表元数据、分页、筛选与表结构', async () => {
  const meta = await sqlite.tableMeta(connectionId, 'main', 'user')
  assert.equal(meta.ok, true, meta.error)
  assert.equal(meta.meta.editable, true)
  assert.deepEqual(meta.meta.primaryKey, ['id'])
  assert.deepEqual(meta.meta.identifier.columns, ['id'])
  assert.equal(meta.meta.estimatedRows, 2)

  const page = await sqlite.tablePage({ connectionId, database: 'main', table: 'user', page: 1, pageSize: 10 })
  assert.equal(page.ok, true, page.error)
  assert.deepEqual(page.columns.map(column => column.name), ['id', 'name', 'age', 'email'])
  assert.equal(page.rows.length, 2)
  assert.equal(page.total, 2)

  const filtered = await sqlite.tablePage({
    connectionId,
    database: 'main',
    table: 'user',
    page: 1,
    pageSize: 10,
    filters: [{ column: 'name', operator: 'contains', value: 'ad' }],
  })
  assert.equal(filtered.rows.length, 1)

  const structure = await sqlite.tableStructure(connectionId, 'main', 'user')
  assert.equal(structure.ok, true, structure.error)
  assert.deepEqual(structure.structure.columns.map(column => column.name), ['id', 'name', 'age', 'email'])
  assert.equal(structure.structure.columns[0].autoIncrement, true)
  assert.equal(structure.structure.indexes.some(index => index.primary), true)
  assert.equal(structure.structure.isView, false)
})

test('SQLite：写入校验、冲突检测与对象定义', async () => {
  const committed = await sqlite.tableCommit({
    connectionId,
    database: 'main',
    table: 'user',
    updates: [{
      original: { id: 1, name: 'Ada', age: 37, email: 'ada@example.com' },
      changes: { age: { kind: 'value', value: 38 } },
    }],
    deletes: [{ original: { id: 2, name: 'Bob', age: 20, email: 'bob@example.com' } }],
    inserts: [{ values: { name: { kind: 'value', value: 'Cara' }, age: { kind: 'null' } } }],
  })
  assert.equal(committed.ok, true, committed.error)
  assert.deepEqual(
    { updated: committed.updated, deleted: committed.deleted, inserted: committed.inserted },
    { updated: 1, deleted: 1, inserted: 1 },
  )

  // 原始值与库中记录不一致时必须判为冲突
  const conflict = await sqlite.tableCommit({
    connectionId,
    database: 'main',
    table: 'user',
    updates: [{
      original: { id: 1, name: 'Zed', age: 38, email: 'ada@example.com' },
      changes: { age: { kind: 'value', value: 40 } },
    }],
    deletes: [],
    inserts: [],
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'CONFLICT')

  const definition = await sqlite.objectDefinition(connectionId, { type: 'table', database: 'main', name: 'user' })
  assert.equal(definition.ok, true, definition.error)
  assert.match(definition.sql, /CREATE TABLE user/)

  const view = await sqlite.objectDefinition(connectionId, { type: 'view', database: 'main', name: 'adult' })
  assert.equal(view.ok, true, view.error)
  assert.match(view.sql, /CREATE VIEW adult/)
})

test('SQLite：表操作与只读查询工具', async () => {
  const renamed = await sqlite.tableAction(connectionId, {
    action: 'rename',
    database: 'main',
    table: 'user',
    newName: 'member',
  })
  assert.equal(renamed.ok, true, renamed.error)

  const readonly = await sqlite.runReadonlySelect(connectionId, 'SELECT COUNT(*) AS total FROM member', { maxRows: 10 })
  assert.equal(readonly.ok, true, readonly.error)
  assert.equal(readonly.rows[0][0], 2)

  const denied = await sqlite.runReadonlySelect(connectionId, 'DELETE FROM member', { maxRows: 10 })
  assert.equal(denied.ok, false)

  // 先删视图，否则遗留的失效视图会让后续 ALTER TABLE 无法重解析 schema
  const droppedView = await sqlite.dropObject(connectionId, { type: 'view', database: 'main', name: 'adult' })
  assert.equal(droppedView.ok, true, droppedView.error)
  const dropped = await sqlite.tableAction(connectionId, {
    action: 'drop',
    database: 'main',
    table: 'member',
  })
  assert.equal(dropped.ok, true, dropped.error)
})

test('SQLite：设计器建表、增列与重建表', async () => {
  const design = columns => ({
    connectionId,
    database: 'main',
    table: 'profile',
    isNew: false,
    columns,
  })
  const createColumns = [
    { name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { name: 'nickname', type: 'TEXT', notNull: true },
    { name: 'age', type: 'INTEGER', defaultValue: '0' },
    { name: 'email', type: 'TEXT', unique: true },
  ]

  const createPreview = await sqlite.tableDesignPreview({
    connectionId, database: 'main', table: 'profile', isNew: true, columns: createColumns,
  })
  assert.equal(createPreview.ok, true, createPreview.error)
  assert.match(createPreview.sql, /CREATE TABLE "main"\."profile"/)
  assert.match(createPreview.sql, /"id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL/)

  const created = await sqlite.tableDesignApply({
    connectionId, database: 'main', table: 'profile', isNew: true, columns: createColumns,
  })
  assert.equal(created.ok, true, created.error)

  await run('profile-1', "INSERT INTO profile (nickname, age, email) VALUES ('Neo', 30, 'neo@example.com')")
  await run('profile-2', "INSERT INTO profile (nickname, age, email) VALUES ('Trinity', 28, 'trinity@example.com')")
  await run('profile-3', 'CREATE INDEX idx_profile_age ON profile (age)')

  // 只新增字段：走 ALTER，不重建
  const withCity = createColumns.map(column => ({ ...column, originalName: column.name }))
  withCity.push({ name: 'city', type: 'TEXT' })
  const addPreview = await sqlite.tableDesignPreview(design(withCity))
  assert.equal(addPreview.ok, true, addPreview.error)
  assert.equal(addPreview.rebuild, false)
  assert.match(addPreview.sql, /ADD COLUMN "city" TEXT/)
  const added = await sqlite.tableDesignApply(design(withCity))
  assert.equal(added.ok, true, added.error)

  // 改名 + 改类型 + 删列：必须重建，且数据与索引保留
  const rebuiltColumns = [
    { originalName: 'id', name: 'id', type: 'INTEGER', primaryKey: true, autoIncrement: true },
    { originalName: 'nickname', name: 'display_name', type: 'TEXT', notNull: true },
    { originalName: 'age', name: 'age', type: 'REAL' },
    { name: 'city', type: 'TEXT', defaultValue: "'未知'" },
  ]
  const rebuildPreview = await sqlite.tableDesignPreview(design(rebuiltColumns))
  assert.equal(rebuildPreview.ok, true, rebuildPreview.error)
  assert.equal(rebuildPreview.rebuild, true)
  assert.match(rebuildPreview.sql, /DROP TABLE "main"\."profile"/)
  assert.ok(rebuildPreview.warnings.some(item => item.includes('重建表')))

  const rebuilt = await sqlite.tableDesignApply(design(rebuiltColumns))
  assert.equal(rebuilt.ok, true, rebuilt.error)

  const page = await sqlite.tablePage({ connectionId, database: 'main', table: 'profile', page: 1, pageSize: 10 })
  assert.deepEqual(page.columns.map(column => column.name), ['id', 'display_name', 'age', 'city'])
  assert.equal(page.rows.length, 2)
  assert.equal(page.rows[0][1], 'Neo')
  assert.equal(page.rows[0][3], '未知')

  const structure = await sqlite.tableStructure(connectionId, 'main', 'profile')
  assert.equal(structure.structure.indexes.some(index => index.name === 'idx_profile_age'), true)

  // 不支持的输入必须被拒绝
  const invalid = await sqlite.tableDesignPreview(design([
    { name: 'a', type: 'INTEGER(1); DROP TABLE x', primaryKey: false },
  ]))
  assert.equal(invalid.ok, false)
})

test('SQLite：无主键表用 rowid 修改与删除', async () => {
  await run('note-1', 'CREATE TABLE note (body TEXT)')
  await run('note-2', "INSERT INTO note (body) VALUES ('a'), ('b')")

  const meta = await sqlite.tableMeta(connectionId, 'main', 'note')
  assert.equal(meta.ok, true, meta.error)
  assert.equal(meta.meta.editable, true)
  assert.equal(meta.meta.identifier.kind, 'rowid')
  assert.equal(meta.meta.readOnlyReason, '')

  const page = await sqlite.tablePage({ connectionId, database: 'main', table: 'note', page: 1, pageSize: 10 })
  assert.deepEqual(page.columns.map(column => column.name), ['rowid', 'body'])
  assert.deepEqual(page.rows, [[1, 'a'], [2, 'b']])

  const committed = await sqlite.tableCommit({
    connectionId,
    database: 'main',
    table: 'note',
    updates: [{ original: { rowid: 1, body: 'a' }, changes: { body: { kind: 'value', value: 'aa' } } }],
    deletes: [{ original: { rowid: 2, body: 'b' } }],
    inserts: [],
  })
  assert.equal(committed.ok, true, committed.error)
  assert.equal(committed.updated, 1)
  assert.equal(committed.deleted, 1)

  // rowid 作为行标识不能被改写
  const blocked = await sqlite.tableCommit({
    connectionId,
    database: 'main',
    table: 'note',
    updates: [{ original: { rowid: 1, body: 'aa' }, changes: { rowid: { kind: 'value', value: 9 } } }],
    deletes: [],
    inserts: [],
  })
  assert.equal(blocked.ok, false)

  const after = await sqlite.tablePage({ connectionId, database: 'main', table: 'note', page: 1, pageSize: 10 })
  assert.deepEqual(after.rows, [[1, 'aa']])
})

test('SQLite：CSV 导入支持 insert / ignore / upsert 与取消回滚', async () => {
  await run('imp-1', 'CREATE TABLE imported (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INTEGER, code TEXT UNIQUE)')
  const csvFile = path.join(dir, 'import.csv')
  const base = {
    connectionId,
    database: 'main',
    table: 'imported',
    filePath: csvFile,
    format: 'csv',
    header: true,
    mapping: ['name', 'age', 'code'],
  }
  const fetchRows = async () => {
    const page = await sqlite.tablePage({ connectionId, database: 'main', table: 'imported', page: 1, pageSize: 50 })
    assert.equal(page.ok, true, page.error)
    return page.rows
  }

  fs.writeFileSync(csvFile, 'name,age,code\nAda,36,A1\nBob,20,B1\n', 'utf8')
  // 每批 1 行，验证多批拼接与占位符数量
  const inserted = await sqlite.tableImport({ ...base, conflictMode: 'insert', batchSize: 1 })
  assert.equal(inserted.ok, true, inserted.error)
  assert.equal(inserted.inserted, 2)
  assert.equal((await fetchRows()).length, 2)

  // ignore：重复行跳过，新行照常写入
  fs.writeFileSync(csvFile, 'name,age,code\nAda,99,A1\nCara,28,C1\n', 'utf8')
  const ignored = await sqlite.tableImport({ ...base, conflictMode: 'ignore' })
  assert.equal(ignored.ok, true, ignored.error)
  const rowsAfterIgnore = await fetchRows()
  assert.equal(rowsAfterIgnore.length, 3)
  assert.deepEqual(rowsAfterIgnore.find(row => row[3] === 'A1').slice(1, 3), ['Ada', 36])

  // upsert：冲突行按文件值覆盖
  fs.writeFileSync(csvFile, 'name,age,code\nAda,44,A1\n', 'utf8')
  const upserted = await sqlite.tableImport({ ...base, conflictMode: 'upsert' })
  assert.equal(upserted.ok, true, upserted.error)
  const rowsAfterUpsert = await fetchRows()
  assert.equal(rowsAfterUpsert.length, 3)
  assert.deepEqual(rowsAfterUpsert.find(row => row[3] === 'A1').slice(1, 3), ['Ada', 44])

  // 取消：开始前已标记取消，整批回滚且不落库
  fs.writeFileSync(csvFile, 'name,age,code\nZed,1,Z1\n', 'utf8')
  const cancelled = await sqlite.tableImport({ ...base }, { signal: { cancelled: true } })
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.canceled, true)
  assert.match(cancelled.error, /导入已取消/)
  assert.equal((await fetchRows()).length, 3)

  // 无主键表的 rowid 伪列不能作为导入目标
  fs.writeFileSync(csvFile, 'body\nhello\n', 'utf8')
  const rejected = await sqlite.tableImport({
    ...base, table: 'note', mapping: ['rowid'],
  })
  assert.equal(rejected.ok, false)
  assert.match(rejected.error, /不存在、不可写/)

  // 空文件（只有表头）给出明确提示
  fs.writeFileSync(csvFile, 'name,age,code\n', 'utf8')
  const empty = await sqlite.tableImport({ ...base })
  assert.equal(empty.ok, false)
  assert.match(empty.error, /没有可导入的数据行/)
})
