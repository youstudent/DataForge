/**
 * Cookie 罐的渲染层桥接：数据在主进程（userData/api-cookies.json），
 * 这里只负责查询、删除与清空；携带逻辑在 http.cjs 里完成，手写 Cookie 优先。
 */

export interface ApiCookie {
  id: string
  name: string
  value: string
  domain: string
  path: string
  /** 过期时间戳；null 表示会话 Cookie */
  expires: number | null
  httpOnly: boolean
  secure: boolean
  hostOnly: boolean
  createdAt: number
}

interface DesktopCookiesBridge {
  list?: () => Promise<ApiCookie[]>
  remove?: (id: string) => Promise<{ ok: boolean; error?: string }>
  clear?: (domain?: string) => Promise<{ ok: boolean }>
}

function bridge(): DesktopCookiesBridge | undefined {
  return (window as unknown as { desktop?: { apiCookies?: DesktopCookiesBridge } }).desktop?.apiCookies
}

export const hasDesktopCookies = Boolean(bridge()?.list)

export async function listCookies(): Promise<ApiCookie[]> {
  const api = bridge()
  if (!api?.list) return []
  try {
    const list = await api.list()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

export async function removeCookie(id: string): Promise<boolean> {
  const api = bridge()
  if (!api?.remove) return false
  try {
    const result = await api.remove(id)
    return Boolean(result && result.ok)
  } catch {
    return false
  }
}

/** 不传域名表示清空全部 */
export async function clearCookies(domain?: string): Promise<boolean> {
  const api = bridge()
  if (!api?.clear) return false
  try {
    const result = await api.clear(domain)
    return Boolean(result && result.ok)
  } catch {
    return false
  }
}
