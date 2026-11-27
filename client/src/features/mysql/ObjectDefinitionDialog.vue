<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { dbObjectApply, dbObjectDefinition, type DbObjectType } from './db'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
  type: DbObjectType
  name: string
}>()

const emit = defineEmits<{ close: []; applied: [{ type: DbObjectType; name: string }] }>()
const { push } = useToast()

const sql = ref('')
const original = ref('')
const context = ref<Record<string, string>>({})
const loading = ref(false)
const saving = ref(false)
const error = ref('')

const typeLabel = computed(() => ({
  table: '表',
  view: '视图',
  procedure: '存储过程',
  function: '函数',
  trigger: '触发器',
  event: '事件',
}[props.type] ?? '对象'))

/** 例程类对象没有 CREATE OR REPLACE，保存时会先 DROP 再 CREATE */
const destructive = computed(() => props.type !== 'view')
const dirty = computed(() => sql.value.trim() !== original.value.trim())

// immediate：父组件 v-if 挂载时 open 已为 true，需要立即读取定义
watch(() => props.open, value => {
  if (!value) return
  void load()
}, { immediate: true })

async function load() {
  loading.value = true
  error.value = ''
  sql.value = ''
  context.value = {}
  const result = await dbObjectDefinition(props.connectionId, {
    type: props.type,
    database: props.database,
    name: props.name,
  })
  loading.value = false
  if (!result.ok || !result.sql) {
    error.value = result.error ?? '读取定义失败'
    return
  }
  original.value = result.sql
  sql.value = result.sql
  context.value = result.context ?? {}
}

async function save() {
  if (saving.value || loading.value) return
  if (!sql.value.trim()) {
    error.value = '定义内容不能为空'
    return
  }
  if (!dirty.value) {
    push('定义没有变化', 'warning')
    return
  }

  const detail = destructive.value
    ? `${props.database}.${props.name}\n\n注意：${typeLabel.value}没有 CREATE OR REPLACE，保存会先删除原对象再按新定义创建。创建失败时原对象已被删除。`
    : `${props.database}.${props.name}`
  const ok = await confirmDialog({
    title: `保存${typeLabel.value}定义`,
    description: `将更新 ${props.database}.${props.name}`,
    detail: `${detail}\n\n${sql.value.slice(0, 4000)}`,
    confirmLabel: '保存并执行',
    tone: 'danger',
  })
  if (!ok) return

  saving.value = true
  error.value = ''
  try {
    const result = await dbObjectApply(props.connectionId, {
      type: props.type,
      database: props.database,
      name: props.name,
      sql: sql.value,
    })
    if (!result.ok) {
      error.value = result.error ?? '保存失败'
      push(error.value, 'error')
      return
    }
    push(`${typeLabel.value} ${props.name} 定义已更新`, 'success')
    original.value = sql.value
    emit('applied', { type: props.type, name: props.name })
    emit('close')
  } finally {
    saving.value = false
  }
}

function reset() {
  sql.value = original.value
  error.value = ''
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="!saving && emit('close')">
        <div class="info-dlg is-object-def" role="dialog" aria-modal="true" :aria-label="typeLabel + '定义'">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">{{ typeLabel }}定义</span>
              <span class="dlg-subtitle">{{ database }}.{{ name }} · 可编辑后直接执行</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <div v-if="Object.keys(context).length" class="obj-def-meta">
              <span v-for="(value, key) in context" :key="key" class="obj-def-meta-item">
                <span class="obj-def-meta-key">{{ key }}</span>
                <span class="obj-def-meta-value" :title="value">{{ value }}</span>
              </span>
            </div>

            <p v-if="loading" class="set-hint">正在读取定义…</p>
            <p v-else-if="error && !sql" class="dlg-warning">{{ error }}</p>

            <textarea
              v-if="!loading && sql"
              v-model="sql"
              class="obj-sql-input"
              spellcheck="false"
              :disabled="saving"
              aria-label="对象定义"
            />

            <p v-if="destructive" class="obj-def-warning">
              该对象不支持 CREATE OR REPLACE：保存会先 DROP 再 CREATE，期间对象短暂不可用；CREATE 失败则原对象已丢失。
            </p>
            <p v-if="error && sql" class="dlg-warning">{{ error }}</p>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">{{ dirty ? '有未保存的修改' : '定义未改动' }}</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" :disabled="saving || !dirty" @click="reset">撤销修改</button>
              <button class="dlg-btn" type="button" :disabled="saving" @click="emit('close')">关闭</button>
              <button
                class="dlg-btn is-primary"
                type="button"
                :disabled="saving || loading || !sql.trim()"
                @click="save"
              >
                {{ saving ? '执行中…' : '保存并执行' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
