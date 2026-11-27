<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  subtitle?: string
  label?: string
  initial?: string
  confirmLabel?: string
  /** 显示「同时复制数据」复选框（复制表结构时使用） */
  withDataOption?: boolean
}>(), {
  subtitle: '',
  label: '名称',
  initial: '',
  confirmLabel: '确定',
  withDataOption: false,
})

const emit = defineEmits<{ close: []; submit: [{ name: string; withData: boolean }] }>()

const name = ref('')
const withData = ref(false)
const invalid = ref('')
const input = ref<HTMLInputElement>()

watch(() => props.open, async value => {
  if (!value) return
  name.value = props.initial
  withData.value = false
  invalid.value = ''
  await nextTick()
  input.value?.focus()
  input.value?.select()
})

function submit() {
  const value = name.value.trim()
  if (!value) {
    invalid.value = '名称不能为空'
    return
  }
  if (value.length > 64) {
    invalid.value = '名称不能超过 64 个字符'
    return
  }
  emit('submit', { name: value, withData: withData.value })
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="emit('close')">
        <div class="info-dlg is-narrow" role="dialog" aria-modal="true" :aria-label="title">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">{{ title }}</span>
              <span v-if="subtitle" class="dlg-subtitle">{{ subtitle }}</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <label class="dlg-field">
              <span class="dlg-label">{{ label }}</span>
              <span class="dlg-input is-mono" :class="{ 'is-invalid': invalid }">
                <input
                  ref="input"
                  v-model="name"
                  type="text"
                  maxlength="64"
                  :aria-label="label"
                  @keydown.enter="submit"
                  @input="invalid = ''"
                />
              </span>
            </label>

            <label v-if="withDataOption" class="designer-check">
              <input v-model="withData" type="checkbox" />
              <span>同时复制表数据（大表会明显变慢）</span>
            </label>

            <p v-if="invalid" class="dlg-warning">{{ invalid }}</p>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">名称最长 64 个字符，表内不能重名</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" @click="emit('close')">取消</button>
              <button class="dlg-btn is-primary" type="button" @click="submit">{{ confirmLabel }}</button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
