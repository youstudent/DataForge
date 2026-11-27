<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { cancelTask, createTaskId } from '@/lib/tasks'
import {
  dbCharacterSets,
  dbTableConvertCharsetApply,
  dbTableConvertCharsetPreview,
  onConvertProgress,
  type DbCharsetOption,
  type DbCollationOption,
  type DbTaskProgress,
} from './db'

const props = defineProps<{
  open: boolean
  connectionId?: string
  database: string
  table: string
  currentCharset?: string
  currentCollation?: string
  estimatedRows?: number
}>()

const emit = defineEmits<{ close: []; applied: [] }>()
const { push } = useToast()

const FALLBACK_CHARSETS: DbCharsetOption[] = [
  { name: 'utf8mb4', defaultCollation: 'utf8mb4_unicode_ci', description: 'UTF-8 Unicode', maxLength: 4 },
  { name: 'utf8', defaultCollation: 'utf8_general_ci', description: 'UTF-8', maxLength: 3 },
  { name: 'latin1', defaultCollation: 'latin1_swedish_ci', description: 'West European', maxLength: 1 },
  { name: 'gbk', defaultCollation: 'gbk_chinese_ci', description: 'Simplified Chinese', maxLength: 2 },
  { name: 'gb18030', defaultCollation: 'gb18030_chinese_ci', description: 'Chinese', maxLength: 4 },
  { name: 'big5', defaultCollation: 'big5_chinese_ci', description: 'Traditional Chinese', maxLength: 2 },
  { name: 'ascii', defaultCollation: 'ascii_general_ci', description: 'US ASCII', maxLength: 1 },
  { name: 'binary', defaultCollation: 'binary', description: 'Binary', maxLength: 1 },
]

const FALLBACK_COLLATIONS: DbCollationOption[] = FALLBACK_CHARSETS.map(item => ({
  name: item.defaultCollation,
  charset: item.name,
  isDefault: true,
}))

const CHARSET_ORDER = ['utf8mb4', 'utf8mb3', 'utf8', 'latin1', 'gbk', 'gb18030', 'big5', 'ascii', 'binary']

const charsets = ref<DbCharsetOption[]>([])
const collations = ref<DbCollationOption[]>([])
const targetCharset = ref('')
const targetCollation = ref('')
const loading = ref(false)
const busy = ref(false)
const loadError = ref('')
const error = ref('')
const taskId = ref('')
const progress = ref<DbTaskProgress | null>(null)
const cancelling = ref(false)
let loadToken = 0
let unsubscribeProgress: (() => void) | null = null

const currentLabel = computed(() => {
  const charset = props.currentCharset || '未知'
  const collation = props.currentCollation ? ` / ${props.currentCollation}` : ''
  return `${charset}${collation}`
})

const rowsLabel = computed(() => {
  const rows = Number(props.estimatedRows) || 0
  return rows > 0 ? `约 ${rows.toLocaleString('en-US')} 行` : '行数未知'
})

const progressText = computed(() => {
  const item = progress.value
  if (!item) return '正在准备…'
  if (item.phase === 'preparing') return item.hint || '正在校验字符集与外键'
  if (item.phase === 'executing') return item.hint || '正在重建表与索引'
  return '正在执行…'
})

const charsetOptions = computed(() => {
  const list = [...charsets.value]
  if (targetCharset.value && !list.some(item => item.name === targetCharset.value)) {
    list.unshift({
      name: targetCharset.value,
      defaultCollation: targetCollation.value,
      description: '当前选择',
    })
  }
  if (props.currentCharset && !list.some(item => item.name === props.currentCharset)) {
    list.unshift({
      name: props.currentCharset,
      defaultCollation: props.currentCollation || '',
      description: '当前表',
    })
  }
  return list.sort((a, b) => {
    const ai = CHARSET_ORDER.indexOf(a.name)
    const bi = CHARSET_ORDER.indexOf(b.name)
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.name.localeCompare(b.name)
  })
})

const collationOptions = computed(() => {
  const list = collations.value.filter(item => item.charset === targetCharset.value)
  if (targetCollation.value && !list.some(item => item.name === targetCollation.value)) {
    list.unshift({ name: targetCollation.value, charset: targetCharset.value, isDefault: false })
  }
  if (props.currentCollation && props.currentCharset === targetCharset.value
    && !list.some(item => item.name === props.currentCollation)) {
    list.unshift({ name: props.currentCollation, charset: targetCharset.value, isDefault: false })
  }
  return list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
})

const defaultCollationLabel = computed(() => {
  const item = charsets.value.find(charset => charset.name === targetCharset.value)
  return item?.defaultCollation ? `字符集默认（${item.defaultCollation}）` : '字符集默认'
})

const preview = computed(() => {
  if (!targetCharset.value) return '请选择目标字符集'
  const collation = targetCollation.value ? ` COLLATE ${targetCollation.value}` : ''
  return `ALTER TABLE \`${props.database.replace(/`/g, '``')}\`.\`${props.table.replace(/`/g, '``')}\` CONVERT TO CHARACTER SET ${targetCharset.value}${collation};`
})

function applyFallback() {
  charsets.value = FALLBACK_CHARSETS.map(item => ({ ...item }))
  collations.value = FALLBACK_COLLATIONS.map(item => ({ ...item }))
}

async function loadCharacterSets() {
  const token = ++loadToken
  loading.value = true
  loadError.value = ''
  if (!props.connectionId) {
    loading.value = false
    applyFallback()
    loadError.value = '连接不可用'
    return
  }
  const result = await dbCharacterSets(props.connectionId)
  if (token !== loadToken || !props.open) return
  loading.value = false
  if (!result.ok || !result.charsets?.length) {
    loadError.value = result.error || '读取服务端字符集失败'
    applyFallback()
    return
  }
  charsets.value = result.charsets
  collations.value = result.collations ?? []
  const selected = charsets.value.find(item => item.name === targetCharset.value)
  if (!selected) {
    targetCharset.value = props.currentCharset || result.server?.charset || charsets.value[0]?.name || ''
  }
  if (targetCollation.value && !collations.value.some(item => (
    item.name === targetCollation.value && item.charset === targetCharset.value
  ))) {
    targetCollation.value = ''
  }
  if (!targetCollation.value) {
    targetCollation.value = charsets.value.find(item => item.name === targetCharset.value)?.defaultCollation || ''
  }
}

function onCharsetChange() {
  const selected = charsets.value.find(item => item.name === targetCharset.value)
  targetCollation.value = selected?.defaultCollation || ''
}

watch(() => props.open, value => {
  if (!value) {
    loadToken += 1
    return
  }
  error.value = ''
  loadError.value = ''
  loading.value = true
  busy.value = false
  taskId.value = ''
  progress.value = null
  cancelling.value = false
  targetCharset.value = props.currentCharset || 'utf8mb4'
  targetCollation.value = props.currentCollation || ''
  applyFallback()
  void loadCharacterSets()
})

async function submit() {
  if (busy.value || loading.value) return
  if (!targetCharset.value) {
    error.value = '请选择目标字符集'
    return
  }
  busy.value = true
  error.value = ''
  cancelling.value = false
  taskId.value = createTaskId('charset-convert')
  progress.value = null
  try {
    const payload = {
      connectionId: props.connectionId || '',
      database: props.database,
      table: props.table,
      charset: targetCharset.value,
      collation: targetCollation.value || null,
      requestId: taskId.value,
    }
    const previewResult = await dbTableConvertCharsetPreview(payload)
    if (!previewResult.ok || !previewResult.sql) {
      error.value = previewResult.error || '生成字符集转换语句失败'
      return
    }
    const warnings = previewResult.warnings ?? []
    const detail = [
      previewResult.sql,
      warnings.length ? '注意事项：\n' + warnings.map(warning => '• ' + warning).join('\n') : '',
    ].filter(Boolean).join('\n\n')
    const rows = Number(previewResult.estimatedRows ?? props.estimatedRows) || 0
    const rowsText = rows > 0 ? `约 ${rows.toLocaleString('en-US')} 行` : '行数未知'
    const sourceLabel = previewResult.currentCharset
      ? `${previewResult.currentCharset}${previewResult.currentCollation ? ' / ' + previewResult.currentCollation : ''}`
      : currentLabel.value
    const confirmed = await confirmDialog({
      title: '转换表字符集',
      description: `${props.database}.${props.table} · ${sourceLabel} → ${targetCharset.value}${targetCollation.value ? ' / ' + targetCollation.value : ''} · ${rowsText}`,
      detail,
      confirmLabel: '执行转换',
      tone: 'danger',
    })
    if (!confirmed) return

    const applied = await dbTableConvertCharsetApply(payload)
    if (!applied.ok) {
      error.value = applied.error || '转换表字符集失败'
      push(error.value, applied.canceled ? 'warning' : 'error')
      return
    }
    push('表字符集已转换', 'success')
    emit('applied')
    emit('close')
  } finally {
    busy.value = false
    taskId.value = ''
    cancelling.value = false
  }
}

async function cancelConvert() {
  if (!taskId.value || cancelling.value) return
  cancelling.value = true
  const result = await cancelTask(taskId.value)
  if (!result.ok) {
    cancelling.value = false
    push(result.error || '取消失败，请稍候', 'warning')
  }
}

onMounted(() => {
  unsubscribeProgress = onConvertProgress(payload => {
    if (!taskId.value || payload.taskId !== taskId.value) return
    progress.value = payload
  })
})

onBeforeUnmount(() => {
  unsubscribeProgress?.()
  unsubscribeProgress = null
})

function close() {
  if (busy.value) return
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="close">
        <div class="info-dlg is-create-db is-convert-charset" role="dialog" aria-modal="true" aria-label="转换表字符集">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">转换表字符集</span>
              <span class="dlg-subtitle">{{ database }}.{{ table }} · 转换所有字符型字段</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <div class="charset-convert-current">
              <span class="dlg-label">当前表默认</span>
              <code>{{ currentLabel }}</code>
              <span>{{ rowsLabel }}</span>
            </div>

            <label class="dlg-field">
              <span class="dlg-label">目标字符集</span>
              <span class="dlg-input is-mono">
                <select v-model="targetCharset" :disabled="loading || busy" aria-label="目标字符集" @change="onCharsetChange">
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
                <select v-model="targetCollation" :disabled="loading || busy || !targetCharset" aria-label="目标排序规则">
                  <option value="">{{ defaultCollationLabel }}</option>
                  <option v-for="item in collationOptions" :key="item.name" :value="item.name">
                    {{ item.name }}{{ item.isDefault ? ' · 默认' : '' }}
                  </option>
                </select>
              </span>
            </label>

            <p v-if="loading" class="set-hint">正在读取服务端字符集…</p>
            <div v-else-if="loadError" class="db-create-warning">
              <span>{{ loadError }}，已切换为常用字符集列表</span>
              <button class="tool-btn" type="button" :disabled="busy" @click="loadCharacterSets">重试</button>
            </div>

            <p class="charset-convert-danger">
              该操作会重写表内所有字符型字段并重建索引，期间可能长时间锁表，DDL 无法回滚。执行前请确认已有备份。
            </p>

            <div class="db-create-preview-block">
              <span class="dlg-label">将执行</span>
              <pre class="db-create-preview">{{ preview }}</pre>
            </div>

            <div v-if="busy && taskId" class="task-progress" role="status" aria-live="polite">
              <div class="task-progress-head">
                <span class="task-progress-text">{{ progressText }}</span>
                <span class="set-hint">{{ cancelling ? '正在取消…' : '单条 ALTER TABLE，取消会尝试终止语句' }}</span>
              </div>
              <div class="task-progress-bar is-indeterminate"><span /></div>
            </div>

            <p v-if="error" class="dlg-warning">{{ error }}</p>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">执行前会再次展示服务端生成的 SQL 和风险提示</span>
            <div class="dlg-footer-actions">
              <button v-if="busy" class="dlg-btn" type="button" :disabled="cancelling" @click="cancelConvert">
                {{ cancelling ? '取消中…' : '取消转换' }}
              </button>
              <button v-else class="dlg-btn" type="button" @click="close">取消</button>
              <button class="dlg-btn is-danger" type="button" :disabled="loading || busy || !targetCharset" @click="submit">
                {{ busy ? '处理中…' : '预览并转换' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>