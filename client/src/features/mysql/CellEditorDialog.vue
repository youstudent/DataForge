<script setup lang="ts">
/**
 * 单元格大文本编辑器：JSON / BLOB / 长文本在表格里只有一行输入框，改起来没法看。
 * 双击这类单元格或右键「编辑大文本」时打开这里；JSON 列会做格式校验与格式化。
 */
import { Check, Wand2, X } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const open = defineModel<boolean>('open', { required: true })

const props = withDefaults(defineProps<{
  value: string
  columnName: string
  columnType: string
  isJson?: boolean
}>(), { isJson: false })

const emit = defineEmits<{ save: [value: string] }>()

const draft = ref('')
const textarea = ref<HTMLTextAreaElement>()

const jsonError = computed(() => {
  if (!props.isJson) return ''
  const text = draft.value.trim()
  if (!text) return ''
  try {
    JSON.parse(text)
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : '格式不正确'
  }
})

const canSave = computed(() => !jsonError.value)

watch(open, async value => {
  if (!value) return
  draft.value = props.value
  await nextTick()
  textarea.value?.focus()
})

function close() {
  open.value = false
}

function save() {
  if (!canSave.value) return
  emit('save', draft.value)
  open.value = false
}

/** 只有合法 JSON 才重排；解析失败时保持原样，让用户自己改 */
function formatJson() {
  const text = draft.value.trim()
  if (!text) return
  try {
    draft.value = JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    /* 交给下方的错误提示 */
  }
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    return
  }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    save()
  }
}

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="confirm-scrim" @mousedown.self="close">
        <div class="cell-editor" role="dialog" aria-modal="true" :aria-label="`编辑 ${props.columnName}`">
          <header class="cell-editor-head">
            <div class="cell-editor-title">
              <span class="cell-editor-name">{{ props.columnName }}</span>
              <span class="cell-editor-type">{{ props.columnType }}</span>
            </div>
            <button class="confirm-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </header>

          <textarea
            ref="textarea"
            v-model="draft"
            class="cell-editor-body"
            :class="{ 'is-invalid': Boolean(jsonError) }"
            spellcheck="false"
            :placeholder="props.isJson ? '{ }' : '单元格内容'"
          />

          <footer class="cell-editor-foot">
            <span class="cell-editor-hint" :class="{ 'is-error': Boolean(jsonError) }">
              {{ jsonError
                ? `JSON 解析失败：${jsonError}`
                : `${draft.length} 字符 · Ctrl/⌘ + Enter 保存，Esc 关闭` }}
            </span>
            <div class="cell-editor-actions">
              <button v-if="props.isJson" class="dlg-btn" type="button" title="格式化 JSON" @click="formatJson">
                <Wand2 :size="11" :stroke-width="1.9" />
                格式化
              </button>
              <button class="dlg-btn" type="button" @click="close">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="!canSave" @click="save">
                <Check :size="11" :stroke-width="2.2" />
                保存
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
