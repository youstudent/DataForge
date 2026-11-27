/** Redis 连接下的编辑器辅助：初始命令、按键类型生成查看命令、键名分组与容量格式化 */

export const redisStarter = '# 每行一条 Redis 命令，可用引号包裹带空格的参数\nPING'

const SAFE_KEY = /^[\w:.\-/@]+$/

export function quoteRedisKey(key: string) {
  if (SAFE_KEY.test(key)) return key
  return '"' + key.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

/** 根据键类型生成只读查看命令，双击对象树里的键时使用 */
export function redisKeyCommand(name: string, type?: string) {
  const key = quoteRedisKey(name)
  switch ((type ?? '').toLowerCase()) {
    case 'string':
      return `GET ${key}`
    case 'hash':
      return `HGETALL ${key}`
    case 'list':
      return `LRANGE ${key} 0 -1`
    case 'set':
      return `SMEMBERS ${key}`
    case 'zset':
      return `ZRANGE ${key} 0 -1 WITHSCORES`
    case 'stream':
      return `XRANGE ${key} - +`
    default:
      return `TYPE ${key}`
  }
}

/** 键类型清单：筛选项与图例共用，顺序按使用频率 */
export const REDIS_KEY_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'stream'] as const

export type RedisKeyType = typeof REDIS_KEY_TYPES[number]

/** 键列表中展示所需的最小字段（DbObjectNode 的子集） */
export interface RedisKeyNode {
  name: string
  rows?: string
  ttl?: number
  memory?: number
}

export interface RedisTreeRow {
  kind: 'folder' | 'key'
  /** 稳定标识：分组为前缀路径，键为完整键名 */
  path: string
  label: string
  depth: number
  /** 分组下的键数量，键固定为 1 */
  count: number
  key?: RedisKeyNode
  open?: boolean
}

interface KeyFolder {
  label: string
  path: string
  folders: Map<string, KeyFolder>
  keys: RedisKeyNode[]
  count: number
}

/**
 * 按键名里的 `:` 折叠成前缀树，再摊平成可直接渲染的行。
 * collapsed 里记录的路径不展开子级，保证父级折叠后子级仍然隐藏。
 */
export function buildRedisKeyRows(
  keys: RedisKeyNode[],
  options: { collapsed?: Iterable<string>; group?: boolean } = {},
): RedisTreeRow[] {
  if (options.group === false) {
    return keys.map(key => ({ kind: 'key' as const, path: key.name, label: key.name, depth: 0, count: 1, key }))
  }
  const collapsed = new Set(options.collapsed ?? [])
  const root: KeyFolder = { label: '', path: '', folders: new Map(), keys: [], count: 0 }

  for (const key of keys) {
    const segments = key.name.split(':')
    // 空段落（如 "user:"）不建目录，避免出现无标题分组
    if (segments.length < 2 || segments.some(segment => !segment)) {
      root.keys.push(key)
      continue
    }
    let node = root
    for (const segment of segments.slice(0, -1)) {
      let next = node.folders.get(segment)
      if (!next) {
        next = { label: segment, path: node.path ? `${node.path}:${segment}` : segment, folders: new Map(), keys: [], count: 0 }
        node.folders.set(segment, next)
      }
      node = next
    }
    node.keys.push(key)
  }

  countFolder(root)

  const rows: RedisTreeRow[] = []
  const walk = (folder: KeyFolder, depth: number) => {
    const folders = [...folder.folders.values()].sort((a, b) => a.label.localeCompare(b.label))
    for (const child of folders) {
      const open = !collapsed.has(child.path)
      rows.push({ kind: 'folder', path: child.path, label: child.label, depth, count: child.count, open })
      if (open) walk(child, depth + 1)
    }
    for (const key of [...folder.keys].sort((a, b) => a.name.localeCompare(b.name))) {
      rows.push({ kind: 'key', path: key.name, label: key.name, depth, count: 1, key })
    }
  }
  walk(root, 0)
  return rows
}

function countFolder(folder: KeyFolder): number {
  let total = folder.keys.length
  for (const child of folder.folders.values()) total += countFolder(child)
  folder.count = total
  return total
}

/** 字节数转人读文本，用于大键提示 */
export function formatBytes(bytes: number) {
  const value = Number(bytes) || 0
  if (value <= 0) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}
