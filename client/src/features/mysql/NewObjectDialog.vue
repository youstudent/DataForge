<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { dbObjectCreate, type DbObjectType } from './db'

type CreatableType = 'procedure' | 'function' | 'trigger' | 'event'

const props = defineProps<{
  open: boolean
  connectionId: string
  database: string
  type: CreatableType
}>()

const emit = defineEmits<{ close: []; applied: [{ type: CreatableType }] }>()
const { push } = useToast()

const META: Record<CreatableType, { label: string; keyword: string }> = {
  procedure: { label: '存储过程', keyword: 'PROCEDURE' },
  function: { label: '函数', keyword: 'FUNCTION' },
  trigger: { label: '触发器', keyword: 'TRIGGER' },
  event: { label: '事件', keyword: 'EVENT' },
}

const meta = computed(() => META[props.type])
const sql = ref('')
const busy = ref(false)
const error = ref('')
const editor = ref<HTMLTextAreaElement>()

function quoteIdent(value: string) {
  return '`' + value.replace(/`/g, '``') + '`'
}

/** 按对象类型给出可直接运行的最小模板，占位名统一用 new_* 便于用户替换 */
function templateOf(type: CreatableType, database: string) {
  const schema = quoteIdent(database || 'database')
  if (type === 'procedure') {
    return [
      `CREATE PROCEDURE ${schema}.${quoteIdent('new_procedure')}()`,
      'BEGIN',
      '  -- 在这里编写过程体',
      '  SELECT 1;',
      'END',
    ].join('\n')
  }
  if (type === 'function') {
    return [
      `CREATE FUNCTION ${schema}.${quoteIdent('new_function')}(p_id INT)`,
      'RETURNS INT',
      'DETERMINISTIC',
      'BEGIN',
      '  -- 在这里编写函数体',
      '  RETURN p_id;',
      'END',
    ].join('\n')
  }
  if (type === 'trigger') {
    return [
      `CREATE TRIGGER ${schema}.${quoteIdent('new_trigger')}`,
      `BEFORE INSERT ON ${schema}.${quoteIdent('your_table')}`,
      'FOR EACH ROW',
      'BEGIN',
      '  -- 在这里编写触发器逻辑，例如：SET NEW.created_at = NOW();',
      'END',
    ].join('\n')
  }
  return [
    `CREATE EVENT ${schema}.${quoteIdent('new_event')}`,
    'ON SCHEDULE EVERY 1 DAY',
    'STARTS CURRENT_TIMESTAMP',
    'DO',
    '  -- 在这里编写事件逻辑',
    '  SELECT 1',
  ].join('\n')
}

function validate(text: string) {
  const body = text.trim()
  if (!body) return '定义内容不能为空'
  if (!/^create\b/i.test(body)) return '定义需要以 CREATE 开头'
  const pattern = new RegExp(`^create\\s+(?:definer\\s*=\\s*\\S+\\s+)?${meta.value.keyword}\\b`, 'i')
  if (!pattern.test(body)) return `未能识别为 CREATE ${meta.value.keyword} 语句`
  return ''
}

// immediate：父组件 v-if 挂载时 open 已为 true，需要立即填入模板
watch(() => props.open, async value => {
  if (!value) return
  sql.value = templateOf(props.type, props.database)
  error.value = ''
  busy.value = false
  await nextTick()
  editor.value?.focus()
  editor.value?.setSelectionRange(0, 0)
}, { immediate: true })

watch(() => props.type, () => {
  if (props.open) sql.value = templateOf(props.type, props.database)
})

async function submit() {
  if (busy.value) return
  const problem = validate(sql.value)
  if (problem) {
    error.value = problem
    return
  }
  busy.value = true
  error.value = ''
  try {
    const result = await dbObjectCreate(props.connectionId, {
      type: props.type as DbObjectType,
      database: props.database,
      sql: sql.value,
    })
    if (!result.ok) {
      error.value = result.error ?? `新建${meta.value.label}失败`
      push(error.value, 'error')
      return
    }
    push(`${meta.value.label}已创建`, 'success')
    emit('applied', { type: props.type })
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
        <div class="info-dlg is-object-def" role="dialog" aria-modal="true" :aria-label="`新建${meta.label}`">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">新建{{ meta.label }}</span>
              <span class="dlg-subtitle">{{ database }} · 单条 CREATE 语句，同名对象会报错而不是覆盖</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <label class="dlg-field">
              <span class="dlg-label">{{ meta.label }}定义</span>
              <textarea
                ref="editor"
                v-model="sql"
                class="obj-sql-input"
                spellcheck="false"
                :disabled="busy"
                :aria-label="`${meta.label}定义`"
                @input="error = ''"
              />
            </label>

            <p class="obj-def-warning">
              执行前请把模板里的占位名称（new_*、your_table）替换成实际值；对象名建议写全
              <code>{{ database }}.对象名</code>，避免创建到默认库。
            </p>
            <p v-if="type === 'event'" class="set-hint">
              事件依赖服务端 event_scheduler 开启（<code>SET GLOBAL event_scheduler = ON</code>），否则事件不会自动执行。
            </p>
            <p v-if="type === 'trigger'" class="set-hint">
              触发器语法因版本而异，MySQL 5.7 / 8.0 均支持模板中的 BEGIN … END 写法。
            </p>
            <p v-if="error" class="dlg-warning">{{ error }}</p>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">需要 CREATE ROUTINE / TRIGGER / EVENT 权限</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" :disabled="busy" @click="emit('close')">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="busy" @click="submit">
                {{ busy ? '创建中…' : `创建${meta.label}` }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
