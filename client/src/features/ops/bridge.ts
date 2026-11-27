export interface OpsTestResult { ok: boolean; error?: string }

export type OpsAuthType = 'password' | 'key'

export interface OpsKeyPickResult {
  ok: boolean
  canceled?: boolean
  path?: string
  name?: string
  type?: string
  /** 私钥是否带口令保护 */
  encrypted?: boolean
  error?: string
}

export interface OpsHostKeyRecord {
  fingerprint: string
  type: string
  revoked: boolean
}

export interface OpsHostKeyInfo {
  ok: boolean
  error?: string
  fingerprint?: string
  type?: string
  status?: 'match' | 'mismatch' | 'unknown'
  recorded?: OpsHostKeyRecord[]
}

export interface OpsHostKeyTrustResult {
  ok: boolean
  canceled?: boolean
  error?: string
  fingerprint?: string
  type?: string
  replaced?: number
}

export interface OpsHostKeyForgetResult { ok: boolean; removed?: number; error?: string }

export interface OpsOverviewDisk {
  filesystem: string
  mount: string
  sizeKb: number
  usedKb: number
  availableKb: number
  usagePercent: number
}

export interface OpsOverviewNetwork {
  name: string
  rxBytes: number
  txBytes: number
  /** 字节/秒，基于两次采样估算 */
  rxRate: number
  txRate: number
}

export interface OpsOverviewData {
  hostname: string
  os: { name: string; id: string; version: string }
  kernel: { name: string; release: string; arch: string }
  uptimeSeconds: number
  uptimeLabel: string
  load: number[]
  processes: number
  cpu: { usage: number | null; cores: number; model: string }
  memory: {
    totalKb: number
    usedKb: number
    availableKb: number
    usagePercent: number
    swapTotalKb: number
    swapFreeKb: number
  }
  disks: OpsOverviewDisk[]
  network: OpsOverviewNetwork[]
  users: number
  docker: { available: boolean; containers: { name: string; image: string; status: string }[] }
  systemd: { available: boolean; state: string; failed: string[] }
}

export interface OpsOverviewResult { ok: boolean; error?: string; data?: OpsOverviewData }

export type OpsAuditCategory = 'session' | 'command' | 'sftp' | 'hostkey' | 'ui'
export type OpsAuditResult = 'ok' | 'failed' | 'canceled'

export interface OpsAuditRow {
  id: number
  createdAt: number
  connectionId: string
  connectionName: string
  host: string
  port: number
  username: string
  sessionId: string
  category: OpsAuditCategory | string
  action: string
  detail: string
  result: OpsAuditResult | string
  source: string
}

export interface OpsAuditFilter {
  from?: number
  to?: number
  connectionId?: string
  category?: string
  result?: string
  keyword?: string
  limit?: number
  offset?: number
}

export interface OpsAuditQueryResult {
  ok: boolean
  total?: number
  rows?: OpsAuditRow[]
  error?: string
}

export interface OpsAuditExportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  count?: number
  error?: string
}

export interface OpsStreamEvent {
  id: string
  type: 'data' | 'exit'
  data?: string
  error?: string
}

export interface OpsFileEntry {
  name: string
  type: 'directory' | 'file' | 'link' | 'other'
  size: number
  modified: number
}

export interface OpsFileListing {
  ok: boolean
  path?: string
  entries?: OpsFileEntry[]
  error?: string
}

export interface OpsFileTransferResult {
  ok: boolean
  path?: string
  count?: number
  canceled?: boolean
  error?: string
}

export interface OpsTransferProgress {
  connectionId: string
  name: string
  direction: 'download' | 'upload'
  transferred: number
  total: number
  percent: number
  index?: number
  files?: number
}

export interface OpsConnectionExportPayload {
  connections: {
    name: string
    host: string
    port: number
    user: string
    group: string
    authType?: OpsAuthType
    keyPath?: string
  }[]
}

export interface OpsConnectionExportResult {
  ok: boolean
  canceled?: boolean
  path?: string
  count?: number
  error?: string
}

export interface OpsImportedConnection {
  name: string
  host: string
  port: number
  user: string
  group: string
  authType?: OpsAuthType
  keyPath?: string
}

export interface OpsConnectionImportResult {
  ok: boolean
  canceled?: boolean
  connections?: OpsImportedConnection[]
  skipped?: number
  error?: string
}

export interface DesktopOpsBridge {
  test?: (payload: {
    id?: string
    host: string
    port: number
    user: string
    authType?: OpsAuthType
    password?: string
    keyPath?: string
    passphrase?: string
  }) => Promise<OpsTestResult>
  connect?: (payload: {
    id: string
    name?: string
    host: string
    port: number
    user: string
    cols: number
    rows: number
    authType?: OpsAuthType
    password?: string
    keyPath?: string
    passphrase?: string
  }) => Promise<OpsTestResult>
  write?: (id: string, data: string) => Promise<{ ok: boolean; error?: string }>
  resize?: (id: string, cols: number, rows: number) => Promise<{ ok: boolean; error?: string }>
  disconnect?: (id: string) => Promise<{ ok: boolean }>
  overview?: (id: string) => Promise<OpsOverviewResult>
  sftpHome?: (id: string) => Promise<{ ok: boolean; path?: string; error?: string }>
  sftpList?: (id: string, remotePath: string) => Promise<OpsFileListing>
  sftpDownload?: (id: string, remotePath: string) => Promise<OpsFileTransferResult>
  sftpUpload?: (id: string, remoteDir: string) => Promise<OpsFileTransferResult>
  sftpMkdir?: (id: string, remotePath: string) => Promise<{ ok: boolean; error?: string }>
  sftpRemove?: (id: string, remotePath: string, isDir: boolean) => Promise<{ ok: boolean; error?: string }>
  sftpCancel?: (id: string) => Promise<{ ok: boolean; error?: string }>
  exportConnections?: (payload: OpsConnectionExportPayload) => Promise<OpsConnectionExportResult>
  importConnections?: () => Promise<OpsConnectionImportResult>
  pickKey?: () => Promise<OpsKeyPickResult>
  hostKeyInspect?: (payload: { host: string; port: number }) => Promise<OpsHostKeyInfo>
  hostKeyTrust?: (payload: { host: string; port: number }) => Promise<OpsHostKeyTrustResult>
  hostKeyForget?: (payload: { host: string; port: number }) => Promise<OpsHostKeyForgetResult>
  auditQuery?: (filter: OpsAuditFilter) => Promise<OpsAuditQueryResult>
  auditExport?: (filter: OpsAuditFilter) => Promise<OpsAuditExportResult>
  auditClear?: () => Promise<{ ok: boolean; error?: string; canceled?: boolean; removed?: number }>
  auditRecord?: (payload: {
    connectionId: string
    action: 'danger-confirm' | 'danger-cancel'
    detail: string
  }) => Promise<{ ok: boolean; error?: string }>
  onStream?: (callback: (event: OpsStreamEvent) => void) => () => void
  onTransferProgress?: (callback: (event: OpsTransferProgress) => void) => () => void
}

export interface DesktopCredentialsBridge {
  /** targets 把密码绑定到连接目标，之后只允许在同一 host/port/user 上复用 */
  set?: (
    id: string,
    password: string,
    sshPassword: string,
    targets?: { ssh?: { host: string; port: number; user: string } },
  ) => Promise<{ ok: boolean; error?: string }>
  clear?: (id: string) => Promise<{ ok: boolean; error?: string }>
}

const desktop = (window as unknown as {
  desktop?: { ops?: DesktopOpsBridge; credentials?: DesktopCredentialsBridge }
}).desktop

/** 桌面端桥接对象；浏览器预览环境下为 undefined */
export const desktopOps = desktop

/** 是否具备保存前验证 SSH 连接的能力 */
export const hasDesktopOps = Boolean(desktop?.ops?.test)

/** 是否具备交互式 SSH 终端能力（connect + 流式推送） */
export const hasDesktopTerminal = Boolean(desktop?.ops?.connect && desktop?.ops?.onStream)