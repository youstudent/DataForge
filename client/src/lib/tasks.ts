/** 长任务（CSV 导入、字符集转换、表结构变更）的标识与取消入口 */

interface DesktopTasksBridge {
  cancel: (taskId: string) => Promise<{ ok: boolean; error?: string }>
}

const bridge = (window as unknown as { desktop?: { tasks?: DesktopTasksBridge } }).desktop?.tasks

/** 渲染层生成任务标识：结果返回前就能用这个 id 取消 */
export function createTaskId(prefix: string) {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10)
  return `${prefix}-${Date.now().toString(36)}-${random}`
}

export async function cancelTask(taskId: string): Promise<{ ok: boolean; error?: string }> {
  if (!bridge) return { ok: false, error: '当前环境不支持取消长任务' }
  if (!taskId) return { ok: false, error: '任务已结束' }
  try {
    return await bridge.cancel(taskId)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '取消失败' }
  }
}
