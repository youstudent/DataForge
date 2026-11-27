export type DataSourceId = 'mysql' | 'postgresql' | 'sqlite' | 'redis'

export interface DataSourceOption {
  id: DataSourceId
  label: string
  port: number
  /** 以本地文件为连接目标（无主机 / 端口 / 账号） */
  fileBased?: boolean
}

export const dataSources: DataSourceOption[] = [
  { id: 'mysql', label: 'MySQL', port: 3306 },
  { id: 'postgresql', label: 'PostgreSQL', port: 5432 },
  { id: 'sqlite', label: 'SQLite', port: 0, fileBased: true },
  { id: 'redis', label: 'Redis', port: 6379 },
]

export const sourceMeta: Record<DataSourceId, { label: string; short: string }> = {
  mysql: { label: 'MySQL', short: 'MySQL' },
  postgresql: { label: 'PostgreSQL', short: 'PostgreSQL' },
  sqlite: { label: 'SQLite', short: 'SQLite' },
  redis: { label: 'Redis', short: 'Redis' },
}

/** 当前已接入驱动的数据源 */
export const supportedSources: DataSourceId[] = ['mysql', 'sqlite', 'redis']
