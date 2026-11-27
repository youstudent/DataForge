<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { dbCreateView } from './db'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
}>()

const emit = defineEmits<{ close: []; applied: [{ name: string }] }>()
const { push } = useToast()

const name = ref('')
const select = ref('')
const busy = ref(false)
const error = ref('')
const nameInput = ref<HTMLInputElement>()

const preview = computed(() => {
  const view = name.value.trim() || 'view_name'
  const body = select.value.trim() || 'SELECT ...'
  return `CREATE OR REPLACE VIEW \`${props.database}\`.\`${view}\` AS\n${body};`
})

watch(() => props.open, async value => {
  if (!value) return
  name.value = ''
  select.value = ''
  error.value = ''
  busy.value = false
  await nextTick()
  nameInput.value?.focus()
})

async function submit() {
  if (busy.value) return
  const view = name.value.trim()
  if (!view) {
    error.value = '请填写视图名称'
    return
  }
  if (!/^[A-Za-z0-9_$]{1,64}$/.test(view)) {
    error.value = '视图名只能包含字母、数字、下划线和 $，最长 64 个字符'
    return
  }
  const body = select.value.trim()
  if (!body) {
    error.value = '请填写 SELECT 查询'
    return
  }
  if (!/^(select|with)\b/i.test(body)) {
    error.value = '视图定义需要以 SELECT 或 WITH 开头'
    return
  }

  busy.value = true
  error.value = ''
  try {
    const result = await dbCreateView(props.connectionId, {
      database: props.database,
      name: view,
      select: body,
    })
    if (!result.ok) {
      error.value = result.error ?? '创建视图失败'
      push(error.value, 'error')
      return
    }
    push(`视图 ${props.database}.${view} 已创建`, 'success')
    emit('applied', { name: view })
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
        <div class="info-dlg is-new-view" role="dialog" aria-modal="true" aria-label="新建视图">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">新建视图</span>
              <span class="dlg-subtitle">{{ database }} · 保存时创建或覆盖同名视图</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <label class="dlg-field">
              <span class="dlg-label">视图名称</span>
              <span class="dlg-input is-mono" :class="{ 'is-invalid': Boolean(error) && !name.trim() }">
                <input
                  ref="nameInput"
                  v-model="name"
                  type="text"
                  maxlength="64"
                  placeholder="例如：v_active_users"
                  aria-label="视图名称"
                  :disabled="busy"
                  @input="error = ''"
                />
              </span>
            </label>

            <label class="dlg-field">
              <span class="dlg-label">SELECT 查询</span>
              <textarea
                v-model="select"
                class="obj-sql-input is-select"
                spellcheck="false"
                placeholder="SELECT id, name FROM users WHERE status = 1"
                aria-label="视图 SELECT 查询"
                :disabled="busy"
                @input="error = ''"
              />
            </label>

            <div class="db-create-preview-block">
              <span class="dlg-label">将执行</span>
              <pre class="db-create-preview">{{ preview }}</pre>
            </div>

            <p v-if="error" class="dlg-warning">{{ error }}</p>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">视图依赖的表被修改后，视图可能需要重建</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" :disabled="busy" @click="emit('close')">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="busy" @click="submit">
                {{ busy ? '创建中…' : '创建视图' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
