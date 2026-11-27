<script setup lang="ts">
import { Copy, ExternalLink, Pencil, RefreshCw, Trash2, TriangleAlert, X } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { settingsState } from '@/features/settings/useSettings'
import ObjectNameDialog from './ObjectNameDialog.vue'
import RawResultGrid from './RawResultGrid.vue'
import {
  dbRedisKeyAction, dbRedisKeyMeta, dbRedisKeyValue,
  type DbRedisKeyAction, type DbRedisKeyMeta,
} from './db'
import { formatBytes, redisKeyCommand } from './redis'
import { useWorkspace, type RawResult } from './workspace'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
  name: string
}>()

const emit = defineEmits<{ close: []; changed: [{ deleted?: boolean }] }>()

const workspace = useWorkspace()
const { push } = useToast()

const loading = ref(false)
const busy = ref(false)
const error = ref('')
const meta = ref<DbRedisKeyMeta | null>(null)
const ttlInput = ref('')
const fullValue = ref<string | null>(null)
const fullTruncated = ref(false)
const renameOpen = ref(false)

/** JSON 展示切换与类型化编辑输入 */
const jsonView = ref<'pretty' | 'raw'>('pretty')
const inputA = ref('')
const inputB = ref('')
const stringDraft = ref('')
/** zset 分值就地编辑的草稿（成员 -> 分值文本） */
const scoreDrafts = ref<Record<string, string>>({})
/** list 按下标插入的输入 */
const insertIndex = ref('0')
const insertValue = ref('')

const EDITABLE_TYPES = new Set(['string', 'hash', 'set', 'zset', 'list'])

const previewResult = computed<RawResult | null>(() => {
  const preview = meta.value?.preview
  if (!preview || preview.type !== 'table') return null
  return { columns: preview.columns, rows: preview.rows, elapsed: '—', statement: props.name }
})

const stringValue = computed(() => {
  if (fullValue.value !== null) return fullValue.value
  const preview = meta.value?.preview
  return preview?.type === 'string' ? preview.text : null
})

const previewTruncated = computed(() => {
  if (fullValue.value !== null) return fullTruncated.value
  return Boolean(meta.value?.preview.truncated)
})

const previewRows = computed(() => {
  const preview = meta.value?.preview
  return preview && preview.type === 'table' ? preview.rows : []
})

const prettyValue = computed(() => {
  const text = stringValue.value ?? ''
  if (!text || text.length > 100000) return null
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return JSON.stringify(parsed, null, 2)
  } catch {
    return null
  }
})

const displayValue = computed(() => (
  jsonView.value === 'pretty' && prettyValue.value !== null ? prettyValue.value : stringValue.value
))

/** 不可打印字符提示（二进制 / 控制字符），避免直接当成文本误读 */
const hasBinary = computed(() => /[\u0000-\u0008\u000e-\u001f\u007f]/.test(stringValue.value ?? ''))

const editable = computed(() => Boolean(meta.value && EDITABLE_TYPES.has(meta.value.type)))

const ttlText = computed(() => {
  const ttl = meta.value?.ttl ?? -2
  if (ttl === -1) return '永久'
  if (ttl < 0) return '不存在或已过期'
  return ttl >= 1000 ? `${(ttl / 1000).toFixed(ttl >= 10000 ? 0 : 1)} 秒` : `${ttl} 毫秒`
})

const memoryText = computed(() => formatBytes(meta.value?.memory ?? 0))

/** 大键阈值来自设置页（KB） */
const bigKeyThreshold = computed(() => Math.max(1, Number(settingsState.redisBigKeyKb) || 1024) * 1024)
const isBigKey = computed(() => Boolean(meta.value && meta.value.memory && meta.value.memory >= bigKeyThreshold.value))

async function load() {
  if (!props.open || !props.name) return
  loading.value = true
  error.value = ''
  fullValue.value = null
  fullTruncated.value = false
  jsonView.value = 'pretty'
  inputA.value = ''
  inputB.value = ''
  const result = await dbRedisKeyMeta(props.connectionId, props.database, props.name)
  loading.value = false
  if (!result.ok || !result.meta) {
    meta.value = null
    error.value = result.error ?? '读取键详情失败'
    return
  }
  meta.value = result.meta
  ttlInput.value = result.meta.ttl > 0 ? String(Math.max(1, Math.round(result.meta.ttl / 1000))) : ''
  stringDraft.value = result.meta.preview.type === 'string' ? result.meta.preview.text : ''
  resetScoreDrafts()
  insertIndex.value = '0'
  insertValue.value = ''
}

/** 预览中的分值同步成可编辑草稿，避免输入框直接受刷新影响 */
function resetScoreDrafts() {
  const drafts: Record<string, string> = {}
  for (const row of previewRows.value) drafts[String(row[0] ?? '')] = String(row[1] ?? '')
  scoreDrafts.value = drafts
}

watch(() => [props.open, props.connectionId, props.database, props.name] as const, () => {
  if (props.open) void load()
}, { immediate: true })

async function loadFull() {
  if (!meta.value) return
  const result = await dbRedisKeyValue(props.connectionId, props.database, props.name)
  if (!result.ok) {
    push(result.error ?? '读取完整值失败', 'error')
    return
  }
  fullValue.value = result.value ?? ''
  fullTruncated.value = Boolean(result.truncated)
  stringDraft.value = result.value ?? ''
  push(result.truncated ? '值过大，已截断展示' : '已加载完整值', result.truncated ? 'warning' : 'success')
}

async function runAction(
  action: DbRedisKeyAction,
  value?: string | number | Record<string, string | number>,
  text?: string,
) {
  busy.value = true
  error.value = ''
  const result = await dbRedisKeyAction(props.connectionId, props.database, props.name, action, value)
  busy.value = false
  if (!result.ok) {
    error.value = result.error ?? '键操作失败'
    push(error.value, 'error')
    return false
  }
  push(text ?? '操作已完成', 'success')
  return true
}

async function applyTtl() {
  const seconds = Number(ttlInput.value)
  if (!Number.isInteger(seconds) || seconds < 1) {
    error.value = '过期时间需要是大于 0 的整数秒'
    return
  }
  if (await runAction('ttl', seconds, `已设置 ${seconds} 秒后过期`)) await load()
}

async function persistKey() {
  if (await runAction('persist', undefined, '已移除过期时间')) await load()
}

async function removeKey() {
  const ok = await confirmDialog({
    title: '删除键',
    description: `将从 ${props.database} 删除键「${props.name}」，该操作不可撤销。`,
    confirmLabel: '删除键',
    tone: 'danger',
  })
  if (!ok) return
  if (!await runAction('delete', undefined, `已删除键 ${props.name}`)) return
  emit('changed', { deleted: true })
  emit('close')
}

async function submitRename(payload: { name: string }) {
  const next = payload.name.trim()
  if (!next || next === props.name) {
    renameOpen.value = false
    return
  }
  if (!await runAction('rename', next, `已重命名为 ${next}`)) return
  renameOpen.value = false
  emit('changed', { deleted: false })
  emit('close')
}

async function saveString() {
  if (meta.value?.preview.truncated && fullValue.value === null) {
    error.value = '预览被截断，请先「加载完整值」再保存'
    return
  }
  if (!await runAction('set', { value: stringDraft.value }, '已保存键值')) return
  await load()
}

async function addEntry() {
  const type = meta.value?.type
  if (!type) return
  let action: DbRedisKeyAction
  let payload: Record<string, string | number>
  if (type === 'hash') {
    if (!inputA.value.trim()) { error.value = '字段名不能为空'; return }
    action = 'hset'
    payload = { field: inputA.value.trim(), value: inputB.value }
  } else if (type === 'zset') {
    const scoreText = inputB.value.trim()
    const score = Number(scoreText)
    if (!inputA.value.trim()) { error.value = '成员不能为空'; return }
    if (!scoreText || !Number.isFinite(score)) { error.value = '分值需要是数字'; return }
    action = 'zadd'
    payload = { member: inputA.value.trim(), score }
  } else {
    if (!inputA.value.trim()) { error.value = type === 'list' ? '内容不能为空' : '成员不能为空'; return }
    action = type === 'set' ? 'sadd' : 'rpush'
    payload = { member: inputA.value.trim() }
  }
  if (!await runAction(action, payload, '已写入')) return
  inputA.value = ''
  inputB.value = ''
  await load()
}

async function removeEntry(row: (string | number | null)[]) {
  const type = meta.value?.type
  if (!type) return
  let action: DbRedisKeyAction
  let payload: Record<string, string | number>
  if (type === 'hash') {
    action = 'hdel'
    payload = { field: String(row[0] ?? '') }
  } else if (type === 'zset' || type === 'set') {
    action = type === 'zset' ? 'zrem' : 'srem'
    payload = { member: String(row[0] ?? '') }
  } else {
    action = 'lrem'
    payload = { member: String(row[1] ?? '') }
  }
  if (!await runAction(action, payload, '已移除')) return
  await load()
}

/** zset 分值就地编辑：回车或失焦时写回，分值不变则忽略 */
async function applyScore(member: string) {
  if (meta.value?.type !== 'zset' || busy.value) return
  const row = previewRows.value.find(item => String(item[0] ?? '') === member)
  const original = String(row?.[1] ?? '')
  const draft = (scoreDrafts.value[member] ?? '').trim()
  if (!draft) {
    scoreDrafts.value[member] = original
    return
  }
  if (draft === original) return
  const score = Number(draft)
  if (!Number.isFinite(score)) {
    error.value = '分值需要是数字'
    scoreDrafts.value[member] = original
    return
  }
  if (!await runAction('zadd', { member, score }, `已将 ${member} 的分值改为 ${score}`)) return
  await load()
}

/** list 按下标插入：越界时服务端会退化为头/尾插入 */
async function insertEntry() {
  if (meta.value?.type !== 'list') return
  const index = Number(insertIndex.value)
  if (!Number.isInteger(index) || index < 0) {
    error.value = '下标需要是大于等于 0 的整数'
    return
  }
  if (!insertValue.value.trim()) {
    error.value = '插入内容不能为空'
    return
  }
  if (!await runAction('linsert', { index, member: insertValue.value }, `已在第 ${index} 位插入`)) return
  insertValue.value = ''
  await load()
}

function pickInsertIndex(index: number) {
  insertIndex.value = String(index)
}

function openInQuery() {
  workspace.addQuery(props.connectionId, props.database)
  workspace.updateSql(redisKeyCommand(props.name, meta.value?.type))
  emit('close')
}

async function copyName() {
  try {
    await navigator.clipboard.writeText(props.name)
    push('已复制键名', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

async function copyValue() {
  const text = stringValue.value ?? (previewResult.value ? JSON.stringify(previewResult.value.rows) : '')
  try {
    await navigator.clipboard.writeText(text)
    push('已复制键值', 'success')
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="emit('close')">
        <div class="info-dlg is-redis-key" role="dialog" aria-modal="true" aria-label="Redis 键详情">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">键详情</span>
              <span class="dlg-subtitle">{{ database }} · {{ meta?.type || '读取中' }}</span>
            </div>
            <button class="dlg-close" type="button" title="关闭" aria-label="关闭" @click="emit('close')">
              <X :size="12" :stroke-width="1.8" />
            </button>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <div class="redis-key-head">
              <code class="redis-key-name" :title="name">{{ name }}</code>
              <span v-if="meta" class="key-type-chip" :class="'is-' + meta.type">{{ meta.type }}</span>
              <span v-if="busy" class="dlg-hint">执行中…</span>
            </div>

            <dl v-if="meta" class="redis-key-meta">
              <div><dt>TTL</dt><dd>{{ ttlText }}</dd></div>
              <div><dt>编码</dt><dd>{{ meta.encoding || '—' }}</dd></div>
              <div>
                <dt>内存占用</dt>
                <dd :class="{ 'is-big-key': isBigKey }">{{ memoryText }}</dd>
              </div>
              <div><dt>长度</dt><dd>{{ meta.length }}</dd></div>
            </dl>

            <p v-if="isBigKey" class="big-key-warning">
              <TriangleAlert :size="12" :stroke-width="1.8" />
              大键：内存占用 {{ memoryText }}，已超过阈值 {{ formatBytes(bigKeyThreshold) }}，遍历或删除可能阻塞服务端。
            </p>

            <div v-if="meta" class="redis-ttl-row">
              <span class="dlg-label">过期时间</span>
              <input v-model="ttlInput" class="redis-ttl-input" type="number" min="1" placeholder="秒" :disabled="busy">
              <button class="dlg-btn" type="button" :disabled="busy" @click="applyTtl">设置</button>
              <button v-if="meta.ttl > 0" class="dlg-btn" type="button" :disabled="busy" @click="persistKey">永久</button>
            </div>

            <p v-if="error" class="dlg-warning">{{ error }}</p>
            <p v-if="loading" class="redis-key-empty">正在读取键详情…</p>

            <template v-else-if="meta">
              <div class="redis-key-section">
                <span>值预览</span>
                <span v-if="hasBinary" class="key-binary-hint">包含不可打印字符</span>
                <template v-if="prettyValue !== null">
                  <button
                    class="dlg-btn redis-key-view-toggle"
                    :class="{ 'is-primary': jsonView === 'pretty' }"
                    type="button"
                    @click="jsonView = 'pretty'"
                  >格式化</button>
                  <button
                    class="dlg-btn redis-key-view-toggle"
                    :class="{ 'is-primary': jsonView === 'raw' }"
                    type="button"
                    @click="jsonView = 'raw'"
                  >原文</button>
                </template>
                <span v-if="previewTruncated && fullValue === null" class="dlg-hint">
                  已截断，仅显示前 {{ meta.preview.type === 'string' ? '4096 字符' : '100 项' }}
                </span>
                <button
                  v-if="meta.preview.type === 'string' && meta.preview.truncated && fullValue === null"
                  class="dlg-btn redis-key-load"
                  type="button"
                  :disabled="busy"
                  @click="loadFull"
                >加载完整值</button>
              </div>

              <pre v-if="meta.preview.type === 'string'" class="redis-key-value">{{ displayValue }}</pre>
              <div v-else class="redis-key-grid">
                <RawResultGrid v-if="previewResult" :result="previewResult" :selected-index="-1" />
                <p v-else class="redis-key-empty">该类型没有可预览的内容</p>
              </div>

              <template v-if="editable">
                <div class="redis-key-section">
                  <span>编辑</span>
                  <span class="dlg-hint">
                    {{ meta.type === 'zset' ? '分值可直接编辑，回车或失焦保存' : '写操作立即生效' }}
                  </span>
                </div>

                <template v-if="meta.type === 'string'">
                  <textarea
                    v-model="stringDraft"
                    class="redis-edit-text"
                    rows="4"
                    placeholder="键值"
                    :disabled="busy"
                  />
                  <div class="redis-edit-row">
                    <button class="dlg-btn is-primary" type="button" :disabled="busy" @click="saveString">保存值</button>
                    <span class="dlg-hint">覆盖原值并保留 TTL</span>
                  </div>
                </template>

                <template v-else>
                  <div class="redis-edit-row">
                    <input
                      v-model="inputA"
                      class="redis-edit-input"
                      type="text"
                      :placeholder="meta.type === 'hash' ? '字段名' : meta.type === 'zset' ? '成员' : meta.type === 'list' ? '追加内容' : '成员'"
                      :disabled="busy"
                      @keydown.enter.prevent="addEntry"
                    >
                    <input
                      v-if="meta.type === 'hash' || meta.type === 'zset'"
                      v-model="inputB"
                      class="redis-edit-input"
                      type="text"
                      :placeholder="meta.type === 'zset' ? '分值' : '值'"
                      :disabled="busy"
                      @keydown.enter.prevent="addEntry"
                    >
                    <button class="dlg-btn" type="button" :disabled="busy" @click="addEntry">
                      {{ meta.type === 'list' ? '追加' : '添加' }}
                    </button>
                  </div>

                  <div v-if="meta.type === 'list'" class="redis-edit-row">
                    <input
                      v-model="insertIndex"
                      class="redis-edit-input is-narrow"
                      type="number"
                      min="0"
                      placeholder="下标"
                      :disabled="busy"
                    >
                    <input
                      v-model="insertValue"
                      class="redis-edit-input"
                      type="text"
                      placeholder="插入内容（越界时插入到头部/尾部）"
                      :disabled="busy"
                      @keydown.enter.prevent="insertEntry"
                    >
                    <button class="dlg-btn" type="button" :disabled="busy" @click="insertEntry">按下标插入</button>
                  </div>

                  <div class="redis-edit-list">
                    <div v-for="(row, index) in previewRows" :key="index" class="redis-edit-item">
                      <code class="redis-edit-entry" :title="String(row[0] ?? '')">{{ row[0] }}</code>
                      <template v-if="meta.type === 'zset'">
                        <input
                          class="redis-score-input"
                          type="text"
                          inputmode="decimal"
                          aria-label="分值"
                          :value="scoreDrafts[String(row[0] ?? '')] ?? ''"
                          :disabled="busy"
                          @input="scoreDrafts[String(row[0] ?? '')] = ($event.target as HTMLInputElement).value"
                          @keydown.enter.prevent="applyScore(String(row[0] ?? ''))"
                          @blur="applyScore(String(row[0] ?? ''))"
                        >
                      </template>
                      <template v-else-if="meta.type === 'list'">
                        <code class="redis-edit-entry is-value" :title="String(row[1] ?? '')">{{ row[1] }}</code>
                        <button
                          class="mini-btn"
                          type="button"
                          title="把该位置之后的插入下标填好"
                          :disabled="busy"
                          @click="pickInsertIndex(index + 1)"
                        >+</button>
                      </template>
                      <code v-else-if="meta.type === 'hash'" class="redis-edit-entry is-value" :title="String(row[1] ?? '')">{{ row[1] }}</code>
                      <button class="mini-btn" type="button" :disabled="busy" @click="removeEntry(row)">×</button>
                    </div>
                  </div>
                </template>
              </template>
            </template>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">编辑、重命名与删除会立即作用于当前键</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" title="重新读取" @click="load">
                <RefreshCw :size="12" :stroke-width="1.8" />
                刷新
              </button>
              <button class="dlg-btn" type="button" @click="copyName">
                <Copy :size="12" :stroke-width="1.8" />
                键名
              </button>
              <button v-if="stringValue !== null" class="dlg-btn" type="button" @click="copyValue">
                <Copy :size="12" :stroke-width="1.8" />
                键值
              </button>
              <button class="dlg-btn" type="button" @click="openInQuery">
                <ExternalLink :size="12" :stroke-width="1.8" />
                在查询中打开
              </button>
              <button class="dlg-btn" type="button" :disabled="busy" @click="renameOpen = true">
                <Pencil :size="12" :stroke-width="1.8" />
                重命名
              </button>
              <button class="dlg-btn is-danger" type="button" :disabled="busy" @click="removeKey">
                <Trash2 :size="12" :stroke-width="1.8" />
                删除
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>

  <ObjectNameDialog
    :open="renameOpen"
    title="重命名键"
    :subtitle="database"
    label="新键名"
    :initial="name"
    confirm-label="重命名"
    @close="renameOpen = false"
    @submit="submitRename"
  />
</template>
