/** 抓包调试页与主进程代理的桥接 */

export interface CapturePayload {
  headers: Record<string, string>
  text?: string
  size?: number
  truncated?: boolean
  binary?: boolean
}

export interface CaptureRecord {
  id: number
  at: number
  method: string
  url: string
  host: string
  app: string
  status: number
  scheme: 'http' | 'https'
  protocol: string
  type: string
  elapsed: number
  request?: CapturePayload
  response?: CapturePayload
}

export interface CaptureSystemProxyResult {
  ok: boolean
  address?: string
  error?: string
}

export interface CaptureCertInfo {
  ok: boolean
  commonName?: string
  path?: string
  fingerprint?: string
  notAfter?: string
  /** 距离过期还有多少天 */
  remainingDays?: number
  /** 私钥是否用系统凭据加密存储 */
  keyProtected?: boolean
  /** 是否为旧版本签发的超长有效期证书 */
  legacyPolicy?: boolean
  caYears?: number
}

export interface CaptureCertExportResult {
  ok: boolean
  path?: string
  canceled?: boolean
  error?: string
}

export interface CaptureInfo {
  address: string
  port: number
  running: boolean
  count: number
  /** 是否已接管系统代理 */
  systemProxy?: boolean
  /** 是否校验上游证书 */
  verifyUpstream?: boolean
}

export interface CaptureStartResult {
  ok: boolean
  error?: string
  canceled?: boolean
  address?: string
  port?: number
  running?: boolean
  count?: number
  /** 系统代理设置结果 */
  systemProxy?: CaptureSystemProxyResult
  /** 当前会话是否校验上游证书 */
  verifyUpstream?: boolean
}

export interface CaptureEventPayload {
  type: string
  record?: CaptureRecord
}

interface DesktopBridge {
  capture?: {
    info: () => Promise<CaptureInfo>
    start: (payload: { port?: number; verifyUpstream?: boolean }) => Promise<CaptureStartResult>
    stop: () => Promise<{ ok: boolean; running: boolean; port?: number }>
    list: () => Promise<CaptureRecord[]>
    clear: () => Promise<{ ok: boolean }>
    certInfo: () => Promise<CaptureCertInfo>
    certInstall: () => Promise<{ ok: boolean; error?: string; canceled?: boolean }>
    certExport: () => Promise<CaptureCertExportResult>
    certUninstall: () => Promise<{ ok: boolean; error?: string; canceled?: boolean; missing?: boolean }>
    certRegenerate: () => Promise<CaptureCertInfo & { canceled?: boolean; error?: string; oldFingerprint?: string }>
    onEvent: (callback: (payload: CaptureEventPayload) => void) => () => void
  }
}

function bridge() {
  return (window as unknown as { desktop?: DesktopBridge }).desktop?.capture
}

export const hasDesktopCapture = Boolean(bridge())

const FALLBACK_INFO: CaptureInfo = { address: '127.0.0.1', port: 9000, running: false, count: 0 }

export async function captureInfo(): Promise<CaptureInfo> {
  const api = bridge()
  if (!api) return FALLBACK_INFO
  try {
    return { ...FALLBACK_INFO, ...(await api.info()) }
  } catch {
    return FALLBACK_INFO
  }
}

export async function captureStart(port: number, verifyUpstream = true): Promise<CaptureStartResult> {
  const api = bridge()
  if (!api) return { ok: false, error: '抓包代理需在桌面端应用中启动' }
  try {
    return await api.start({ port, verifyUpstream })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '启动抓包代理失败' }
  }
}

export async function captureStop(): Promise<{ ok: boolean; running: boolean }> {
  const api = bridge()
  if (!api) return { ok: true, running: false }
  try {
    const result = await api.stop()
    return { ok: Boolean(result.ok), running: Boolean(result.running) }
  } catch {
    return { ok: false, running: true }
  }
}

export async function captureList(): Promise<CaptureRecord[]> {
  const api = bridge()
  if (!api) return []
  try {
    return await api.list()
  } catch {
    return []
  }
}

export async function captureClear(): Promise<void> {
  const api = bridge()
  if (!api) return
  try {
    await api.clear()
  } catch {
    /* 清空失败时保留本地列表 */
  }
}

export function onCaptureEvent(callback: (record: CaptureRecord) => void): () => void {
  const api = bridge()
  if (!api) return () => {}
  return api.onEvent(payload => {
    if (payload.type === 'record' && payload.record) callback(payload.record)
  })
}

export async function captureCertInfo(): Promise<CaptureCertInfo | null> {
  const api = bridge()
  if (!api) return null
  try {
    return await api.certInfo()
  } catch {
    return null
  }
}

export async function captureCertInstall(): Promise<{ ok: boolean; error?: string; canceled?: boolean }> {
  const api = bridge()
  if (!api) return { ok: false, error: '证书安装需在桌面端应用中操作' }
  try {
    return await api.certInstall()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '证书安装失败' }
  }
}

export async function captureCertExport(): Promise<CaptureCertExportResult> {
  const api = bridge()
  if (!api) return { ok: false, error: '证书导出需在桌面端应用中操作' }
  try {
    return await api.certExport()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '证书导出失败' }
  }
}

/** 从系统信任区卸载根证书 */
export async function captureCertUninstall(): Promise<{ ok: boolean; error?: string; canceled?: boolean; missing?: boolean }> {
  const api = bridge()
  if (!api) return { ok: false, error: '证书卸载需在桌面端应用中操作' }
  try {
    return await api.certUninstall()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '证书卸载失败' }
  }
}

/** 重新生成根证书（旧证书需要用户从系统里手动清理） */
export async function captureCertRegenerate(): Promise<CaptureCertInfo & { canceled?: boolean; error?: string }> {
  const api = bridge()
  if (!api) return { ok: false, error: '证书管理需在桌面端应用中操作' }
  try {
    return await api.certRegenerate()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '重新生成证书失败' }
  }
}
