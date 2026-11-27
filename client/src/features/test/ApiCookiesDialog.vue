<script setup lang="ts">
import { RefreshCw, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { clearCookies, hasDesktopCookies, listCookies, removeCookie, type ApiCookie } from './cookies'
import { cookieEnabled } from './globals'

const open = defineModel<boolean>('open', { required: true })
const { push } = useToast()

const cookies = ref<ApiCookie[]>([])
const loading = ref(false)
const showValues = ref(false)
const query = ref('')

async function refresh() {
  loading.value = true
  cookies.value = await listCookies()
  loading.value = false
}

watch(open, value => {
  if (!value) return
  query.value = ''
  void refresh()
})

const groups = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  const filtered = keyword
    ? cookies.value.filter(item =>
      [item.domain, item.name, item.value, item.path].some(value => value.toLowerCase().includes(keyword)))
    : cookies.value
  const map = new Map<string, ApiCookie[]>()
  for (const item of filtered) {
    const list = map.get(item.domain) ?? []
    list.push(item)
    map.set(item.domain, list)
  }
  return [...map.entries()].map(([domain, items]) => ({ domain, items }))
})

function expireText(cookie: ApiCookie): string {
  if (!cookie.expires) return '会话'
  const diff = cookie.expires - Date.now()
  if (diff <= 0) return '已过期'
  const days = Math.floor(diff / 86400000)
  if (days >= 1) return `${days} 天后过期`
  return `${Math.max(1, Math.round(diff / 60000))} 分钟后过期`
}

async function removeOne(cookie: ApiCookie) {
  const ok = await removeCookie(cookie.id)
  if (!ok) {
    push('删除失败，Cookie 可能已过期', 'error')
    return
  }
  cookies.value = cookies.value.filter(item => item.id !== cookie.id)
}

async function clearDomain(domain: string) {
  const ok = await clearCookies(domain)
  if (!ok) {
    push('清空失败', 'error')
    return
  }
  cookies.value = cookies.value.filter(item => item.domain !== domain)
  push(`已清空 ${domain} 的 Cookie`, 'success')
}

async function clearAll() {
  const ok = await clearCookies()
  if (!ok) {
    push('清空失败', 'error')
    return
  }
  cookies.value = []
  push('已清空全部 Cookie', 'success')
}

function close() {
  open.value = false
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value || event.key !== 'Escape') return
  event.preventDefault()
  close()
}

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="api-globals-scrim" @mousedown.self="close">
        <div class="api-globals api-cookies" role="dialog" aria-modal="true" aria-label="Cookie 管理">
          <div class="api-globals-head">
            <h2>Cookie 管理</h2>
            <p>
              响应里的 Set-Cookie 会自动存到这里；发送请求时按域名与路径自动带上。
              请求头里手写的 Cookie 优先，不会被覆盖。
            </p>
            <button class="api-globals-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </div>

          <div class="api-cookies-toolbar">
            <label class="api-cookies-switch">
              <input v-model="cookieEnabled" class="api-check" type="checkbox" />
              <span>请求自动携带 Cookie</span>
            </label>
            <span class="api-cookies-spacer"></span>
            <label class="api-cookies-switch">
              <input v-model="showValues" class="api-check" type="checkbox" />
              <span>显示值</span>
            </label>
            <button class="api-mini-tool" type="button" title="重新读取" @click="refresh">
              <RefreshCw :size="11" :stroke-width="1.8" />
              刷新
            </button>
          </div>

          <div class="api-globals-body api-cookies-body">
            <p v-if="!hasDesktopCookies" class="api-panel-tip">
              浏览器预览模式没有 Cookie 罐，请在桌面端应用中使用。
            </p>
            <p v-else-if="!cookies.length" class="api-panel-tip">
              还没有记录到 Cookie：发送一个会返回 Set-Cookie 的请求后会自动出现在这里。
            </p>

            <div v-for="group in groups" :key="group.domain" class="api-cookie-group">
              <div class="api-cookie-domain">
                <span>{{ group.domain }}</span>
                <span class="api-cookie-count">{{ group.items.length }}</span>
                <button class="api-mini-tool" type="button" @click="clearDomain(group.domain)">清空该域名</button>
              </div>
              <div v-for="cookie in group.items" :key="cookie.id" class="api-cookie-row">
                <span class="api-cookie-name">{{ cookie.name }}</span>
                <span class="api-cookie-value">
                  {{ showValues ? cookie.value || '（空）' : '••••••' }}
                </span>
                <span class="api-cookie-meta">
                  <span class="api-cookie-path">{{ cookie.path }}</span>
                  <span v-if="cookie.secure" class="api-cookie-chip">Secure</span>
                  <span v-if="cookie.httpOnly" class="api-cookie-chip">HttpOnly</span>
                  <span class="api-cookie-expire">{{ expireText(cookie) }}</span>
                </span>
                <button class="api-cookie-remove" type="button" title="删除该 Cookie" @click="removeOne(cookie)">
                  <X :size="11" :stroke-width="1.8" />
                </button>
              </div>
            </div>
          </div>

          <div class="api-globals-foot">
            <span>Cookie 单独保存在本机，不会随「导出全部接口」带出</span>
            <span class="api-history-actions">
              <button v-if="cookies.length" class="dlg-btn" type="button" @click="clearAll">清空全部</button>
              <button class="dlg-btn is-primary" type="button" @click="close">完成</button>
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
