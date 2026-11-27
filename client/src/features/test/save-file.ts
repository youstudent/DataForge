/**
 * 把文本内容保存到本地文件。
 * 桌面端走主进程：路径只由主进程的保存对话框产生，渲染层不直接操作文件系统；
 * 浏览器预览没有主进程桥，退回 a[download] 下载。
 */

export interface SaveTextResult {
  ok: boolean
  canceled?: boolean
  path?: string
  error?: string
}

export interface OpenTextResult {
  ok: boolean
  canceled?: boolean
  path?: string
  name?: string
  content?: string
  error?: string
}

interface DesktopFilesBridge {
  saveText?: (payload: { content: string; fileName?: string }) => Promise<SaveTextResult>
  openText?: () => Promise<OpenTextResult>
}

function bridge(): DesktopFilesBridge | undefined {
  return (window as unknown as { desktop?: { files?: DesktopFilesBridge } }).desktop?.files
}

export async function saveResponseFile(payload: { content: string; fileName: string }): Promise<SaveTextResult> {
  const api = bridge()
  if (api?.saveText) {
    try {
      return await api.saveText(payload)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '保存文件失败' }
    }
  }
  try {
    const blob = new Blob([payload.content], { type: 'text/plain;charset=utf-8' })
    const href = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = href
    link.download = payload.fileName
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(href), 1000)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '当前环境无法保存文件' }
  }
}

/** 打开文本文件（导入用）：桌面端走主进程对话框，浏览器预览用 file input */
export async function openTextFile(): Promise<OpenTextResult> {
  const api = bridge()
  if (api?.openText) {
    try {
      return await api.openText()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '读取文件失败' }
    }
  }
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,.txt'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) {
        resolve({ ok: true, canceled: true })
        return
      }
      const reader = new FileReader()
      reader.onload = () => resolve({ ok: true, name: file.name, content: String(reader.result ?? '') })
      reader.onerror = () => resolve({ ok: false, error: '读取文件失败' })
      reader.readAsText(file)
    }
    input.click()
  })
}
