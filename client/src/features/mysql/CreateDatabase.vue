<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { dbCharacterSets, type DbCharsetOption, type DbCollationOption } from './db'
import { buildCreateDatabaseSql } from './sql'

const props = defineProps<{ open: boolean; connectionId?: string }>()
const emit = defineEmits<{
  close: []
  submit: [{ name: string; charset?: string; collation?: string }]
}>()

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

const FALLBACK_COLLATIONS: DbCollationOption[] = [
  { name: 'utf8mb4_unicode_ci', charset: 'utf8mb4', isDefault: true },
  { name: 'utf8mb4_general_ci', charset: 'utf8mb4', isDefault: false },
  { name: 'utf8mb4_bin', charset: 'utf8mb4', isDefault: false },
  { name: 'utf8_general_ci', charset: 'utf8', isDefault: true },
  { name: 'utf8_unicode_ci', charset: 'utf8', isDefault: false },
  { name: 'utf8_bin', charset: 'utf8', isDefault: false },
  { name: 'latin1_swedish_ci', charset: 'latin1', isDefault: true },
  { name: 'latin1_general_ci', charset: 'latin1', isDefault: false },
  { name: 'latin1_bin', charset: 'latin1', isDefault: false },
  { name: 'gbk_chinese_ci', charset: 'gbk', isDefault: true },
  { name: 'gbk_bin', charset: 'gbk', isDefault: false },
  { name: 'gb18030_chinese_ci', charset: 'gb18030', isDefault: true },
  { name: 'gb18030_bin', charset: 'gb18030', isDefault: false },
  { name: 'big5_chinese_ci', charset: 'big5', isDefault: true },
  { name: 'big5_bin', charset: 'big5', isDefault: false },
  { name: 'ascii_general_ci', charset: 'ascii', isDefault: true },
  { name: 'ascii_bin', charset: 'ascii', isDefault: false },
  { name: 'binary', charset: 'binary', isDefault: true },
]

const CHARSET_ORDER = ['utf8mb4', 'utf8mb3', 'utf8', 'latin1', 'gbk', 'gb18030', 'big5', 'ascii', 'binary']

const name = ref('')
const invalid = ref(false)
const input = ref<HTMLInputElement>()
const charsets = ref<DbCharsetOption[]>([])
const collations = ref<DbCollationOption[]>([])
const charset = ref('')
const collation = ref('')
const serverCharset = ref('')
const serverCollation = ref('')
const loading = ref(false)
const loadError = ref('')
let loadToken = 0

const charsetOptions = computed(() => [...charsets.value].sort((a, b) => {
  const ai = CHARSET_ORDER.indexOf(a.name)
  const bi = CHARSET_ORDER.indexOf(b.name)
  return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.name.localeCompare(b.name)
}))

const selectedCharset = computed(() => charsets.value.find(item => item.name === charset.value))

const collationOptions = computed(() => collations.value
  .filter(item => item.charset === charset.value)
  .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name)))

const serverDefaultLabel = computed(() => {
  if (!serverCharset.value) return '服务器默认'
  const collationName = serverCollation.value ? ` / ${serverCollation.value}` : ''
  return `服务器默认（${serverCharset.value}${collationName}）`
})

const defaultCollationLabel = computed(() => {
  if (!charset.value) return '跟随服务器默认'
  const defaultName = serverCharset.value ? selectedCharset.value?.defaultCollation : ''
  return defaultName ? `字符集默认（${defaultName}）` : '字符集默认'
})

const preview = computed(() => buildCreateDatabaseSql(
  name.value.trim() || 'database_name',
  charset.value || undefined,
  collation.value || undefined,
))

function applyFallback() {
  charsets.value = FALLBACK_CHARSETS.map(item => ({ ...item }))
  collations.value = FALLBACK_COLLATIONS.map(item => ({ ...item }))
  serverCharset.value = ''
  serverCollation.value = ''
}

async function loadCharacterSets() {
  const token = ++loadToken
  loadError.value = ''
  if (!props.connectionId) {
    loading.value = false
    applyFallback()
    return
  }
  loading.value = true
  const result = await dbCharacterSets(props.connectionId)
  if (token !== loadToken || !props.open) return
  loading.value = false
  if (!result.ok || !result.charsets?.length) {
    loadError.value = result.error || '读取服务端字符集失败'
    charset.value = ''
    collation.value = ''
    applyFallback()
    return
  }
  charsets.value = result.charsets
  collations.value = result.collations ?? []
  serverCharset.value = result.server?.charset ?? ''
  serverCollation.value = result.server?.collation ?? ''
  if (charset.value && !charsets.value.some(item => item.name === charset.value)) charset.value = ''
  if (collation.value && !collations.value.some(item => (
    item.name === collation.value && item.charset === charset.value
  ))) collation.value = ''
}

watch(() => props.open, async value => {
  if (!value) {
    loadToken += 1
    return
  }
  name.value = ''
  invalid.value = false
  charset.value = ''
  collation.value = ''
  loadError.value = ''
  applyFallback()
  loading.value = true
  await nextTick()
  window.setTimeout(() => input.value?.focus(), 60)
  void loadCharacterSets()
})

watch(charset, () => {
  collation.value = ''
})

function submit() {
  if (loading.value) return
  const value = name.value.trim()
  if (!/^[A-Za-z0-9_$-]{1,64}$/.test(value)) {
    invalid.value = true
    return
  }
  if (charset.value && !/^[A-Za-z0-9_]+$/.test(charset.value)) return
  if (collation.value && !/^[A-Za-z0-9_]+$/.test(collation.value)) return
  emit('submit', {
    name: value,
    charset: charset.value || undefined,
    collation: collation.value || undefined,
  })
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div v-if="open" class="dlg-scrim" @mousedown.self="emit('close')">
        <div class="info-dlg is-narrow is-create-db" role="dialog" aria-modal="true" aria-label="新建数据库">
          <header class="dlg-header">
            <div class="dlg-heading">
              <span class="dlg-title">新建数据库</span>
              <span class="dlg-subtitle">将在当前连接上执行 CREATE DATABASE，可指定字符集和排序规则</span>
            </div>
          </header>

          <div class="dlg-divider" />

          <div class="dlg-body">
            <label class="dlg-field">
              <span class="dlg-label">数据库名称</span>
              <span class="dlg-input is-mono" :class="{ 'is-invalid': invalid }">
                <input
                  ref="input"
                  v-model="name"
                  type="text"
                  maxlength="64"
                  placeholder="例如：app_prod_v2"
                  aria-label="数据库名称"
                  @keydown.enter="submit"
                  @input="invalid = false"
                />
              </span>
            </label>
            <p class="set-hint">仅支持字母、数字、下划线、$ 和 -，最长 64 个字符</p>

            <label class="dlg-field">
              <span class="dlg-label">字符集</span>
              <span class="dlg-input is-mono">
                <select v-model="charset" :disabled="loading" aria-label="数据库字符集">
                  <option value="">{{ serverDefaultLabel }}</option>
                  <option v-for="item in charsetOptions" :key="item.name" :value="item.name">
                    {{ item.name }}{{ item.description ? ' · ' + item.description : '' }}
                  </option>
                </select>
              </span>
            </label>

            <label class="dlg-field">
              <span class="dlg-label">排序规则</span>
              <span class="dlg-input is-mono">
                <select v-model="collation" :disabled="loading || !charset" aria-label="数据库排序规则">
                  <option value="">{{ defaultCollationLabel }}</option>
                  <option v-for="item in collationOptions" :key="item.name" :value="item.name">
                    {{ item.name }}{{ item.isDefault ? ' · 默认' : '' }}
                  </option>
                </select>
              </span>
            </label>

            <p class="set-hint">字符集和排序规则来自当前 MySQL 服务端；留空使用服务器默认值。CREATE DATABASE 属于 DDL，会隐式提交当前事务</p>

            <p v-if="loading" class="set-hint">正在读取服务端字符集…</p>
            <div v-else-if="loadError" class="db-create-warning">
              <span>{{ loadError }}，已切换为常用字符集列表</span>
              <button class="tool-btn" type="button" @click="loadCharacterSets">重试</button>
            </div>

            <div class="db-create-preview-block">
              <span class="dlg-label">将执行</span>
              <pre class="db-create-preview">{{ preview }}</pre>
            </div>
          </div>

          <div class="dlg-divider" />

          <footer class="dlg-footer">
            <span class="dlg-footer-hint">创建后会自动刷新并展开新数据库</span>
            <div class="dlg-footer-actions">
              <button class="dlg-btn" type="button" @click="emit('close')">取消</button>
              <button class="dlg-btn is-primary" type="button" :disabled="loading" @click="submit">创建</button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
