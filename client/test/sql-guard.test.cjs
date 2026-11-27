/**
 * AI 写操作 / 只读查询的 SQL 守卫测试。
 * 这是「AI 只能读、写操作必须人工确认」这条边界的第一道闸门，必须独立回归。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const {
  sanitizeSql,
  hasExecutableComment,
  readonlyViolation,
  writeGuard,
} = require('../electron/ai.cjs').__testing

/** 允许执行：返回空字符串 */
function allowed(sql) {
  return readonlyViolation(sql)
}

test('只读守卫：常见只读语句放行', () => {
  for (const sql of [
    'select 1',
    'SELECT * FROM users WHERE id = 1',
    'show tables',
    'desc users',
    'describe users',
    'explain select * from users',
    'explain analyze select * from users',
    'with t as (select 1) select * from t',
    'select 1;',
    'select 1 -- 注释里的 ; 分号不影响',
    '/* 前置注释 */ select 1',
  ]) {
    assert.equal(allowed(sql), '', `应放行：${sql}`)
  }
})

test('只读守卫：写操作、多语句与文件导出被拒绝', () => {
  assert.match(allowed('drop table users'), /仅允许只读查询/)
  assert.match(allowed('update users set a = 1'), /仅允许只读查询/)
  assert.match(allowed('select 1; select 2'), /只允许执行单条 SQL/)
  assert.match(allowed('select 1; drop table users'), /只允许执行单条 SQL/)
  assert.match(allowed('select * from users into outfile "/tmp/x"'), /INTO OUTFILE/)
  assert.match(allowed('with t as (select 1) delete from users'), /检测到写操作/)
  assert.match(allowed('explain delete from users'), /仅允许 EXPLAIN 只读语句/)
  assert.match(allowed(''), /SQL 为空/)
  assert.match(allowed('   '), /SQL 为空/)
  assert.match(allowed('-- 只有注释'), /SQL 为空/)
})

test('只读守卫：可执行注释（/*! … */）一律拦截', () => {
  assert.equal(hasExecutableComment('/*!40101 SET names utf8 */ select 1'), true)
  assert.equal(hasExecutableComment('/* !50000 select 1 */'), true)
  assert.match(allowed('/*!50000 DROP TABLE users */ select 1'), /可执行注释/)

  // 普通注释与字符串里的感叹号不算
  assert.equal(hasExecutableComment('/* 普通注释 */ select 1'), false)
  assert.equal(hasExecutableComment("select '/*! not a comment */'"), false)
  assert.equal(hasExecutableComment('select 1'), false)
})

test('注释清洗：去掉注释，字符串与标识符内容不参与判定', () => {
  assert.match(sanitizeSql('select 1 -- tail'), /^select 1\s*$/)
  assert.match(sanitizeSql('select /* mid */ 1'), /^select\s+1$/)
  assert.match(sanitizeSql('select 1 # hash 注释'), /^select 1\s*$/)

  // 字面量与反引号标识符的内容会被清空，避免把内容当成语句关键字
  assert.equal(sanitizeSql("select 'a -- b'").trim(), "select ''")
  assert.equal(sanitizeSql('select `weird``name` from t').trim(), 'select `` from t')

  // 因此字符串里的分号不会触发「只允许单条 SQL」
  assert.equal(allowed("select 'a;b'"), '')
  assert.equal(allowed('select 1 # 注释里的分号 ; 也不算'), '')
})

test('写操作守卫：风险分级与 WHERE 缺失提示', () => {
  assert.deepEqual(writeGuard('insert into users(name) values ("a")'), { error: '', risk: 'low', whereMissing: false })
  assert.deepEqual(writeGuard('update users set name = "a" where id = 1'), { error: '', risk: 'medium', whereMissing: false })
  assert.deepEqual(writeGuard('update users set name = "a"'), { error: '', risk: 'medium', whereMissing: true })
  assert.deepEqual(writeGuard('delete from users where id = 1'), { error: '', risk: 'medium', whereMissing: false })
  assert.deepEqual(writeGuard('delete from users'), { error: '', risk: 'medium', whereMissing: true })
  assert.equal(writeGuard('alter table users add column a int').risk, 'high')
  assert.equal(writeGuard('drop table users').risk, 'high')
  assert.equal(writeGuard('truncate table users').risk, 'high')
  assert.equal(writeGuard('rename table a to b').risk, 'high')
  assert.equal(writeGuard('create table t (id int)').risk, 'low')
  assert.equal(writeGuard('replace into users(id) values (1)').risk, 'low')
})

test('写操作守卫：高风险与管理类语句直接拒绝', () => {
  assert.match(writeGuard('drop database app').error, /禁止通过 AI 删除数据库/)
  assert.equal(writeGuard('drop database app').risk, 'high')
  assert.match(writeGuard('create user hacker').error, /不支持通过 AI 管理账号/)
  assert.match(writeGuard('alter user root').error, /不支持通过 AI 管理账号或全局配置/)
  assert.match(writeGuard('load data infile "/tmp/a" into table users').error, /禁止通过 AI 加载本地文件/)
  assert.match(writeGuard('select 1').error, /仅支持写操作/)
  assert.match(writeGuard('select * from users into outfile "/tmp/x"').error, /INTO OUTFILE/)
  assert.match(writeGuard('update users set a = 1; drop table users').error, /只允许单条 SQL/)
  assert.match(writeGuard('/*!50000 drop table users */').error, /可执行注释/)
  assert.match(writeGuard('').error, /SQL 为空/)
})

test('写操作守卫：结尾分号与注释不影响判定', () => {
  assert.equal(writeGuard('update users set a = 1 where id = 1;').error, '')
  assert.equal(writeGuard('-- 说明\nupdate users set a = 1 where id = 1').error, '')
  assert.equal(writeGuard('update users set a = 1 where id = 1').whereMissing, false)
})
