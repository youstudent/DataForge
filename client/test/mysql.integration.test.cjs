/**
 * MySQL 真实链路测试（默认跳过）。
 *
 * 本地跑：DATAFORGE_TEST_MYSQL=1 npm run test:mysql
 * CI 跑：  workflow 里起一个 mysql:8 服务并设置同样的环境变量。
 *
 * 只允许操作 dataforge_ci_ 前缀的库，避免误删开发者本机的其它数据库。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const db = require('../electron/db.cjs')

const ENABLED = process.env.DATAFORGE_TEST_MYSQL === '1'
const SKIP = ENABLED ? false : '未设置 DATAFORGE_TEST_MYSQL=1，跳过真实数据库测试'
const CONNECTION = 'ci-mysql'
const DATABASE = 'dataforge_ci_' + crypto.randomBytes(4).toString('hex')
const PROFILE = {
  name: 'ci',
  host: process.env.DATAFORGE_TEST_MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.DATAFORGE_TEST_MYSQL_PORT) || 3306,
  username: process.env.DATAFORGE_TEST_MYSQL_USER || 'root',
  database: '',
}
const PASSWORD = process.env.DATAFORGE_TEST_MYSQL_PASSWORD || 'root'

function column(over = {}) {
  return {
    name: 'id', dataType: 'int', length: '', values: [], unsigned: false, nullable: false,
    defaultMode: 'none', defaultValue: '', autoIncrement: false, onUpdate: false, comment: '',
    characterSet: null, collation: null, generated: false, generatedKind: 'virtual', generationExpression: '',
    ...over,
  }
}

test('MySQL 真实链路：连接、建库、设计令牌与 DDL', { skip: SKIP }, async t => {
  assert.match(DATABASE, /^dataforge_ci_/, '测试库必须带 dataforge_ci_ 前缀')

  const connected = await db.connect(CONNECTION, PROFILE, PASSWORD, '', 8)
  assert.equal(connected.ok, true, connected.error)

  try {
    await t.test('建库', async () => {
      const created = await db.runWrite(CONNECTION, `CREATE DATABASE ${DATABASE} DEFAULT CHARACTER SET utf8mb4`)
      assert.equal(created.ok, true, created.error)
    })

    const createPayload = {
      connectionId: CONNECTION,
      database: DATABASE,
      table: 'users',
      isNew: true,
      columns: [
        column({ name: 'id', autoIncrement: true }),
        column({ name: 'name', dataType: 'varchar', length: '32', nullable: true }),
      ],
      primaryKey: ['id'],
      indexes: [{ name: 'idx_name', unique: false, columns: ['name'], kind: 'normal', using: 'BTREE', prefixes: [8] }],
      foreignKeys: [],
      checks: [],
      engine: 'InnoDB',
      rowFormat: 'DYNAMIC',
      charset: 'utf8mb4',
      collation: null,
      comment: '',
    }

    let token = ''

    await t.test('没有预览令牌时拒绝执行 DDL', async () => {
      const denied = await db.tableDesignApply(createPayload)
      assert.equal(denied.ok, false)
      assert.match(denied.error, /需先预览确认/)
    })

    await t.test('预览发放一次性令牌', async () => {
      const preview = await db.tableDesignPreview(createPayload)
      assert.equal(preview.ok, true, preview.error)
      assert.match(preview.applyToken, /^ddl-[0-9a-f]+$/)
      assert.match(preview.sql, /CREATE TABLE/)
      token = preview.applyToken
    })

    await t.test('内容被篡改时令牌失效', async () => {
      const tampered = { ...createPayload, table: 'users_hacked', applyToken: token }
      const denied = await db.tableDesignApply(tampered)
      assert.equal(denied.ok, false)
      assert.match(denied.error, /与预览不一致/)
    })

    await t.test('带令牌执行建表', async () => {
      const applied = await db.tableDesignApply({ ...createPayload, applyToken: token })
      assert.equal(applied.ok, true, applied.error)
      assert.equal(applied.results.length, 1)
    })

    await t.test('同一个令牌不能重复使用', async () => {
      const replay = await db.tableDesignApply({ ...createPayload, applyToken: token })
      assert.equal(replay.ok, false)
      assert.match(replay.error, /需先预览确认/)
    })

    await t.test('表结构与预览一致', async () => {
      const structure = await db.tableStructure(CONNECTION, DATABASE, 'users')
      assert.equal(structure.ok, true, structure.error)
      const names = structure.structure.columns.map(item => item.name)
      assert.deepEqual(names, ['id', 'name'])
      assert.equal(structure.structure.engine, 'InnoDB')
      assert.equal(structure.structure.indexes.some(index => index.name === 'idx_name'), true)
    })

    await t.test('系统库拒绝结构变更', async () => {
      const denied = await db.tableAction(CONNECTION, { action: 'drop', database: 'mysql', table: 'user' })
      assert.equal(denied.ok, false)
      assert.match(denied.error, /系统库 mysql 不允许/)
    })

    await t.test('重命名与删除表', async () => {
      const renamed = await db.tableAction(CONNECTION, {
        action: 'rename', database: DATABASE, table: 'users', newName: 'users_v2',
      })
      assert.equal(renamed.ok, true, renamed.error)

      const dropped = await db.tableAction(CONNECTION, { action: 'drop', database: DATABASE, table: 'users_v2' })
      assert.equal(dropped.ok, true, dropped.error)
    })

    await t.test('分页查询：多列排序', async () => {
      await db.runWrite(CONNECTION, `CREATE TABLE ${DATABASE}.sort_probe (id INT PRIMARY KEY, dept VARCHAR(8), score INT) ENGINE=InnoDB`)
      await db.runWrite(CONNECTION, `INSERT INTO ${DATABASE}.sort_probe VALUES
        (1, 'a', 80), (2, 'b', 90), (3, 'a', 95), (4, 'b', 70), (5, 'a', 80)`)

      const page = await db.tablePage({
        connectionId: CONNECTION, database: DATABASE, table: 'sort_probe',
        page: 1, pageSize: 10,
        orderBy: [{ column: 'dept', direction: 'asc' }, { column: 'score', direction: 'desc' }],
      })
      assert.equal(page.ok, true)
      // dept 升序内 score 降序：a95, a80(id1), a80(id5 决胜), b90, b70
      const deptIndex = page.columns.findIndex(column => column.name === 'dept')
      const scoreIndex = page.columns.findIndex(column => column.name === 'score')
      const idIndex = page.columns.findIndex(column => column.name === 'id')
      const orderKey = row => `${row[deptIndex]}:${row[scoreIndex]}:${row[idIndex]}`
      assert.deepEqual((page.rows ?? []).map(orderKey), ['a:95:3', 'a:80:1', 'a:80:5', 'b:90:2', 'b:70:4'])
      assert.deepEqual(page.orderBy, [
        { column: 'dept', direction: 'asc' },
        { column: 'score', direction: 'desc' },
      ])

      // 白名单外的列会被剔除，不报错
      const safe = await db.tablePage({
        connectionId: CONNECTION, database: DATABASE, table: 'sort_probe',
        page: 1, pageSize: 10,
        orderBy: [{ column: 'passwd', direction: 'asc' }, { column: 'id', direction: 'desc' }],
      })
      assert.equal(safe.ok, true)
      assert.deepEqual(safe.orderBy, [{ column: 'id', direction: 'desc' }])
    })

    await t.test('CSV 导入：三种冲突策略', async () => {
      await db.runWrite(CONNECTION, `CREATE TABLE ${DATABASE}.imp_probe (id INT PRIMARY KEY, name VARCHAR(16)) ENGINE=InnoDB`)
      const file = path.join(os.tmpdir(), `dataforge-imp-${Date.now()}.csv`)
      fs.writeFileSync(file, 'id,name\n1,first\n2,second\n1,updated\n', 'utf8')
      try {
        const base = {
          connectionId: CONNECTION, database: DATABASE, table: 'imp_probe',
          filePath: file, mapping: ['id', 'name'], header: true, delimiter: ',',
          nullAsEmpty: true, batchSize: 100,
        }

        // insert：撞主键整体失败并回滚
        const failed = await db.tableImport({ ...base, conflictMode: 'insert' })
        assert.equal(failed.ok, false)
        assert.match(failed.error, /导入失败/)
        const afterFail = await db.runSelect(CONNECTION, `SELECT COUNT(*) FROM ${DATABASE}.imp_probe`, 10)
        assert.equal(afterFail.rows[0][0], 0)

        // ignore：跳过重复行，id=1 保持 first
        const ignored = await db.tableImport({ ...base, conflictMode: 'ignore' })
        assert.equal(ignored.ok, true)
        assert.equal(ignored.conflictMode, 'ignore')
        const afterIgnore = await db.runSelect(CONNECTION, `SELECT id, name FROM ${DATABASE}.imp_probe ORDER BY id`, 10)
        assert.deepEqual(afterIgnore.rows, [[1, 'first'], [2, 'second']])

        // 清空后 upsert：重复行按 CSV 值覆盖
        await db.runWrite(CONNECTION, `TRUNCATE TABLE ${DATABASE}.imp_probe`)
        const upserted = await db.tableImport({ ...base, conflictMode: 'upsert' })
        assert.equal(upserted.ok, true)
        assert.equal(upserted.inserted, 3)
        const afterUpsert = await db.runSelect(CONNECTION, `SELECT id, name FROM ${DATABASE}.imp_probe ORDER BY id`, 10)
        assert.deepEqual(afterUpsert.rows, [[1, 'updated'], [2, 'second']])
      } finally {
        fs.rmSync(file, { force: true })
        await db.runWrite(CONNECTION, `DROP TABLE IF EXISTS ${DATABASE}.imp_probe`)
      }
    })

    await t.test('只读会话拒绝写语句（数据库层兜底）', async () => {
      await db.runWrite(CONNECTION, `CREATE TABLE ${DATABASE}.ro_probe (id INT PRIMARY KEY, name VARCHAR(8))`)
      await db.runWrite(CONNECTION, `INSERT INTO ${DATABASE}.ro_probe VALUES (1, 'a')`)

      // 表存在且可写，失败必须来自 READ ONLY 事务，而不是「表不存在」
      const blocked = await db.runReadonlySelect(CONNECTION, `UPDATE ${DATABASE}.ro_probe SET name = 'b' WHERE id = 1`, {})
      assert.equal(blocked.ok, false)
      assert.match(String(blocked.error || '') + String(blocked.detail || ''), /READ ONLY|read-only/i)

      // runSelect 返回的是值数组（不是对象）
      const still = await db.runSelect(CONNECTION, `SELECT name FROM ${DATABASE}.ro_probe WHERE id = 1`, 10)
      assert.deepEqual(still.rows[0], ['a'])
    })
  } finally {
    // 无论断言是否失败都清掉测试库
    if (DATABASE.startsWith('dataforge_ci_')) {
      await db.runWrite(CONNECTION, `DROP DATABASE IF EXISTS ${DATABASE}`)
    }
    await db.disconnect(CONNECTION)
  }
})
