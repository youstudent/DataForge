/**
 * IPC 通道清单回归：主进程入口按域拆到 electron/ipc/*，这里保证拆分前后通道不增不漏。
 * 新增通道时先在对应域模块注册，再把渠道名补进这份清单。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const electronDir = path.join(__dirname, '..', 'electron')
const files = [
  path.join(electronDir, 'main.cjs'),
  ...fs.readdirSync(path.join(electronDir, 'ipc'))
    .filter(name => name.endsWith('.cjs'))
    .map(name => path.join(electronDir, 'ipc', name)),
]

const EXPECTED = [
  'ai:cancel', 'ai:chat', 'ai:config-get', 'ai:config-save', 'ai:key-clear', 'ai:key-has', 'ai:key-set', 'ai:test',
  'ai:write-approve', 'ai:write-reject',
  'api-globals:load', 'api-globals:save', 'api-store:load', 'api-store:save', 'app:info',
  'capture:cert-export', 'capture:cert-info', 'capture:cert-install', 'capture:cert-regenerate',
  'capture:cert-uninstall', 'capture:clear', 'capture:info', 'capture:list', 'capture:start', 'capture:stop',
  'config:load', 'config:save', 'cookies:clear', 'cookies:list', 'cookies:remove',
  'credential:clear', 'credential:clear-all', 'credential:has', 'credential:set',
  'csv:pick', 'csv:preview', 'csv:release',
  'db:character-sets', 'db:connect', 'db:create-view', 'db:database-charset-apply',
  'db:database-charset-preview', 'db:databases', 'db:disconnect', 'db:drop-database',
  'db:object-apply', 'db:object-create', 'db:object-definition', 'db:object-drop', 'db:objects',
  'db:query-cancel', 'db:query-start', 'db:redis-key-action', 'db:redis-key-meta', 'db:redis-key-value',
  'db:redis-select', 'db:redis-stream-start', 'db:redis-stream-stop',
  'db:table-action', 'db:table-commit', 'db:table-convert-charset-apply', 'db:table-convert-charset-preview',
  'db:table-design-apply', 'db:table-design-preview', 'db:table-export', 'db:table-import',
  'db:table-meta', 'db:table-page', 'db:table-structure', 'db:test', 'db:transaction',
  'export:cancel', 'export:chunk', 'export:end', 'export:start',
  'file:open-text', 'file:pick-upload', 'file:release-upload', 'file:save-text',
  'http:cancel', 'http:request',
  'loadtest:start', 'loadtest:state', 'loadtest:stop',
  'ops:audit-clear', 'ops:audit-export', 'ops:audit-query', 'ops:audit-record', 'ops:connect',
  'ops:disconnect', 'ops:export-connections', 'ops:host-key-forget', 'ops:host-key-inspect',
  'ops:host-key-trust', 'ops:import-connections', 'ops:overview', 'ops:pick-key', 'ops:resize',
  'ops:sftp-cancel', 'ops:sftp-download', 'ops:sftp-home', 'ops:sftp-list', 'ops:sftp-mkdir',
  'ops:sftp-remove', 'ops:sftp-upload', 'ops:test', 'ops:write',
  'sessions:list', 'sessions:remove', 'sessions:save',
  'sql:open', 'sql:save',
  'sqlite:create-file', 'sqlite:pick-file', 'sqlite:table-design-apply', 'sqlite:table-design-preview',
  'ssh:pick-key', 'task:cancel',
  'update:check', 'update:download', 'update:launch', 'update:show-file',
]

function channelsOf(file) {
  const text = fs.readFileSync(file, 'utf8')
  return [...text.matchAll(/handle\('([^']+)'/g)].map(match => match[1])
}

test('IPC 通道：拆分后与基线清单完全一致且没有重复注册', () => {
  const registered = files.flatMap(channelsOf)
  const unique = [...new Set(registered)]

  assert.deepEqual(
    unique.filter(name => !EXPECTED.includes(name)),
    [],
    '出现未登记的 IPC 通道',
  )
  assert.deepEqual(
    EXPECTED.filter(name => !unique.includes(name)),
    [],
    '有 IPC 通道在拆分后丢失',
  )
  const duplicated = unique.filter(name => registered.filter(item => item === name).length > 1)
  assert.deepEqual(duplicated, [], '同一通道被重复注册')
})

test('IPC 通道：主进程入口只保留设置同步监听，其余按域注册', () => {
  const main = fs.readFileSync(path.join(electronDir, 'main.cjs'), 'utf8')
  assert.match(main, /on\('settings:sync'/)
  assert.equal(channelsOf(path.join(electronDir, 'main.cjs')).length, 0)
  const modules = fs.readdirSync(path.join(electronDir, 'ipc')).filter(name => name.endsWith('.cjs'))
  assert.deepEqual(modules.sort(), ['ai.cjs', 'app.cjs', 'db.cjs', 'files.cjs', 'net.cjs', 'ops.cjs', 'update.cjs'])
})
