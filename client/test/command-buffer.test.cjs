/**
 * 终端行缓冲测试：审计记录的命令必须与用户实际提交的行一致，
 * 否则事后复盘会漏命令或把转义序列混进记录。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { feed } = require('../electron/command-buffer.cjs')

test('回车提交一行，缓冲清空', () => {
  const result = feed('', 'ls -la\r')
  assert.deepEqual(result.lines, ['ls -la'])
  assert.equal(result.buffer, '')
})

test('跨多次输入的按键会拼成同一行', () => {
  let state = feed('', 'ls')
  assert.deepEqual(state.lines, [])
  assert.equal(state.buffer, 'ls')

  state = feed(state.buffer, ' -la')
  assert.deepEqual(state.lines, [])
  assert.equal(state.buffer, 'ls -la')

  state = feed(state.buffer, '\r')
  assert.deepEqual(state.lines, ['ls -la'])
  assert.equal(state.buffer, '')
})

test('粘贴多行命令时逐行返回', () => {
  const { lines } = feed('', 'cd /tmp\rls\rpwd\r')
  assert.deepEqual(lines, ['cd /tmp', 'ls', 'pwd'])
})

test('CRLF 只算一次回车，不会多记一条', () => {
  const { lines } = feed('', 'whoami\r\n')
  assert.deepEqual(lines, ['whoami'])
})

test('退格与 Ctrl+U 会修正或清空当前行', () => {
  assert.deepEqual(feed('', 'lss\x7f\r').lines, ['ls'])
  assert.deepEqual(feed('', 'garbage\x15ls\r').lines, ['ls'])
  assert.deepEqual(feed('', 'oops\x03ls\r').lines, ['ls'])
})

test('方向键等 ANSI 序列不会写进缓冲', () => {
  const { lines } = feed('', 'ls\x1b[A\x1b[D\r')
  assert.deepEqual(lines, ['ls'])
})

test('Tab 记为空格，控制字符被忽略', () => {
  const { lines } = feed('', 'ls\t\x01-la\r')
  assert.deepEqual(lines, ['ls -la'])
})

test('空回车产生空行（由调用方过滤）', () => {
  const { lines } = feed('', '\r')
  assert.deepEqual(lines, [''])
})

test('超长输入被截断，不会无限增长', () => {
  const long = 'a'.repeat(6000)
  const state = feed('', long)
  assert.equal(state.buffer.length, 4096)
})
