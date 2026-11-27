/**
 * Redis 驱动的纯函数测试：协议解析、命令切分与结果映射不依赖真实服务端，
 * 但它们是「输入命令 → 展示结果」这条链路的根基，必须独立回归。
 */
const net = require('node:net')
const test = require('node:test')
const assert = require('node:assert/strict')

const redis = require('../electron/redis.cjs')
const {
  readReply,
  encodeCommand,
  parseCommands,
  parseCommandLine,
  parseDbIndex,
  replyToSet,
  parseVersionNumber,
  normalizeChannels,
  streamEvent,
} = redis.__testing

test('RESP 解析：简单字符串、整数、批量字符串与空值', () => {
  assert.deepEqual(readReply(Buffer.from('+OK\r\n'), 0), { value: 'OK', offset: 5 })
  assert.deepEqual(readReply(Buffer.from(':42\r\n'), 0), { value: 42, offset: 5 })
  assert.deepEqual(readReply(Buffer.from('$3\r\nfoo\r\n'), 0), { value: 'foo', offset: 9 })
  assert.deepEqual(readReply(Buffer.from('$-1\r\n'), 0), { value: null, offset: 5 })
  assert.deepEqual(readReply(Buffer.from('$0\r\n\r\n'), 0), { value: '', offset: 6 })
})

test('RESP 解析：数组按顺序读取并支持嵌套', () => {
  const parsed = readReply(Buffer.from('*2\r\n$1\r\na\r\n*2\r\n:1\r\n:2\r\n'), 0)
  assert.deepEqual(parsed, { value: ['a', [1, 2]], offset: 23 })
})

test('RESP 解析：数据不完整时返回 null 等待下一批', () => {
  assert.equal(readReply(Buffer.from('$5\r\nfoo'), 0), null)
  assert.equal(readReply(Buffer.from('*2\r\n$1\r\na\r\n'), 0), null)
  assert.equal(readReply(Buffer.from('+OK'), 0), null)
})

test('RESP 解析：错误回复带错误码', () => {
  const parsed = readReply(Buffer.from('-WRONGTYPE Operation against a key\r\n'), 0)
  assert.equal(parsed.error.code, 'WRONGTYPE')
  assert.match(parsed.error.message, /Operation against a key/)
})

test('RESP 编码：参数按 UTF-8 字节长度编码', () => {
  const encoded = encodeCommand(['SET', '名字', '值']).toString('utf8')
  assert.equal(encoded, '*3\r\n$3\r\nSET\r\n$6\r\n名字\r\n$3\r\n值\r\n')
})

test('命令解析：空行与注释被跳过', () => {
  const { commands, error } = parseCommands('\n# 注释\nPING\n\n-- 也是注释\nDBSIZE\n')
  assert.equal(error, undefined)
  assert.deepEqual(commands, [['PING'], ['DBSIZE']])
})

test('命令解析：引号包裹参数与转义', () => {
  assert.deepEqual(parseCommandLine('SET greeting "hello world"'), ['SET', 'greeting', 'hello world'])
  assert.deepEqual(parseCommandLine('SET a "line\\nbreak"'), ['SET', 'a', 'line\nbreak'])
  assert.deepEqual(parseCommandLine("SET a 'it\\'s'"), ['SET', 'a', "it's"])
})

test('命令解析：引号未闭合时返回带行号的错误', () => {
  const result = parseCommands('PING\nSET a "未闭合')
  assert.deepEqual(result.commands, [])
  assert.match(result.error, /第 2 行/)
})

test('DB 索引解析：空值按 0，支持 db 前缀', () => {
  assert.deepEqual(parseDbIndex(''), { ok: true, index: 0 })
  assert.deepEqual(parseDbIndex('3'), { ok: true, index: 3 })
  assert.deepEqual(parseDbIndex('db5'), { ok: true, index: 5 })
  assert.equal(parseDbIndex('主库').ok, false)
})

test('结果映射：标量命令输出单列', () => {
  assert.deepEqual(replyToSet('PONG', ['PING']), {
    columns: [{ name: 'result', type: 'text' }],
    rows: [['PONG']],
  })
  assert.deepEqual(replyToSet(3, ['DBSIZE']), {
    columns: [{ name: 'result', type: 'number' }],
    rows: [[3]],
  })
  assert.deepEqual(replyToSet(null, ['GET', 'missing']), {
    columns: [{ name: 'result', type: 'text' }],
    rows: [[null]],
  })
})

test('结果映射：HGETALL 输出字段/值两列', () => {
  assert.deepEqual(replyToSet(['name', 'Ada', 'age', '36'], ['HGETALL', 'user:1']), {
    columns: [{ name: 'field', type: 'text' }, { name: 'value', type: 'text' }],
    rows: [['name', 'Ada'], ['age', '36']],
  })
})

test('结果映射：ZRANGE WITHSCORES 输出成员/分值两列', () => {
  assert.deepEqual(replyToSet(['a', '1', 'b', '2'], ['ZRANGE', 'rank', '0', '-1', 'WITHSCORES']), {
    columns: [{ name: 'member', type: 'text' }, { name: 'score', type: 'text' }],
    rows: [['a', '1'], ['b', '2']],
  })
})

test('结果映射：SCAN 显示游标与键', () => {
  assert.deepEqual(replyToSet(['7', ['a', 'b']], ['SCAN', '0']), {
    columns: [{ name: 'cursor', type: 'text' }, { name: 'key', type: 'text' }],
    rows: [['7', ''], ['', 'a'], ['', 'b']],
  })
})

test('结果映射：嵌套数组按表格展示', () => {
  const result = replyToSet([['1-0', ['field', 'value']]], ['XRANGE', 'stream', '-', '+'])
  assert.deepEqual(result.columns, [
    { name: '1', type: 'text' },
    { name: '2', type: 'text' },
  ])
  assert.equal(result.rows[0][0], '1-0')
  assert.equal(result.rows[0][1], '["field","value"]')
})

test('版本号与实时流解析：TYPE 过滤与推送事件', () => {
  assert.equal(parseVersionNumber('7.2.4'), 70204)
  assert.equal(parseVersionNumber('6.0.0'), 60000)
  assert.equal(parseVersionNumber('unknown'), 0)

  assert.deepEqual(normalizeChannels('news, alerts  news').list, ['news', 'alerts'])
  assert.equal(Boolean(normalizeChannels('x'.repeat(300)).error), true)

  assert.deepEqual(streamEvent('subscribe', ['message', 'news', 'hi']), {
    kind: 'message', channel: 'news', payload: 'hi',
  })
  assert.deepEqual(streamEvent('psubscribe', ['pmessage', 'news.ai', 'news.*', 'hi']), {
    kind: 'message', channel: 'news.ai', pattern: 'news.*', payload: 'hi',
  })
  assert.deepEqual(streamEvent('monitor', '1730000000.1 [0 127.0.0.1:1] "PING"'), {
    kind: 'log', text: '1730000000.1 [0 127.0.0.1:1] "PING"',
  })
})

/* --------------------------- 本地假服务端联调 --------------------------- */

function bulk(value) {
  if (value === null) return '$-1\r\n'
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`
}

function array(items) {
  return `*${items.length}\r\n${items.join('')}`
}

/** 只实现测试用到的命令，验证驱动的握手、选库、键浏览与流式结果 */
function startFakeServer() {
  const state = {
    selectedDb: 0,
    lastScanArgs: null,
    lastMemoryArgs: null,
    renamed: null,
    ttlSet: null,
    deleted: null,
    listOps: [],
    subscribed: null,
  }
  const server = net.createServer(socket => {
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const parsed = readReply(buffer, 0)
        if (!parsed) return
        buffer = buffer.subarray(parsed.offset)
        if (parsed.error) continue
        const args = parsed.value.map(value => String(value))
        const command = args[0].toUpperCase()
        let reply = '+OK\r\n'
        if (command === 'PING') reply = '+PONG\r\n'
        else if (command === 'SELECT') state.selectedDb = Number(args[1]) || 0
        else if (command === 'INFO') reply = bulk('redis_version:7.2.4\r\nredis_mode:standalone\r\n')
        else if (command === 'CONFIG') reply = array([bulk('databases'), bulk('16')])
        else if (command === 'SCAN') {
          state.lastScanArgs = args
          const typeIndex = args.indexOf('TYPE')
          const wanted = typeIndex > 0 ? args[typeIndex + 1] : ''
          if (args[1] === '0') {
            const all = [['greeting', 'string'], ['counter', 'hash']]
            const names = all.filter(([, type]) => !wanted || type === wanted).map(([name]) => name)
            reply = array([bulk('12'), array(names.map(bulk))])
          } else {
            // 服务端按 TYPE 过滤时，后续页不应混入其它类型
            reply = array([bulk('0'), array(wanted ? [] : [bulk('extra')])])
          }
        } else if (command === 'TYPE') reply = `+${args[1] === 'greeting' ? 'string' : 'hash'}\r\n`
        else if (command === 'GET') {
          if (args[1] === 'boom') reply = '-WRONGTYPE Operation against a key holding the wrong kind of value\r\n'
          else reply = args[1] === 'greeting' ? bulk('hello') : '$-1\r\n'
        } else if (command === 'GETRANGE') reply = bulk('hello')
        else if (command === 'STRLEN') reply = ':5\r\n'
        else if (command === 'HGETALL' || command === 'HSCAN') {
          reply = command === 'HGETALL'
            ? array([bulk('name'), bulk('Ada')])
            : array([bulk('0'), array([bulk('name'), bulk('Ada'), bulk('age'), bulk('36')])])
        }         else if (command === 'PTTL') reply = args[1] === 'missing' ? ':-2\r\n' : ':-1\r\n'
        else if (command === 'OBJECT') reply = bulk('embstr')
        else if (command === 'MEMORY') {
          state.lastMemoryArgs = args
          reply = ':64\r\n'
        } else if (command === 'HLEN') reply = ':2\r\n'
        else if (command === 'DBSIZE') reply = ':3\r\n'
        else if (command === 'LLEN') reply = ':3\r\n'
        else if (command === 'LINDEX') reply = bulk('b')
        else if (command === 'MULTI') reply = '+OK\r\n'
        else if (command === 'LSET' || command === 'LINSERT') {
          state.listOps.push(args)
          reply = '+QUEUED\r\n'
        } else if (command === 'EXEC') reply = array([bulk('OK'), ':4\r\n', bulk('OK')])
        else if (command === 'SUBSCRIBE' || command === 'PSUBSCRIBE') {
          state.subscribed = args.slice(1)
          reply = array([bulk(command.toLowerCase()), bulk(args[1]), ':1\r\n'])
          setTimeout(() => {
            socket.write(array([bulk('message'), bulk(args[1]), bulk('hello')]))
          }, 30)
        } else if (command === 'MONITOR') {
          reply = '+OK\r\n'
          setTimeout(() => {
            socket.write('+1730000000.5 [0 127.0.0.1:4567] "GET" "greeting"\r\n')
          }, 30)
        }
        else if (command === 'SET' || command === 'PEXPIRE' || command === 'HSET' || command === 'HDEL'
          || command === 'SADD' || command === 'SREM' || command === 'ZADD' || command === 'ZREM'
          || command === 'RPUSH' || command === 'LREM') reply = ':1\r\n'
        else if (command === 'DEL') { state.deleted = args[1]; reply = ':1\r\n' }
        else if (command === 'RENAME') { state.renamed = [args[1], args[2]]; reply = '+OK\r\n' }
        else if (command === 'EXPIRE') { state.ttlSet = [args[1], Number(args[2])]; reply = ':1\r\n' }
        else if (command === 'PERSIST') { state.ttlSet = [args[1], -1]; reply = ':1\r\n' }
        else reply = '-ERR unknown command\r\n'
        socket.write(reply)
      }
    })
    socket.on('error', () => { /* 测试结束时连接可能被主动关闭 */ })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }))
  })
}

test('Redis 驱动：连接、键浏览、命令执行与断开', async () => {
  const { server, state, port } = await startFakeServer()
  const profile = {
    id: 'redis-test',
    name: '本地 Redis',
    host: '127.0.0.1',
    port,
    username: '',
    database: '2',
    source: 'redis',
    ssl: false,
    ssh: false,
  }

  try {
    const tested = await redis.test(profile, '', '', 5)
    assert.equal(tested.ok, true, tested.error)
    assert.equal(tested.version, 'Redis 7.2.4')

    const connected = await redis.connect('redis-test', profile, '', '', 5)
    assert.equal(connected.ok, true, connected.error)
    assert.equal(connected.database, 'db2')
    assert.equal(connected.databases.length, 16)
    assert.equal(redis.has('redis-test'), true)

    const objects = await redis.listObjects('redis-test', 'db1')
    assert.equal(objects.ok, true, objects.error)
    assert.deepEqual(objects.objects.keys.map(key => key.name), ['greeting', 'counter', 'extra'])
    assert.deepEqual(objects.objects.keys.map(key => key.rows), ['string', 'hash', 'hash'])
    assert.deepEqual(objects.objects.keys.map(key => key.ttl), [-1, -1, -1])
    assert.equal(objects.done, true)
    assert.equal(objects.total, 3)
    // 浏览其它 DB 后必须恢复连接原有的选库
    assert.equal(state.selectedDb, 2)

    // SCAN 游标分页：limit 控制单页数量，cursor 原样带回
    const firstPage = await redis.listObjects('redis-test', 'db1', { cursor: '0', limit: 2 })
    assert.equal(firstPage.done, false)
    assert.equal(firstPage.cursor, '12')
    assert.deepEqual(firstPage.objects.keys.map(key => key.name), ['greeting', 'counter'])

    const secondPage = await redis.listObjects('redis-test', 'db1', { cursor: firstPage.cursor, limit: 2 })
    assert.equal(secondPage.done, true)
    assert.deepEqual(secondPage.objects.keys.map(key => key.name), ['extra'])

    await redis.listObjects('redis-test', 'db1', { match: 'user:*', limit: 1 })
    assert.ok(state.lastScanArgs.includes('MATCH'))
    assert.equal(state.lastScanArgs[state.lastScanArgs.indexOf('MATCH') + 1], 'user:*')

    // 类型过滤：Redis 6+ 用 SCAN ... TYPE 交给服务端过滤
    const typed = await redis.listObjects('redis-test', 'db1', { type: 'string' })
    assert.equal(typed.ok, true, typed.error)
    assert.ok(state.lastScanArgs.includes('TYPE'))
    assert.equal(state.lastScanArgs[state.lastScanArgs.indexOf('TYPE') + 1], 'string')
    assert.deepEqual(typed.objects.keys.map(key => key.name), ['greeting'])

    // 大键标记：按需读取 MEMORY USAGE（带 SAMPLES 抽样，避免全量遍历）
    const withMemory = await redis.listObjects('redis-test', 'db1', { withMemory: true, limit: 2 })
    assert.equal(withMemory.ok, true, withMemory.error)
    assert.deepEqual(withMemory.objects.keys.map(key => key.memory), [64, 64])
    assert.ok(state.lastMemoryArgs.includes('SAMPLES'))

    // 键详情：元数据 + 预览
    const stringMeta = await redis.keyMeta('redis-test', 'db1', 'greeting')
    assert.equal(stringMeta.ok, true, stringMeta.error)
    assert.equal(stringMeta.meta.type, 'string')
    assert.equal(stringMeta.meta.ttl, -1)
    assert.equal(stringMeta.meta.encoding, 'embstr')
    assert.equal(stringMeta.meta.memory, 64)
    assert.equal(stringMeta.meta.length, 5)
    assert.deepEqual(stringMeta.meta.preview, { type: 'string', text: 'hello', truncated: false })

    const hashMeta = await redis.keyMeta('redis-test', 'db1', 'counter')
    assert.equal(hashMeta.meta.type, 'hash')
    assert.equal(hashMeta.meta.length, 2)
    assert.deepEqual(hashMeta.meta.preview.columns.map(column => column.name), ['field', 'value'])
    assert.deepEqual(hashMeta.meta.preview.rows, [['name', 'Ada'], ['age', '36']])
    assert.equal(hashMeta.meta.preview.truncated, false)

    const value = await redis.keyValue('redis-test', 'db1', 'greeting')
    assert.equal(value.ok, true, value.error)
    assert.equal(value.value, 'hello')

    // 键操作：TTL / 永久 / 重命名 / 删除，操作后仍恢复原选库
    assert.equal((await redis.keyAction('redis-test', 'db1', 'greeting', 'ttl', 60)).ok, true)
    assert.deepEqual(state.ttlSet, ['greeting', 60])
    assert.equal((await redis.keyAction('redis-test', 'db1', 'greeting', 'persist')).ok, true)
    assert.deepEqual(state.ttlSet, ['greeting', -1])
    assert.equal((await redis.keyAction('redis-test', 'db1', 'greeting', 'rename', 'user:1')).ok, true)
    assert.deepEqual(state.renamed, ['greeting', 'user:1'])
    assert.equal((await redis.keyAction('redis-test', 'db1', 'greeting', 'delete')).ok, true)
    assert.equal(state.deleted, 'greeting')
    assert.equal(state.selectedDb, 2)

    // 值编辑：字符串覆盖保留 TTL，hash/set/zset/list 增删
    const saved = await redis.keyAction('redis-test', 'db1', 'greeting', 'set', { value: 'hello world' })
    assert.equal(saved.ok, true, saved.error)
    assert.equal(saved.affected, 1)
    const hset = await redis.keyAction('redis-test', 'db1', 'counter', 'hset', { field: 'city', value: 'SH' })
    assert.equal(hset.ok, true, hset.error)
    const hdel = await redis.keyAction('redis-test', 'db1', 'counter', 'hdel', { field: 'city' })
    assert.equal(hdel.ok, true, hdel.error)
    for (const [action, payload] of [
      ['sadd', { member: 'a' }],
      ['srem', { member: 'a' }],
      ['zadd', { member: 'a', score: 1.5 }],
      ['zrem', { member: 'a' }],
      ['rpush', { member: 'a' }],
      ['lrem', { member: 'a' }],
    ]) {
      const result = await redis.keyAction('redis-test', 'db1', 'members', action, payload)
      assert.equal(result.ok, true, `${action}: ${result.error}`)
    }

    // list 按下标插入：中间位置用 MULTI 包住「替换 → 插入 → 还原」
    const inserted = await redis.keyAction('redis-test', 'db1', 'queue', 'linsert', { index: 1, member: 'x' })
    assert.equal(inserted.ok, true, inserted.error)
    assert.equal(inserted.affected, 1)
    assert.deepEqual(state.listOps.map(args => args[0]), ['LSET', 'LINSERT', 'LSET'])
    assert.equal(state.listOps[1][4], 'x')
    // 越界下标退化为尾部追加，负数下标直接拒绝
    const appended = await redis.keyAction('redis-test', 'db1', 'queue', 'linsert', { index: 9, member: 'tail' })
    assert.equal(appended.ok, true, appended.error)
    const badIndex = await redis.keyAction('redis-test', 'db1', 'queue', 'linsert', { index: -1, member: 'x' })
    assert.equal(badIndex.ok, false)

    async function runCommands(requestId, sql) {
      let settle
      const finished = new Promise(resolve => { settle = resolve })
      const sender = {
        send: (channel, payload) => {
          assert.equal(channel, 'db:stream')
          if (payload.type === 'done' || payload.type === 'error') settle(payload)
        },
      }
      const started = await redis.startQuery({ connectionId: 'redis-test', requestId, sql }, sender)
      assert.equal(started.ok, true, started.error)
      return finished
    }

    const event = await runCommands('req-1', 'PING\nGET greeting\nHGETALL user:1\nGET missing')
    assert.equal(event.type, 'done', event.error)
    assert.equal(event.sets.length, 4)
    assert.deepEqual(event.sets[0].rows, [['PONG']])
    assert.deepEqual(event.sets[1].rows, [['hello']])
    assert.deepEqual(event.sets[2].rows, [['name', 'Ada']])
    assert.deepEqual(event.sets[3].rows, [[null]])
    assert.equal(event.total, 4)
    // 结果集标签使用命令文本
    assert.equal(event.sets[0].statement, 'PING')
    assert.equal(event.sets[3].statement, 'GET missing')
    // done 事件带回当前选库，供前端同步状态栏
    assert.equal(event.database, 'db2')

    // 命令失败：保留已完成结果，失败命令单独标记
    const failedEvent = await runCommands('req-2', 'PING\nGET boom\nDBSIZE')
    assert.equal(failedEvent.type, 'done')
    assert.equal(failedEvent.sets.length, 2)
    assert.equal(failedEvent.sets[1].error, true)
    assert.equal(failedEvent.sets[1].statement, 'GET boom')
    assert.equal(failedEvent.failed.statement, 'GET boom')
    assert.match(failedEvent.failed.error, /类型/)
    assert.match(String(failedEvent.sets[1].rows[0][0]), /WRONGTYPE/)

    // 快速切库
    const switched = await redis.selectDatabaseById('redis-test', 'db1')
    assert.equal(switched.ok, true, switched.error)
    assert.equal(switched.database, 'db1')
    assert.equal(state.selectedDb, 1)
  } finally {
    await redis.disconnect('redis-test')
    await new Promise(resolve => server.close(resolve))
  }
})

test('Redis 实时流：Pub/Sub 与 MONITOR 只读推送', async () => {
  const { server, state, port } = await startFakeServer()
  const profile = {
    id: 'redis-stream',
    name: '本地 Redis 流',
    host: '127.0.0.1',
    port,
    username: '',
    database: '0',
    source: 'redis',
    ssl: false,
    ssh: false,
  }
  const batches = []
  const sender = {
    send: (channel, payload) => {
      assert.equal(channel, 'db:redis-stream')
      batches.push(payload)
    },
  }
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

  try {
    const connected = await redis.connect('redis-stream', profile, '', '', 5)
    assert.equal(connected.ok, true, connected.error)

    const started = await redis.startStream(
      { connectionId: 'redis-stream', streamId: 's1', mode: 'subscribe', channels: ['news'] },
      sender,
    )
    assert.equal(started.ok, true, started.error)
    assert.equal(started.mode, 'subscribe')
    assert.deepEqual(state.subscribed, ['news'])

    await wait(320)
    const events = batches.flatMap(batch => batch.events ?? [])
    assert.ok(
      events.some(event => event.kind === 'message' && event.channel === 'news' && event.payload === 'hello'),
      '应收到频道推送',
    )

    await redis.stopStream('s1')

    // 缺少频道名时直接拒绝，不会向服务端发送任何命令
    const missing = await redis.startStream({ connectionId: 'redis-stream', streamId: 's2', mode: 'subscribe' }, sender)
    assert.equal(missing.ok, false)

    const monitor = await redis.startStream({ connectionId: 'redis-stream', streamId: 's3', mode: 'monitor' }, sender)
    assert.equal(monitor.ok, true, monitor.error)
    await wait(320)
    const logs = batches.flatMap(batch => batch.events ?? []).filter(event => event.kind === 'log')
    assert.ok(logs.some(event => /GET/.test(event.text ?? '')), 'MONITOR 应回显命令')
    await redis.stopStream('s3')
  } finally {
    await redis.disconnect('redis-stream')
    await new Promise(resolve => server.close(resolve))
  }
})
