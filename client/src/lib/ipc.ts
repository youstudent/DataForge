/**
 * 渲染层 → 主进程的 IPC 载荷必须是可结构化克隆的普通数据。
 * Vue 的 reactive / ref 会把对象包成 Proxy，直接 invoke 会抛
 * 「An object could not be cloned.」——这里递归解开代理，只保留数据本身。
 */
export function toPlain<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => toPlain(item)) as unknown as T
  }
  if (value && typeof value === 'object') {
    // Date / RegExp 等内建对象本身可克隆，不拆成空对象
    const tag = Object.prototype.toString.call(value)
    if (tag !== '[object Object]') return value
    const output: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'function') continue
      output[key] = toPlain(item)
    }
    return output as T
  }
  return value
}
