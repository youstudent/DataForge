/**
 * 本地存储写入失败的统一出口。
 * 隐私模式或配额写满时 setItem 会抛错，各调用方不再静默吞掉：
 * 这里只通知一次（会话内），避免防抖写入每次失败都弹提示。
 */
type StorageFailureHandler = () => void

let handler: StorageFailureHandler | null = null
let notified = false

/** 由应用入口注册提示方式（toast），未注册时保持静默 */
export function setStorageFailureHandler(next: StorageFailureHandler | null) {
  handler = next
}

export function reportStorageFailure() {
  if (notified) return
  notified = true
  handler?.()
}
