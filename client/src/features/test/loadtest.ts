/** 压测台与主进程压测引擎的桥接 */

export interface LoadTestOptions {
  url: string
  method: string
  headers: Record<string, string>
  body: string
  mode: 'count' | 'duration'
  total: number
  duration: number
  concurrency: number
  rampSeconds: number
  interval: number
  timeout: number
  successRule: '2xx' | '2xx-3xx' | 'all'
}

export interface LoadTestPoint {
  t: number
  rps: number
  avg: number
}

export interface LoadTestStatusCount {
  code: number
  count: number
}

export interface LoadTestError {
  at: number
  status: number
  error: string
  url: string
}

export interface LoadTestSnapshot {
  running: boolean
  mode: 'count' | 'duration'
  planned: number
  concurrency: number
  elapsed: number
  total: number
  success: number
  failure: number
  rps: number
  qps: number
  tps: number
  min: number
  avg: number
  p99: number
  max: number
  windowAvg: number
  successRate: number
  statuses: LoadTestStatusCount[]
  errors: LoadTestError[]
  series: LoadTestPoint[]
}

interface DesktopBridge {
  loadtest?: {
    start: (payload: LoadTestOptions) => Promise<{ ok: boolean; error?: string }>
    stop: () => Promise<{ ok: boolean; running: boolean }>
    state: () => Promise<LoadTestSnapshot | null>
    onEvent: (callback: (payload: LoadTestSnapshot) => void) => () => void
  }
}

function bridge() {
  return (window as unknown as { desktop?: DesktopBridge }).desktop?.loadtest
}

export const hasDesktopLoadTest = Boolean(bridge())

export const EMPTY_SNAPSHOT: LoadTestSnapshot = {
  running: false,
  mode: 'count',
  planned: 0,
  concurrency: 0,
  elapsed: 0,
  total: 0,
  success: 0,
  failure: 0,
  rps: 0,
  qps: 0,
  tps: 0,
  min: 0,
  avg: 0,
  p99: 0,
  max: 0,
  windowAvg: 0,
  successRate: 0,
  statuses: [],
  errors: [],
  series: [],
}

export async function loadTestStart(options: LoadTestOptions): Promise<{ ok: boolean; error?: string }> {
  const api = bridge()
  if (!api) return { ok: false, error: '压测引擎需在桌面端应用中运行' }
  try {
    return await api.start(options)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '启动压测失败' }
  }
}

export async function loadTestStop(): Promise<{ ok: boolean }> {
  const api = bridge()
  if (!api) return { ok: false }
  try {
    return await api.stop()
  } catch {
    return { ok: false }
  }
}

export async function loadTestState(): Promise<LoadTestSnapshot | null> {
  const api = bridge()
  if (!api) return null
  try {
    return await api.state()
  } catch {
    return null
  }
}

export function onLoadTestEvent(callback: (snapshot: LoadTestSnapshot) => void): () => void {
  const api = bridge()
  if (!api) return () => {}
  return api.onEvent(callback)
}