/**
 * 新建对象入口的 SQL 校验：只允许与类型匹配的 CREATE 语句，
 * 防止把改表、删库等语句从「新建过程」入口执行。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { validateObjectCreate } = require('../electron/db.cjs').__testing

test('新建对象：类型与 CREATE 关键字匹配才放行', () => {
  assert.match(validateObjectCreate('procedure', 'CREATE PROCEDURE `db`.`p`() BEGIN SELECT 1; END'), /^CREATE PROCEDURE/)
  assert.match(validateObjectCreate('function', 'create function `db`.`f`() returns int return 1'), /^create function/i)
  assert.match(validateObjectCreate('trigger', 'CREATE TRIGGER `db`.`t` BEFORE INSERT ON `db`.`x` FOR EACH ROW SET NEW.a = 1'), /^CREATE TRIGGER/)
  assert.match(validateObjectCreate('event', 'CREATE EVENT `db`.`e` ON SCHEDULE EVERY 1 DAY DO SELECT 1'), /^CREATE EVENT/)
})

test('新建对象：允许 DEFINER 前缀与前后空白', () => {
  const sql = '  CREATE DEFINER=`root`@`localhost` PROCEDURE `db`.`p`() BEGIN SELECT 1; END  '
  assert.equal(validateObjectCreate('procedure', sql), sql.trim())
})

test('新建对象：类型与语句不一致时拒绝', () => {
  assert.throws(() => validateObjectCreate('procedure', 'CREATE TABLE `db`.`t` (id INT)'), /未能识别为 CREATE PROCEDURE/)
  assert.throws(() => validateObjectCreate('trigger', 'CREATE EVENT `db`.`e` ON SCHEDULE EVERY 1 DAY DO SELECT 1'), /未能识别为 CREATE TRIGGER/)
})

test('新建对象：空定义、非 CREATE、表与视图类型都拒绝', () => {
  assert.throws(() => validateObjectCreate('procedure', '   '), /定义内容为空/)
  assert.throws(() => validateObjectCreate('event', 'DROP EVENT `db`.`e`'), /需要以 CREATE 开头/)
  assert.throws(() => validateObjectCreate('table', 'CREATE TABLE t (id INT)'), /对应的新建入口/)
  assert.throws(() => validateObjectCreate('view', 'CREATE VIEW v AS SELECT 1'), /对应的新建入口/)
})
