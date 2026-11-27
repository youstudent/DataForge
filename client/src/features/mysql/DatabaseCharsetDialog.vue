<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import {
  dbCharacterSets,
  dbDatabaseCharsetApply,
  dbDatabaseCharsetPreview,
  type DbCharsetOption,
  type DbCollationOption,
} from './db'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
}>()

const emit = defineEmits<{ close: []; applied: [] }>()
const { push } = useToast()

const charsets = ref<DbCharsetOption[]>([])
const collations = ref<DbCollationOption[]>([])
const charset = ref('')
const collation = ref('')
const currentCharset = ref('')
const currentCollation = ref('')
const loading = ref(false)
const busy = ref(false)
const loadError = ref('')
const error = ref('')
let loadToken = 0

const CHARSET_ORDER = ['utf8mb4', 'utf8mb3', 'utf8', 'latin1', 'gbk', 'gb18030', 'big5', 'ascii', 'binary']

const charsetOptions = computed(() => [...charsets.value].sort((a, b) => {
  const ai = CHARSET_ORDER.indexOf(a.name)
  const bi = CHARSET_ORDER.indexOf(b.name)
  return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.name.localeCompare(b.name)
}))

const collationOptions = computed(() => collations.value
  .filter(item => item.charset === charset.value)
  .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)))

const currentLabel = computed(() => {
  if (!currentCharset.value) return '未知'
  return currentCharset.value + (currentCollation.value ? ' / ' + currentCollation.value : '')
})

const preview = computed(() => (
  `ALTER DATABASE \`${props.database}\` CHARACTER SET ${charset.value || 'utf8mb4'}`
  + (collation.value ? ` COLLATE ${collation.value}` : '') + ';'
))

function onCharsetChange() {
  const selected = charsets.value.find(item => item.name === charset.value)
  collation.value = selected?.defaultCollation || ''
}

watch(() => props.open, async value => {
  if (!value) {
    loadToken += 1
    return
  }
  error.value = ''
  loadError.value = ''
  busy.value = false
  loading.value = true
  charsets.value = []
  collations.value = []
  charset.value = ''
  collation.value = ''
  const token = ++loadToken
  const result = await dbCharacterSets(props.connectionId)
  if (token !== loadToken || !props.open) return
  loading.value = false
  if (!result.ok || !result.charsets?.length) {
    loadError.value = result.error || '读取服务端字符集失败'
    return
  }
  charsets.value = result.charsets
  collations.value = result.collations ?? []

  // 读库的当前默认字符集：借用预览接口的返回值，避免再加一个 IPC
  const serverCharset = result.server?.charset || 'utf8mb4'
  const info = await dbDatabaseCharsetPreview(props.connectionId, {
    database: props.database,
    charset: serverCharset,
  })
  if (token !== loadToken || !props.open) return
  if (info.ok) {
    currentCharset.value = info.currentCharset || ''
    currentCollation.value = info.currentCollation || ''
  }
  charset.value = currentCharset.value || serverCharset
  const selected = charsets.value.find(item => item.name === charset.value)
  collation.value = currentCollation.value || selected?.defaultCollation || ''
})

async function submit() {
  if (busy.value || loading.value || !charset.value) return
  busy.value = true
  error.value = ''
  try {
    const payload = { database: props.database, charset: charset.value, collation: collation.value || null }
    const previewResult = await dbDatabaseCharsetPreview(props.connectionId, payload)
    if (!previewResult.ok || !previewResult.sql) {
      error.value = previewResult.error ?? '生成字符集语句失败'
      return
    }
    const warnings = previewResult.warnings ?? []
    const ok = await confirmDialog({
      title: '修改数据库默认字符集',
      description: `${props.database} · ${previewResult.currentCharset ?? currentLabel.value} → ${charset.value}${collation.value ? ' / ' + collation.value : ''}`,
      detail: [previewResult.sql, warnings.length ? '注意事项：\n' + warnings.map(item => '• ' + item).join('\n') : '']
        .filter(Boolean).join('\n\n'),
      confirmLabel: '执行修改',
      tone: 'danger',
    })
    if (!ok) return

    const applied = await dbDatabaseCharsetApply(props.connectionId, payload)
    if (!applied.ok) {
      error.value = applied.error ?? '修改失败'
      push(error.value, 'error')
      return
    }
    push(`数据库 ${props.database} 默认字符集已更新`, 'success')
    emit('applied')
    emit('close')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="!busy && emit('close')">
        <div class="info-dlg is-narrow" role="dialog" aria-modal="true" aria-label="数据库字符集">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">数据库字符集</span>
              <span class="dlg-subtitle">{{ database }} · 只修改新建表的默认值</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <div class="charset-convert-current">
              <span class="dlg-label">当前默认</span>
              <code>{{ currentLabel }}</code>
            </div>

            <label class="dlg-field">
              <span class="dlg-label">目标字符集</span>
              <span class="dlg-input is-mono">
                <select v-model="charset" :disabled="loading || busy" aria-label="目标字符集" @change="onCharsetChange">
                  <option value="">请选择字符集</option>
                  <option v-for="item in charsetOptions" :key="item.name" :value="item.name">
                    {{ item.name }}{{ item.description ? ' · ' + item.description : '' }}
                  </option>
                </select>
              </span>
            </label>

            <label class="dlg-field">
              <span class="dlg-label">目标排序规则</span>
              <span class="dlg-input is-mono">
                <select v-model="collation" :disabled="loading || busy || !charset" aria-label="目标排序规则">
                  <option value="">字符集默认</option>
                  <option v-for="item in collationOptions" :key="item.name" :value="item.name">
                    {{ item.name }}{{ item.isDefault ? ' · 默认' : '' }}
                  </option>
                </select>
              </span>
            </label>

            <p v-if="loading" class="set-hint">正在读取服务端字符集…</p>
            <p v-else-if="loadError" class="dlg-warning">{{ loadError }}</p>

            <div class="db-create-preview-block">
              <span class="dlg-label">将执行</span>
              <pre class="db-create-preview">{{ preview }}</pre>
            </div>

            <p class="set-hint">已有表和字段的字符集不会改变，需要逐表转换。</p>
            <p v-if="error" class="dlg-warning">{{ error }}</p>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">执行前会再次展示 SQL 与影响范围</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" :disabled="busy" @click="emit('close')">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="loading || busy || !charset" @click="submit">
                {{ busy ? '执行中…' : '预览并修改' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
