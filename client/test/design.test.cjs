/**
 * DDL 生成与设计器校验的单元测试。
 * 这些逻辑决定了最终发到 MySQL 的语句，改动风险最高，因此不依赖数据库、纯字符串输入输出。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  designIdent,
  designName,
  designColumnDefinition,
  normalizeDesignPayload,
  currentDesignColumn,
  designSignature,
  buildCreatePlan,
  buildAlterPlan,
  buildImportStatement,
  buildOrderBy,
} = require('../electron/db.cjs').__testing

/** 设计器里的一列，只覆盖用例关心的字段 */
function column(over = {}) {
  return {
    name: 'id',
    dataType: 'int',
    length: '',
    values: [],
    unsigned: false,
    nullable: false,
    defaultMode: 'none',
    defaultValue: '',
    autoIncrement: false,
    onUpdate: false,
    comment: '',
    characterSet: null,
    collation: null,
    generated: false,
    generatedKind: 'virtual',
    generationExpression: '',
    ...over,
  }
}

function payload(over = {}) {
  return normalizeDesignPayload({
    isNew: true,
    database: 'app',
    table: 'users',
    columns: [column({ name: 'id', autoIncrement: true })],
    primaryKey: ['id'],
    indexes: [],
    foreignKeys: [],
    checks: [],
    ...over,
  })
}

/** tableStructure() 返回的“当前表结构”形态 */
function currentTable(over = {}) {
  return {
    columns: [
      { name: 'id', dataType: 'int', columnType: 'int(11)', nullable: false, autoIncrement: true, defaultValue: null, comment: '' },
      { name: 'name', dataType: 'varchar', columnType: 'varchar(32)', nullable: true, defaultValue: null, comment: '' },
    ],
    indexes: [
      { name: 'PRIMARY', primary: true, unique: true, type: 'BTREE', columns: [{ name: 'id' }] },
    ],
    foreignKeys: [],
    checks: [],
    engine: 'InnoDB',
    rowFormat: 'Dynamic',
    charset: 'utf8mb4',
    collation: 'utf8mb4_general_ci',
    comment: '',
    ...over,
  }
}

/** 基于当前结构构造一次“只改一处”的 ALTER 载荷 */
function alterPayload(current, edit = {}) {
  return normalizeDesignPayload({
    isNew: false,
    database: 'app',
    table: 'users',
    originalTable: 'users',
    columns: current.columns.map(item => ({
      ...currentDesignColumn(item),
      originalName: item.name,
      ...(edit[item.name] || {}),
    })),
    primaryKey: current.indexes.find(index => index.primary)?.columns.map(item => item.name) ?? [],
    indexes: current.indexes.filter(index => !index.primary).map(index => ({
      originalName: index.name,
      name: index.name,
      unique: Boolean(index.unique),
      columns: index.columns.map(item => item.name),
      kind: 'normal',
      using: 'BTREE',
      prefixes: index.columns.map(item => item.subPart ?? null),
    })),
    foreignKeys: (current.foreignKeys || []).map(foreign => ({
      originalName: foreign.name,
      name: foreign.name,
      columns: foreign.columns,
      refDatabase: foreign.refDatabase,
      refTable: foreign.refTable,
      refColumns: foreign.refColumns,
      onUpdate: foreign.onUpdate,
      onDelete: foreign.onDelete,
    })),
    checks: (current.checks || []).map(check => ({
      originalName: check.name,
      name: check.name,
      expression: check.expression,
      enforced: check.enforced !== false,
    })),
    engine: current.engine,
    rowFormat: String(current.rowFormat || '').toUpperCase(),
    charset: current.charset,
    collation: current.collation,
    comment: current.comment,
    originalColumns: current.columns.map(item => item.name),
    originalIndexes: current.indexes.map(item => item.name),
  })
}

test('标识符与名称：反引号转义、长度与空值校验', () => {
  assert.equal(designIdent('a`b'), '`a``b`')
  assert.equal(designIdent('普通名字'), '`普通名字`')
  assert.equal(designName('  users  ', '表'), 'users')
  assert.throws(() => designName('', '表'), /表名称不能为空/)
  assert.throws(() => designName('a'.repeat(65), '表'), /不能超过 64 个字符/)
})

test('新建表：主键、自增、默认引擎', () => {
  const plan = buildCreatePlan(payload())
  assert.equal(plan.statements.length, 1)
  const sql = plan.statements[0]
  assert.match(sql, /CREATE TABLE `app`\.`users`/)
  assert.match(sql, /`id` int NOT NULL AUTO_INCREMENT/)
  assert.match(sql, /PRIMARY KEY \(`id`\)/)
  assert.match(sql, /\) ENGINE=InnoDB;/)
  assert.equal(plan.isNew, true)
})

test('新建表：引擎、行格式、字符集与注释', () => {
  const plan = buildCreatePlan(payload({
    engine: 'MyISAM',
    rowFormat: 'COMPRESSED',
    charset: 'utf8mb4',
    collation: 'utf8mb4_bin',
    comment: "it's a table",
  }))
  const sql = plan.statements[0]
  assert.match(sql, /ENGINE=MyISAM/)
  assert.match(sql, /DEFAULT CHARACTER SET utf8mb4/)
  assert.match(sql, /COLLATE utf8mb4_bin/)
  assert.match(sql, /ROW_FORMAT=COMPRESSED/)
  assert.match(sql, /COMMENT='it''s a table'/)
})

test('新建表：生成列 VIRTUAL / STORED 与非法组合', () => {
  const virtual = buildCreatePlan(payload({
    columns: [
      column({ name: 'id', autoIncrement: true }),
      column({ name: 'name', dataType: 'varchar', length: '32', nullable: true }),
      column({
        name: 'name_len',
        dataType: 'int',
        nullable: true,
        generated: true,
        generationExpression: 'char_length(`name`)',
      }),
    ],
  })).statements[0]
  assert.match(virtual, /GENERATED ALWAYS AS \(char_length\(`name`\)\) VIRTUAL/)

  const stored = buildCreatePlan(payload({
    columns: [
      column({ name: 'id', autoIncrement: true }),
      column({
        name: 'calc',
        dataType: 'int',
        nullable: true,
        generated: true,
        generatedKind: 'stored',
        generationExpression: '1 + 1',
      }),
    ],
  })).statements[0]
  assert.match(stored, /GENERATED ALWAYS AS \(1 \+ 1\) STORED/)

  // 生成列不能自增（要求同时属于主键，才能走到列定义这一步）、不能有默认值、必须有表达式
  const autoInc = payload({
    columns: [
      column({ name: 'bad', dataType: 'int', generated: true, generationExpression: '1', autoIncrement: true }),
    ],
    primaryKey: ['bad'],
  })
  assert.throws(() => buildCreatePlan(autoInc), /生成列 bad 不能自增/)
  assert.throws(() => buildCreatePlan(payload({
    columns: [
      column({ name: 'bad', dataType: 'int', generated: true, generationExpression: '1', defaultMode: 'value', defaultValue: '1' }),
    ],
    primaryKey: [],
  })), /不能设置默认值/)
  assert.throws(() => buildCreatePlan(payload({
    columns: [column({ name: 'bad', dataType: 'int', generated: true, generationExpression: '' })],
    primaryKey: [],
  })), /需要填写表达式/)
})

test('索引：前缀长度、FULLTEXT、SPATIAL 与非法前缀', () => {
  const plan = buildCreatePlan(payload({
    columns: [
      column({ name: 'id', autoIncrement: true }),
      column({ name: 'name', dataType: 'varchar', length: '128', nullable: true }),
      column({ name: 'body', dataType: 'text', nullable: true }),
      column({ name: 'geo', dataType: 'json', nullable: false }),
    ],
    indexes: [
      { name: 'idx_name', unique: false, columns: ['name'], kind: 'normal', using: 'BTREE', prefixes: [10] },
      { name: 'ft_body', unique: false, columns: ['body'], kind: 'fulltext', using: '', prefixes: [null] },
      { name: 'sp_geo', unique: false, columns: ['geo'], kind: 'spatial', using: '', prefixes: [null] },
    ],
  })).statements[0]

  assert.match(plan, /KEY `idx_name` \(`name`\(10\)\) USING BTREE/)
  assert.match(plan, /FULLTEXT KEY `ft_body` \(`body`\)/)
  assert.match(plan, /SPATIAL KEY `sp_geo` \(`geo`\)/)
  // FULLTEXT / SPATIAL 不能被标成 UNIQUE
  assert.doesNotMatch(plan, /UNIQUE (FULLTEXT|SPATIAL)/)

  // 整型列不接受前缀长度
  assert.throws(() => normalizeDesignPayload({
    isNew: true, database: 'app', table: 't',
    columns: [column({ name: 'id', dataType: 'int' })],
    primaryKey: [],
    indexes: [{ name: 'idx_id', columns: ['id'], prefixes: [4] }],
    foreignKeys: [],
    checks: [],
  }), /不需要前缀长度/)

  // 空间索引要求 NOT NULL
  assert.throws(() => normalizeDesignPayload({
    isNew: true, database: 'app', table: 't',
    columns: [column({ name: 'geo', dataType: 'json', nullable: true })],
    primaryKey: [],
    indexes: [{ name: 'sp_geo', columns: ['geo'], kind: 'spatial' }],
    foreignKeys: [],
    checks: [],
  }), /必须为 NOT NULL/)
})

test('CHECK 约束：NOT ENFORCED 与表达式校验', () => {
  const plan = buildCreatePlan(payload({
    checks: [
      { name: 'chk_age', expression: '`age` >= 0', enforced: true },
      { name: 'chk_skip', expression: '`age` < 200', enforced: false },
    ],
  })).statements[0]
  assert.match(plan, /CONSTRAINT `chk_age` CHECK \(`age` >= 0\)/)
  assert.match(plan, /CONSTRAINT `chk_skip` CHECK \(`age` < 200\) NOT ENFORCED/)

  assert.throws(() => normalizeDesignPayload(payload({
    checks: [{ name: 'chk_bad', expression: '`a` > 0; drop table x', enforced: true }],
  })), /不能包含分号/)
  assert.throws(() => normalizeDesignPayload(payload({
    checks: [{ name: 'chk_empty', expression: '  ', enforced: true }],
  })), /需要填写表达式/)
})

test('载荷校验：重复字段、未知主键、自增类型与索引重名', () => {
  assert.throws(() => normalizeDesignPayload({
    isNew: true, database: 'app', table: 't',
    columns: [column({ name: 'id' }), column({ name: 'ID' })],
    primaryKey: [], indexes: [], foreignKeys: [], checks: [],
  }), /字段 ID 重复/)

  assert.throws(() => normalizeDesignPayload({
    isNew: true, database: 'app', table: 't',
    columns: [column({ name: 'id' })],
    primaryKey: ['missing'], indexes: [], foreignKeys: [], checks: [],
  }), /主键字段 missing 不存在/)

  assert.throws(() => normalizeDesignPayload({
    isNew: true, database: 'app', table: 't',
    columns: [column({ name: 'code', dataType: 'varchar', length: '8', autoIncrement: true })],
    primaryKey: ['code'], indexes: [], foreignKeys: [], checks: [],
  }), /不是整数类型，不能自增/)

  assert.throws(() => normalizeDesignPayload({
    isNew: true, database: 'app', table: 't',
    columns: [column({ name: 'id' })],
    primaryKey: ['id'],
    indexes: [{ name: 'idx_a', columns: ['id'] }, { name: 'IDX_A', columns: ['id'] }],
    foreignKeys: [], checks: [],
  }), /索引 IDX_A 重复/)
})

test('ALTER：结构未变化时不生成语句', () => {
  const current = currentTable()
  const plan = buildAlterPlan(current, alterPayload(current))
  assert.deepEqual(plan.statements, [])
  assert.equal(plan.isNew, false)
})

test('ALTER：MySQL 的 int(11) 显示宽度不应被当成类型变更', () => {
  const current = currentTable()
  assert.equal(currentDesignColumn(current.columns[0]).length, '')
  const plan = buildAlterPlan(current, alterPayload(current))
  assert.deepEqual(plan.statements, [])
})

test('ALTER：改长度 / 加列 / 删列', () => {
  const current = currentTable()

  const widened = buildAlterPlan(current, alterPayload(current, { name: { length: '64' } }))
  assert.equal(widened.statements.length, 1)
  assert.match(widened.statements[0], /CHANGE COLUMN `name` `name` varchar\(64\)/)

  const added = normalizeDesignPayload({
    isNew: false, database: 'app', table: 'users', originalTable: 'users',
    columns: [
      { ...currentDesignColumn(current.columns[0]), originalName: 'id' },
      { ...currentDesignColumn(current.columns[1]), originalName: 'name' },
      { name: 'email', dataType: 'varchar', length: '120', nullable: true },
    ],
    primaryKey: ['id'], indexes: [], foreignKeys: [], checks: [],
    engine: 'InnoDB', rowFormat: 'DYNAMIC', charset: 'utf8mb4', collation: 'utf8mb4_general_ci',
    originalColumns: ['id', 'name'], originalIndexes: [],
  })
  const addPlan = buildAlterPlan(current, added)
  assert.match(addPlan.statements[0], /ADD COLUMN `email` varchar\(120\) NULL/)

  const removed = normalizeDesignPayload({
    isNew: false, database: 'app', table: 'users', originalTable: 'users',
    columns: [{ ...currentDesignColumn(current.columns[0]), originalName: 'id' }],
    primaryKey: ['id'], indexes: [], foreignKeys: [], checks: [],
    engine: 'InnoDB', rowFormat: 'DYNAMIC', charset: 'utf8mb4', collation: 'utf8mb4_general_ci',
    originalColumns: ['id', 'name'], originalIndexes: [],
  })
  const dropPlan = buildAlterPlan(current, removed)
  assert.match(dropPlan.statements[0], /DROP COLUMN `name`/)
  assert.ok(dropPlan.warnings.some(text => /将删除字段 name/.test(text)))
})

test('ALTER：重命名表与切换引擎', () => {
  const current = currentTable()
  const renamed = alterPayload(current)
  renamed.table = 'users_new'
  const plan = buildAlterPlan(current, renamed)
  assert.match(plan.statements[0], /RENAME TO `app`\.`users_new`/)
  assert.equal(plan.renamed, true)

  const engine = alterPayload(current)
  engine.engine = 'MyISAM'
  const enginePlan = buildAlterPlan(current, engine)
  assert.match(enginePlan.statements[0], /ENGINE = MyISAM/)
  assert.ok(enginePlan.warnings.some(text => /存储引擎改为 MyISAM/.test(text)))
})

test('ALTER：同名外键必须拆成「先删 → 再改 → 再加」三条语句', () => {
  const foreign = {
    name: 'fk_parent',
    columns: ['parent_id'],
    refDatabase: 'app',
    refTable: 'parent',
    refColumns: ['id'],
    onUpdate: 'RESTRICT',
    onDelete: 'CASCADE',
  }
  const current = currentTable({
    columns: [
      ...currentTable().columns,
      { name: 'parent_id', dataType: 'int', columnType: 'int(11)', nullable: true, defaultValue: null, comment: '' },
    ],
    indexes: [
      ...currentTable().indexes,
      { name: 'idx_parent', primary: false, unique: false, type: 'BTREE', columns: [{ name: 'parent_id' }] },
    ],
    foreignKeys: [foreign],
  })

  const base = alterPayload(current)
  base.table = 'users_next'
  // 只改表名不会重建外键，这里同时改 ON DELETE 才能触发「先删后加」
  base.foreignKeys[0].onDelete = 'RESTRICT'
  const plan = buildAlterPlan(current, base)

  assert.equal(plan.statements.length, 3)
  assert.match(plan.statements[0], /DROP FOREIGN KEY `fk_parent`/)
  assert.match(plan.statements[1], /RENAME TO `app`\.`users_next`/)
  assert.match(plan.statements[2], /ADD CONSTRAINT `fk_parent` FOREIGN KEY/)
})

test('ALTER：外键仍在使用的索引不能被删除', () => {
  const current = currentTable({
    columns: [
      ...currentTable().columns,
      { name: 'parent_id', dataType: 'int', columnType: 'int(11)', nullable: true, defaultValue: null, comment: '' },
    ],
    indexes: [
      ...currentTable().indexes,
      { name: 'idx_parent', primary: false, unique: false, type: 'BTREE', columns: [{ name: 'parent_id' }] },
    ],
    foreignKeys: [{
      name: 'fk_parent', columns: ['parent_id'], refDatabase: 'app', refTable: 'parent',
      refColumns: ['id'], onUpdate: 'RESTRICT', onDelete: 'CASCADE',
    }],
  })

  const next = alterPayload(current)
  next.indexes = [] // 用户在设计器里删掉了索引，但外键还在
  const plan = buildAlterPlan(current, next)

  assert.ok(plan.warnings.some(text => /仍被外键使用，已保留/.test(text)))
  assert.ok(!plan.statements.some(sql => /DROP INDEX `idx_parent`/.test(sql)))
})

test('ALTER：生成列改表达式走 DROP + ADD', () => {
  const current = currentTable({
    columns: [
      ...currentTable().columns,
      {
        name: 'name_len', dataType: 'int', columnType: 'int(11)', nullable: true,
        generated: true, extra: 'VIRTUAL GENERATED', generationExpression: 'char_length(`name`)',
      },
    ],
    indexes: [...currentTable().indexes],
  })

  const next = alterPayload(current)
  const target = next.columns.find(item => item.name === 'name_len')
  target.generationExpression = 'char_length(`name`) * 2'
  const plan = buildAlterPlan(current, next)

  assert.ok(plan.statements.some(sql => /DROP COLUMN `name_len`/.test(sql)))
  assert.ok(plan.statements.some(sql => /ADD COLUMN `name_len` int GENERATED ALWAYS AS \(char_length\(`name`\) \* 2\)/.test(sql)))
  assert.ok(plan.warnings.some(text => /先删除再重建/.test(text)))
})


test('导入 SQL：三种冲突策略', () => {
  const q = '`db`.`t`'
  const upsert = buildImportStatement('upsert', q, '`a`, `b`', '?, ?', ['a', 'b'])
  assert.match(upsert([{}]), /INSERT INTO `db`\.`t` \(`a`, `b`\) VALUES \(\?, \?\) ON DUPLICATE KEY UPDATE `a` = VALUES\(`a`\), `b` = VALUES\(`b`\)/)
  // 两行批量：VALUES 元组两个，ON DUPLICATE 只出现一次
  const twoRows = upsert([{}, {}])
  assert.equal((twoRows.match(/\(\?, \?\)/g) || []).length, 2)
  assert.equal((twoRows.match(/ON DUPLICATE KEY UPDATE/g) || []).length, 1)

  const ignore = buildImportStatement('ignore', q, '`a`', '?', ['a'])
  assert.match(ignore([{}]), /INSERT IGNORE INTO/)
  assert.equal(ignore([{}]).includes('ON DUPLICATE'), false)

  const plain = buildImportStatement('insert', q, '`a`', '?', ['a'])
  assert.match(plain([{}]), /^INSERT INTO `db`\.`t` \(`a`\) VALUES \(\?\)$/)
  // 标识符要转义
  const weird = buildImportStatement('upsert', q, '`a``b`', '?', ['a`b'])
  assert.match(weird([{}]), /`a``b` = VALUES\(`a``b`\)/)
})


test('多列排序：数组入参、去重、白名单与决胜列', () => {
  const meta = {
    columns: [{ name: 'id' }, { name: 'name' }, { name: 'created' }, { name: 'score' }],
    primaryKey: ['id'],
    identifier: { columns: ['id'] },
  }

  // 多列 + 去重 + 白名单外剔除
  const multi = buildOrderBy([
    { column: 'name', direction: 'desc' },
    { column: 'created', direction: 'asc' },
    { column: 'name', direction: 'asc' },
    { column: 'evil', direction: 'desc' },
  ], meta)
  assert.equal(multi.sql, ' ORDER BY `name` DESC, `created` ASC, `id` ASC')
  assert.deepEqual(multi.orderBy, [
    { column: 'name', direction: 'desc' },
    { column: 'created', direction: 'asc' },
  ])

  // 兼容旧版单列对象
  const single = buildOrderBy({ column: 'score', direction: 'DESC' }, meta)
  assert.equal(single.sql, ' ORDER BY `score` DESC, `id` ASC')
  assert.deepEqual(single.orderBy, [{ column: 'score', direction: 'desc' }])

  // 无排序：仅决胜列，orderBy 为空数组
  const none = buildOrderBy(null, meta)
  assert.equal(none.sql, ' ORDER BY `id` ASC')
  assert.deepEqual(none.orderBy, [])

  // 方向只允许 asc/desc
  const weird = buildOrderBy([{ column: 'name', direction: 'DROP TABLE' }], meta)
  assert.equal(weird.sql, ' ORDER BY `name` ASC, `id` ASC')

  // 无主键表：决胜列用第一列兜底
  const noPk = buildOrderBy([], { columns: meta.columns, primaryKey: [], identifier: null })
  assert.equal(noPk.sql, ' ORDER BY `id` ASC')
})
