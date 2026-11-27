<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { parseCurl, type CurlDraft, type RequestConfig } from './request'
import { splitUrlQuery } from './requests'
import { importSavedRequests } from './saved'

const open = defineModel<boolean>('open', { required: true })
const props = defineProps<{ folderId?: string | null }>()

const { push } = useToast()
const text = ref('')

watch(open, value => {
  if (value) text.value = ''
})

/** 多段 cURL 用空行分隔（也支持一行一条） */
const commands = computed<CurlDraft[]>(() =>
  text.value
    .split(/\n\s*\n/)
    .map(block => block.trim())
    .filter(block => block && /^curl(\.exe)?\s/i.test(block))
    .map(block => parseCurl(block))
    .filter((item): item is CurlDraft => Boolean(item)),
)

const summary = computed(() => {
  const blocks = text.value.split(/\n\s*\n/).map(block => block.trim()).filter(Boolean)
  return { blocks: blocks.length, parsed: commands.value.length }
})

function looksJson(value: string): boolean {
  const trimmed = value.trim()
  if (!/^[[{]/.test(trimmed)) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

function nameFromUrl(raw: string): string {
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`)
    const segments = parsed.pathname.split('/').filter(Boolean)
    const last = segments[segments.length - 1]
    return last ? decodeURIComponent(last).slice(0, 60) : parsed.hostname
  } catch {
    return '导入的接口'
  }
}

function toConfig(command: CurlDraft): RequestConfig {
  const { url, pairs } = splitUrlQuery(command.url)
  const contentType = command.headers.find(header => header.name.toLowerCase() === 'content-type')?.value ?? ''
  let bodyMode: RequestConfig['bodyMode'] = 'none'
  let bodyText = ''
  let rawType = ''
  if (command.body) {
    if (/json/i.test(contentType) || looksJson(command.body)) {
      bodyMode = 'json'
      bodyText = command.body
    } else {
      bodyMode = 'raw'
      bodyText = command.body
      rawType = contentType.split(';')[0].trim()
    }
  }
  return {
    name: nameFromUrl(command.url),
    method: command.method,
    url,
    params: pairs.map(pair => ({ enabled: true, key: pair.key, value: pair.value, desc: '' })),
    headers: command.headers.map(header => ({
      enabled: true,
      key: header.name,
      value: header.value,
      desc: '',
    })),
    bodyMode,
    bodyText,
    formFields: [],
    rawType,
    authMode: 'none',
    authToken: '',
    authUser: '',
    authPassword: '',
  }
}

function confirmImport() {
  if (!commands.value.length) {
    push('没有识别到有效的 cURL 命令', 'warning')
    return
  }
  const result = importSavedRequests(commands.value.map(toConfig), props.folderId ?? null)
  if (result.added) {
    push(
      result.skipped
        ? `已导入 ${result.added} 个接口，跳过 ${result.skipped} 个（缺少地址或超出上限）`
        : `已导入 ${result.added} 个接口`,
      'success',
    )
    open.value = false
    return
  }
  push('导入失败：命令里没有可用的地址', 'error')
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
        <div class="api-globals api-import" role="dialog" aria-modal="true" aria-label="导入 cURL">
          <div class="api-globals-head">
            <h2>导入 cURL</h2>
            <p>粘贴一条或多条 cURL 命令（多条之间用空行分隔），导入后会出现在左侧「全部接口」里。</p>
            <button class="api-globals-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </div>

          <div class="api-globals-body api-import-body">
            <textarea
              v-model="text"
              class="api-bulk-text api-import-text"
              spellcheck="false"
              placeholder="curl -X POST 'https://api.example.com/login' -H 'Content-Type: application/json' -d '{&quot;user&quot;:&quot;a&quot;}'"
              aria-label="cURL 命令"
            />
            <p class="api-globals-hint">
              识别到 {{ summary.parsed }} / {{ summary.blocks }} 段命令。导入到
              「{{ folderId ? '当前选中目录' : '根目录' }}」，可在左侧再拖动调整。
            </p>
          </div>

          <div class="api-globals-foot">
            <span>支持 -X / -H / -d / -u / --url 等常用参数</span>
            <span class="api-history-actions">
              <button class="dlg-btn" type="button" @click="close">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="!commands.length" @click="confirmImport">
                导入
              </button>
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
