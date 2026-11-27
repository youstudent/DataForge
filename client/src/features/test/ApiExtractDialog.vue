<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { readJsonPath, toVariableValue } from './extract'
import { useApiGlobals } from './globals'
import { blankRow } from './requests'

const open = defineModel<boolean>('open', { required: true })
const props = defineProps<{
  /** 已解析的响应 JSON */
  json?: unknown
  /** 打开时预填的路径（例如从某个节点点进来） */
  path?: string
}>()

const { push } = useToast()
const { variables, activeEnvironment } = useApiGlobals()

/** 有激活环境时写入该环境，否则写进默认变量（与发送时的解析顺序一致） */
const targetRows = computed(() => (activeEnvironment.value ? activeEnvironment.value.variables : variables.value))

const pathInput = ref('')
const name = ref('')
const error = ref('')

watch(open, value => {
  if (!value) return
  pathInput.value = props.path ?? ''
  error.value = ''
  name.value = pathInput.value ? suggestName(pathInput.value) : ''
})

function suggestName(rawPath: string): string {
  const segments = rawPath
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map(part => part.trim())
    .filter(Boolean)
  const last = segments[segments.length - 1] ?? ''
  // 数组下标（纯数字）不拿来做变量名，退回上一层
  if (/^\d+$/.test(last)) return segments[segments.length - 2] || ''
  return last.replace(/[^A-Za-z0-9_.-]/g, '')
}

const result = computed(() => (pathInput.value.trim() ? readJsonPath(props.json, pathInput.value) : { ok: false, error: '请填写字段路径' }))

const preview = computed(() => {
  const current = result.value
  if (!current.ok) return current.error ?? '路径无效'
  const value = toVariableValue(current.value)
  if (!value) return '（空值）'
  return value.length > 240 ? `${value.slice(0, 240)}…` : value
})

function save() {
  error.value = ''
  const variableName = name.value.trim()
  if (!variableName) {
    error.value = '请填写变量名'
    return
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(variableName)) {
    error.value = '变量名只能包含字母、数字、下划线、点和短横线'
    return
  }
  const current = result.value
  if (!current.ok) {
    error.value = current.error ?? '路径解析失败'
    return
  }
  const value = toVariableValue(current.value)
  const rows = targetRows.value
  const existing = rows.find(row => row.key.trim() === variableName)
  if (existing) {
    existing.value = value
    existing.enabled = true
    if (!existing.desc.trim()) existing.desc = `取自 ${pathInput.value.trim()}`
  } else {
    const meaningful = rows.filter(row => row.key.trim() || row.value.trim())
    const row = blankRow()
    row.key = variableName
    row.value = value
    row.desc = `取自 ${pathInput.value.trim()}`
    if (activeEnvironment.value) {
      activeEnvironment.value.variables = [...meaningful, row, blankRow()]
    } else {
      variables.value = [...meaningful, row, blankRow()]
    }
  }
  const target = activeEnvironment.value ? `环境 ${activeEnvironment.value.name}` : '默认变量'
  push(`已写入环境变量 {{${variableName}}}（${target}）`, 'success')
  open.value = false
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
        <div class="api-globals api-extract" role="dialog" aria-modal="true" aria-label="从响应提取变量">
          <div class="api-globals-head">
            <h2>从响应提取变量</h2>
            <p>
              按路径取出响应里的字段，写进环境变量，之后在 URL、请求头或请求体里用
              <code v-pre>{{变量名}}</code>
              引用即可。
            </p>
            <button class="api-globals-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </div>

          <div class="api-globals-body api-extract-body">
            <label class="api-extract-field">
              <span>字段路径</span>
              <input
                v-model="pathInput"
                class="api-field-input"
                spellcheck="false"
                placeholder="如 data.token、data.list[0].id"
                @input="error = ''"
              />
            </label>
            <label class="api-extract-field">
              <span>变量名</span>
              <input
                v-model="name"
                class="api-field-input"
                spellcheck="false"
                placeholder="如 token、firstId"
                @input="error = ''"
              />
            </label>

            <div class="api-extract-preview" :class="{ 'is-error': !result.ok }">
              <span class="api-extract-preview-label">{{ result.ok ? '取到的值' : '路径解析失败' }}</span>
              <code>{{ preview }}</code>
            </div>
            <p v-if="error" class="api-json-error">{{ error }}</p>
            <p class="api-globals-hint">
              变量名已存在时会直接覆盖原值；数组下标既可以写 <code>list[0]</code>，也可以写 <code>list.0</code>。
            </p>
          </div>

          <div class="api-globals-foot">
            <span>
              提取的变量保存在「公共配置 · {{ activeEnvironment ? '环境 ' + activeEnvironment.name : '环境变量' }}」
            </span>
            <span class="api-history-actions">
              <button class="dlg-btn" type="button" @click="close">取消</button>
              <button class="dlg-btn is-primary" type="button" @click="save">保存变量</button>
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
