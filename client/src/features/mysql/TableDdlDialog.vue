<script setup lang="ts">
import { Check, Copy, X } from 'lucide-vue-next'
import { ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { dbObjectDefinition } from './db'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
  table: string
}>()

const emit = defineEmits<{ close: []; openQuery: [{ sql: string }] }>()
const { push } = useToast()

const sql = ref('')
const context = ref<Record<string, string>>({})
const loading = ref(false)
const error = ref('')
const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

// immediate：父组件用 v-if 挂载本组件时 open 已经是 true，必须立即加载一次
watch(() => props.open, value => {
  if (value) void load()
}, { immediate: true })

async function load() {
  loading.value = true
  error.value = ''
  sql.value = ''
  context.value = {}
  copied.value = false
  const result = await dbObjectDefinition(props.connectionId, {
    type: 'table',
    database: props.database,
    name: props.table,
  })
  loading.value = false
  if (!result.ok || !result.sql) {
    error.value = result.error ?? '读取建表语句失败'
    return
  }
  sql.value = result.sql
  context.value = result.context ?? {}
}

async function copy() {
  if (!sql.value) return
  try {
    await navigator.clipboard.writeText(sql.value)
    copied.value = true
    push('已复制建表语句', 'success')
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = false }, 1600)
  } catch {
    push('复制失败，请检查剪贴板权限', 'error')
  }
}

function openQuery() {
  if (!sql.value) return
  emit('openQuery', { sql: sql.value })
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="emit('close')">
        <div class="info-dlg is-object-def" role="dialog" aria-modal="true" aria-label="查看建表语句">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">建表语句</span>
              <span class="dlg-subtitle">{{ database }}.{{ table }} · 复制后可直接在别处执行</span>
            </div>
            <button class="dlg-close" type="button" title="关闭" aria-label="关闭" @click="emit('close')">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <p v-if="loading" class="set-hint">正在读取建表语句…</p>
            <p v-else-if="error" class="dlg-warning">{{ error }}</p>

            <template v-else>
              <div v-if="Object.keys(context).length" class="obj-def-meta">
                <span v-for="(value, key) in context" :key="key" class="obj-def-meta-item">
                  <span class="obj-def-meta-key">{{ key }}</span>
                  <span class="obj-def-meta-value" :title="value">{{ value }}</span>
                </span>
              </div>
              <pre class="obj-ddl-preview">{{ sql }}</pre>
            </template>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">SHOW CREATE TABLE 返回的原始定义</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" @click="emit('close')">关闭</button>
              <button class="dlg-btn" type="button" :disabled="!sql" @click="openQuery">在查询中打开</button>
              <button class="dlg-btn is-primary" type="button" :disabled="!sql" @click="copy">
                <Check v-if="copied" :size="12" :stroke-width="2.2" />
                <Copy v-else :size="12" :stroke-width="1.9" />
                {{ copied ? '已复制' : '复制语句' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
