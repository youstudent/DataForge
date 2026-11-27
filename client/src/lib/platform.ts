/** 平台相关的快捷键文案：Windows / Linux 显示 Ctrl，macOS 显示 ⌘ */

interface DesktopPlatformBridge {
  platform?: string
}

function detectMac() {
  const desktop = (window as unknown as { desktop?: DesktopPlatformBridge }).desktop
  if (desktop?.platform) return desktop.platform === 'darwin'
  return /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent)
}

export const isMac = detectMac()

/** 把 macOS 写法的快捷键转成当前平台可读的文案 */
export function shortcut(label: string) {
  if (isMac) return label
  return label
    .replace(/⇧⌘/g, 'Ctrl+Shift+')
    .replace(/⌘/g, 'Ctrl+')
    .replace(/↵/g, 'Enter')
}

/** 主修饰键符号，用于按钮内联提示 */
export const modKey = isMac ? '⌘' : 'Ctrl'
