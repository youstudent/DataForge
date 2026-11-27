/** 从响应 JSON 里按简单路径取值，用于把字段提取成环境变量 */

export interface JsonPathResult {
  ok: boolean
  value?: unknown
  error?: string
}

/**
 * 支持的路径写法：`data.token`、`data.list[0].name`、`items.0.id`。
 * 只做只读取值，不处理通配符与表达式。
 */
export function readJsonPath(root: unknown, rawPath: string): JsonPathResult {
  const path = rawPath.trim()
  if (!path) return { ok: false, error: '请填写字段路径' }
  const segments = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map(part => part.trim())
    .filter(Boolean)
  if (!segments.length) return { ok: false, error: '路径格式不正确' }

  let current: unknown = root
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (current === null || current === undefined) {
      return { ok: false, error: `「${segments.slice(0, index).join('.') || '根'}」为空，无法继续取值` }
    }
    if (Array.isArray(current)) {
      const position = Number(segment)
      if (!Number.isInteger(position) || position < 0 || position >= current.length) {
        return { ok: false, error: `数组下标「${segment}」不存在` }
      }
      current = current[position]
      continue
    }
    if (typeof current !== 'object') {
      return { ok: false, error: `「${segments.slice(0, index).join('.')}」不是对象，无法继续取值` }
    }
    const record = current as Record<string, unknown>
    if (!(segment in record)) return { ok: false, error: `找不到字段「${segment}」` }
    current = record[segment]
  }
  return { ok: true, value: current }
}

/** 变量值统一转成字符串：字符串原样，对象/数组转 JSON */
export function toVariableValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
