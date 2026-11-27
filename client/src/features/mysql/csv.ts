export interface CsvPickResult {
  ok: boolean
  /** 主进程发放的文件访问令牌，渲染层不再接触真实路径 */
  token?: string
  fileName?: string
  canceled?: boolean
  error?: string
}

export interface CsvPreviewResult {
  ok: boolean
  rows?: string[][]
  delimiter?: string
  error?: string
}

/** 撞到唯一键 / 主键冲突时的处理方式 */
export type CsvConflictMode = 'insert' | 'ignore' | 'upsert'

export interface CsvImportPayload {
  connectionId: string
  database: string
  table: string
  token: string
  /** 长任务标识，用于订阅进度与取消 */
  requestId: string
  mapping: Array<string | null>
  header: boolean
  delimiter: string
  nullAsEmpty: boolean
  batchSize?: number
  /** 冲突处理：insert 出错终止（默认）/ ignore 跳过重复 / upsert 覆盖更新 */
  conflictMode?: CsvConflictMode
}

export interface CsvImportProgress {
  taskId: string
  phase: 'reading' | 'writing' | 'committing'
  rows: number
  inserted: number
}

export interface CsvImportResult {
  ok: boolean
  canceled?: boolean
  inserted?: number
  elapsed?: string
  error?: string
  detail?: string
  code?: string
}

interface DesktopCsvBridge {
  pick: () => Promise<CsvPickResult>
  preview: (payload: { token: string; delimiter: string }) => Promise<CsvPreviewResult>
  release: (token: string) => Promise<{ ok: boolean }>
  importTable: (payload: CsvImportPayload) => Promise<CsvImportResult>
  onImportProgress?: (callback: (payload: CsvImportProgress) => void) => () => void
}

const bridge = (window as unknown as { desktop?: { csv?: DesktopCsvBridge } }).desktop?.csv

export async function pickCsvFile(): Promise<CsvPickResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持选择文件' }
  try {
    return await bridge.pick()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '选择 CSV 文件失败' }
  }
}

export async function previewCsvFile(token: string, delimiter = ','): Promise<CsvPreviewResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持读取 CSV' }
  if (!token) return { ok: false, error: '请先选择 CSV 文件' }
  try {
    return await bridge.preview({ token, delimiter })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '读取 CSV 失败' }
  }
}

export async function releaseCsvFile(token: string): Promise<void> {
  if (!bridge || !token) return
  try {
    await bridge.release(token)
  } catch {
    /* 释放失败不影响导入结果 */
  }
}

export async function importTableCsv(payload: CsvImportPayload): Promise<CsvImportResult> {
  if (!bridge) return { ok: false, error: '当前环境不支持 CSV 导入' }
  try {
    return await bridge.importTable({
      ...payload,
      mapping: payload.mapping.map(value => (value ? String(value) : null)),
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'CSV 导入失败' }
  }
}

/** 订阅 CSV 导入进度，返回取消订阅函数 */
export function onCsvImportProgress(callback: (payload: CsvImportProgress) => void): () => void {
  return bridge?.onImportProgress?.(callback) ?? (() => {})
}
