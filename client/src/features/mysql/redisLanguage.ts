import { StreamLanguage } from '@codemirror/language'
import { tags } from '@lezer/highlight'

/** 会清空数据或改动服务端状态的命令，编辑器中标红提醒 */
export const REDIS_DANGER_COMMANDS = new Set([
  'FLUSHALL', 'FLUSHDB', 'SHUTDOWN', 'DEBUG', 'SWAPDB', 'DEL', 'UNLINK', 'RESET',
])

/** 常用命令与参数提示（覆盖日常场景，未列出的命令仍可执行） */
export const REDIS_COMMANDS: { name: string; hint: string }[] = [
  { name: 'GET', hint: 'key' },
  { name: 'SET', hint: 'key value' },
  { name: 'SETEX', hint: 'key seconds value' },
  { name: 'SETNX', hint: 'key value' },
  { name: 'MSET', hint: 'key value [key value …]' },
  { name: 'MGET', hint: 'key [key …]' },
  { name: 'INCR', hint: 'key' },
  { name: 'INCRBY', hint: 'key increment' },
  { name: 'DECR', hint: 'key' },
  { name: 'DECRBY', hint: 'key decrement' },
  { name: 'APPEND', hint: 'key value' },
  { name: 'STRLEN', hint: 'key' },
  { name: 'GETRANGE', hint: 'key start end' },
  { name: 'HGET', hint: 'key field' },
  { name: 'HSET', hint: 'key field value' },
  { name: 'HDEL', hint: 'key field [field …]' },
  { name: 'HGETALL', hint: 'key' },
  { name: 'HKEYS', hint: 'key' },
  { name: 'HVALS', hint: 'key' },
  { name: 'HLEN', hint: 'key' },
  { name: 'HEXISTS', hint: 'key field' },
  { name: 'HINCRBY', hint: 'key field increment' },
  { name: 'LPUSH', hint: 'key value [value …]' },
  { name: 'RPUSH', hint: 'key value [value …]' },
  { name: 'LPOP', hint: 'key [count]' },
  { name: 'RPOP', hint: 'key [count]' },
  { name: 'LRANGE', hint: 'key start stop' },
  { name: 'LLEN', hint: 'key' },
  { name: 'LINDEX', hint: 'key index' },
  { name: 'LREM', hint: 'key count value' },
  { name: 'LTRIM', hint: 'key start stop' },
  { name: 'SADD', hint: 'key member [member …]' },
  { name: 'SREM', hint: 'key member [member …]' },
  { name: 'SMEMBERS', hint: 'key' },
  { name: 'SCARD', hint: 'key' },
  { name: 'SISMEMBER', hint: 'key member' },
  { name: 'SINTER', hint: 'key [key …]' },
  { name: 'SUNION', hint: 'key [key …]' },
  { name: 'SDIFF', hint: 'key [key …]' },
  { name: 'SPOP', hint: 'key [count]' },
  { name: 'ZADD', hint: 'key score member' },
  { name: 'ZREM', hint: 'key member [member …]' },
  { name: 'ZRANGE', hint: 'key start stop [WITHSCORES]' },
  { name: 'ZREVRANGE', hint: 'key start stop [WITHSCORES]' },
  { name: 'ZSCORE', hint: 'key member' },
  { name: 'ZCARD', hint: 'key' },
  { name: 'ZCOUNT', hint: 'key min max' },
  { name: 'ZINCRBY', hint: 'key increment member' },
  { name: 'ZRANK', hint: 'key member' },
  { name: 'DEL', hint: 'key [key …]' },
  { name: 'UNLINK', hint: 'key [key …]' },
  { name: 'EXISTS', hint: 'key [key …]' },
  { name: 'EXPIRE', hint: 'key seconds' },
  { name: 'PEXPIRE', hint: 'key milliseconds' },
  { name: 'TTL', hint: 'key' },
  { name: 'PTTL', hint: 'key' },
  { name: 'PERSIST', hint: 'key' },
  { name: 'TYPE', hint: 'key' },
  { name: 'RENAME', hint: 'key newkey' },
  { name: 'KEYS', hint: 'pattern' },
  { name: 'SCAN', hint: 'cursor [MATCH pattern] [COUNT count]' },
  { name: 'RANDOMKEY', hint: '' },
  { name: 'DBSIZE', hint: '' },
  { name: 'SELECT', hint: 'index' },
  { name: 'PING', hint: '[message]' },
  { name: 'ECHO', hint: 'message' },
  { name: 'INFO', hint: '[section]' },
  { name: 'CONFIG', hint: 'GET / SET parameter' },
  { name: 'MEMORY', hint: 'USAGE key' },
  { name: 'OBJECT', hint: 'ENCODING / FREQ key' },
  { name: 'CLIENT', hint: 'LIST / GETNAME' },
  { name: 'TIME', hint: '' },
  { name: 'FLUSHDB', hint: '[ASYNC|SYNC]' },
  { name: 'FLUSHALL', hint: '[ASYNC|SYNC]' },
]

function isDanger(name: string) {
  return REDIS_DANGER_COMMANDS.has(name)
}

/** 轻量 Redis 高亮：行首命令、字符串、数字与 # 注释 */
export const redisLanguage = StreamLanguage.define({
  name: 'redis',
  token(stream) {
    stream.eatSpace()
    if (stream.eol()) return null

    if (stream.peek() === '#') {
      stream.skipToEnd()
      return 'comment'
    }

    const quote = stream.peek()
    if (quote === '"' || quote === "'") {
      stream.next()
      while (!stream.eol()) {
        const char = stream.next()
        if (char === '\\') {
          stream.next()
          continue
        }
        if (char === quote) break
      }
      return 'string'
    }

    if (/[0-9]/.test(stream.peek() || '')) {
      stream.eatWhile(/[0-9.eE+-]/)
      return 'number'
    }

    const start = stream.pos
    if (!stream.eatWhile(/[\w.:/$@*-]/)) {
      stream.next()
      return null
    }
    const word = stream.string.slice(start, stream.pos)
    // 行首（之前只有空白）的词按命令对待
    const isCommandPosition = stream.string.slice(0, start).trim() === ''
    if (!isCommandPosition) return null
    const upper = word.toUpperCase()
    if (isDanger(upper)) return 'danger'
    return 'keyword'
  },
  tokenTable: {
    keyword: tags.keyword,
    danger: tags.invalid,
    string: tags.string,
    number: tags.number,
    comment: tags.comment,
  },
})
