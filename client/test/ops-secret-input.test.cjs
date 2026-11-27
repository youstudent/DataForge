/**
 * 终端审计的密码输入识别：sudo / ssh / mysql 在提示符处输入的密码不会回显，
 * 但行缓冲仍会拿到按键；这里回归「认出密码提示后，下一条提交的行不写进审计」。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const { isPasswordPrompt, trackPrompt, consumeSecret } = require('../electron/ops.cjs').__testing

test('识别常见密码提示符', () => {
  for (const text of [
    '[sudo] password for deploy: ',
    'Password:',
    "deploy@10.0.0.5's password: ",
    'Enter passphrase for key /home/u/.ssh/id_ed25519: ',
    '请输入密码：',
    'Password for user root: \r\n',
  ]) {
    assert.equal(isPasswordPrompt(text), true, `应识别：${JSON.stringify(text)}`)
  }
})

test('普通输出不误判为密码提示', () => {
  for (const text of [
    'total 12\ndrwxr-xr-x 2 root root 4096 Jan 1 00:00 .\n',
    '$ ',
    'Last login: Mon Jan 1 00:00:00 2026 from 10.0.0.1\n',
    'nginx: password file not found\n',
    '',
  ]) {
    assert.equal(isPasswordPrompt(text), false, `不应识别：${JSON.stringify(text)}`)
  }
})

test('提示出现后只隐藏下一条提交的行', () => {
  const session = { awaitingSecret: false }
  trackPrompt(session, '[sudo] password for deploy: ')
  assert.equal(session.awaitingSecret, true)

  // 用户输入密码并回车 → 这一行按密码处理
  assert.equal(consumeSecret(session), true)
  // 紧接着输入的下一条命令照常记录
  assert.equal(consumeSecret(session), false)
})

test('提示被后续输出覆盖后，不再误伤下一条命令', () => {
  const session = { awaitingSecret: false }
  trackPrompt(session, 'Password: ')
  assert.equal(session.awaitingSecret, true)
  // 用户取消（Ctrl+C）后 shell 重新打印提示符
  trackPrompt(session, '^C\nroot@host:~# ')
  assert.equal(session.awaitingSecret, false)
  assert.equal(consumeSecret(session), false)
})

test('密码行之后的新提示仍然生效（连续两次 sudo）', () => {
  const session = { awaitingSecret: false }
  trackPrompt(session, 'Password: ')
  assert.equal(consumeSecret(session), true)
  trackPrompt(session, 'Password: ')
  assert.equal(consumeSecret(session), true)
  assert.equal(consumeSecret(session), false)
})
