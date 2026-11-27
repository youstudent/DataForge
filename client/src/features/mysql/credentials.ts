import { useToast } from '@/composables/useToast'
import { settingsState, type CredentialStorage } from '@/features/settings/useSettings'

export interface CredentialResult { ok: boolean; error?: string }

/** 密码绑定的目标：主进程只允许在同一 host/port/user 上复用已保存的密码 */
export interface CredentialTarget { host: string; port: number; user: string }
export interface CredentialTargets { db?: CredentialTarget; ssh?: CredentialTarget }

interface CredentialBridge {
  set: (
    id: string,
    password: string,
    sshPassword: string,
    targets: CredentialTargets,
  ) => Promise<CredentialResult>
  has: (id: string, targets?: CredentialTargets) => Promise<{
    ok: boolean
    password?: boolean
    sshPassword?: boolean
  }>
  clear: (id: string) => Promise<CredentialResult>
  clearAll: () => Promise<CredentialResult>
}

const bridge = (window as unknown as { desktop?: { credentials?: CredentialBridge } }).desktop?.credentials

/** 仅保存在本次会话内存：包含用户当前输入，以及 session 模式下的密码 */
const memory = new Map<string, { password: string; sshPassword: string }>()

// 旧版本把凭据写在渲染进程 localStorage，升级后清除残留
try { localStorage.removeItem('dataforge.credentials') } catch { /* 忽略 */ }

export function getCredential(id: string) {
  return memory.get(id)?.password
}

export function getSshCredential(id: string) {
  return memory.get(id)?.sshPassword
}

async function clearStored(id: string): Promise<CredentialResult> {
  if (!bridge) return { ok: true }
  try {
    return await bridge.clear(id)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '清除凭据失败' }
  }
}

/** 清空磁盘上保存的所有连接凭据，保留本次运行内存中的密码 */
export async function clearAllPersistedCredentials(): Promise<CredentialResult> {
  if (!bridge) return { ok: true }
  try {
    return await bridge.clearAll()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '清除凭据失败' }
  }
}

/**
 * 主进程只更新非空字段，留空表示沿用已保存的密码。
 * targets 是本次密码对应的连接目标，主进程据此绑定，后续只在该目标上复用。
 */
export async function saveCredential(
  id: string,
  password: string,
  sshPassword: string,
  mode: CredentialStorage,
  targets: CredentialTargets = {},
): Promise<CredentialResult> {
  const previous = memory.get(id)
  const nextPassword = password || previous?.password || ''
  const nextSshPassword = sshPassword || previous?.sshPassword || ''
  memory.set(id, { password: nextPassword, sshPassword: nextSshPassword })

  // 仅当前会话：清除已保存的凭据，本次连接使用内存中的密码
  if (mode === 'session') return clearStored(id)

  if (!bridge) return { ok: false, error: '当前环境不支持凭据存储' }
  try {
    const result = await bridge.set(id, nextPassword, nextSshPassword, targets)
    if (!result.ok) useToast().push(result.error ?? '密码未能保存到本机', 'warning')
    return result
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '保存凭据失败' }
  }
}

export async function clearCredential(id: string) {
  memory.delete(id)
  return clearStored(id)
}

/** 编辑连接时用于提示「已保存，留空沿用」，不返回明文；targets 不匹配时按未保存处理 */
export async function hasCredential(id: string, targets?: CredentialTargets) {
  const cached = settingsState.credentialStorage === 'session' ? memory.get(id) : undefined
  if (!bridge) {
    return { password: Boolean(cached?.password), sshPassword: Boolean(cached?.sshPassword) }
  }
  try {
    const result = await bridge.has(id, targets)
    return {
      password: Boolean(cached?.password) || Boolean(result.password),
      sshPassword: Boolean(cached?.sshPassword) || Boolean(result.sshPassword),
    }
  } catch {
    return { password: Boolean(cached?.password), sshPassword: Boolean(cached?.sshPassword) }
  }
}