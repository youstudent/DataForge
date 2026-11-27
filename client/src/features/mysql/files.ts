/** SQL 文件读写桥接：路径只由主进程的文件对话框产生，渲染层不直接操作文件系统 */

export interface SqlFileOpenResult {
  ok: boolean
  canceled?: boolean
  path?: string
  name?: string
  content?: string
  error?: string
}

export interface SqlFileSaveResult {
  ok: boolean
  canceled?: boolean
  path?: string
  name?: string
  error?: string
}

interface DesktopFilesBridge {
  openSql: () => Promise<SqlFileOpenResult>
  saveSql: (payload: { content: string; path?: string; fileName?: string }) => Promise<SqlFileSaveResult>
}

const bridge = (window as unknown as { desktop?: { files?: DesktopFilesBridge } }).desktop?.files

export const hasDesktopFiles = Boolean(bridge)

export async function openSqlFile(): Promise<SqlFileOpenResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持打开本地文件' }
  try {
    return await bridge.openSql()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '打开 SQL 文件失败' }
  }
}

export async function saveSqlFile(payload: {
  content: string
  path?: string
  fileName?: string
}): Promise<SqlFileSaveResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持保存本地文件' }
  try {
    return await bridge.saveSql(payload)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '保存 SQL 文件失败' }
  }
}
