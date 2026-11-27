<script setup lang="ts">
import { Check, CircleDot, Database, Eye, EyeOff, File, FilePlus2, FolderOpen, Layers, X } from 'lucide-vue-next'
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useToast } from '@/composables/useToast'
import { dataSources, sourceMeta, supportedSources, type DataSourceId } from './sources'
import { hasCredential } from './credentials'
import { createSqliteFile, dbTest, pickSshKey, pickSqliteFile } from './db'
import type { ConnectionProfile } from './workspace'

type SavePayload = Omit<ConnectionProfile, 'id'> & { id?: string }
type SaveResult = { ok: boolean; error?: string; detail?: string; code?: string }

const props = withDefaults(defineProps<{
  connection?: ConnectionProfile | null
  submit?: (profile: SavePayload) => Promise<SaveResult>
}>(), { connection: null, submit: undefined })

const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ save: [profile: SavePayload] }>()

const { push } = useToast()

const sourceIcons = { mysql: Database, postgresql: CircleDot, sqlite: File, redis: Layers }
const isEditing = computed(() => Boolean(props.connection))
const isRedis = computed(() => form.source === 'redis')
const isSqlite = computed(() => form.source === 'sqlite')

function createForm() {
  const base = {
    source: 'mysql' as DataSourceId,
    name: '本地开发',
    host: '127.0.0.1',
    port: '3306',
    file: '',
    database: '',
    username: 'root',
    password: '',
    ssl: false,
    sslVerify: true,
    ssh: false,
    sshHost: '',
    sshPort: '22',
    sshUser: '',
    sshPassword: '',
    sshAuth: 'password' as 'password' | 'key',
    sshKeyPath: '',
    sshVerifyHost: true,
  }
  const connection = props.connection
  if (!connection) return base
  return {
    source: connection.source,
    name: connection.name,
    host: connection.host,
    port: connection.port ? String(connection.port) : '',
    file: connection.file ?? '',
    database: connection.database,
    username: connection.username,
    password: '',
    ssl: connection.ssl,
    sslVerify: connection.sslVerify !== false,
    ssh: connection.ssh,
    sshHost: connection.sshHost ?? '',
    sshPort: connection.sshPort ? String(connection.sshPort) : '22',
    sshUser: connection.sshUser ?? '',
    sshPassword: '',
    sshAuth: connection.sshAuth ?? ('password' as 'password' | 'key'),
    sshKeyPath: connection.sshKeyPath ?? '',
    sshVerifyHost: connection.sshVerifyHost !== false,
  }
}

const form = reactive(createForm())
const saved = reactive({ password: false, sshPassword: false })
const errors = reactive<{
  name?: boolean
  host?: boolean
  port?: boolean
  file?: boolean
  database?: boolean
  username?: boolean
  sshHost?: boolean
  sshUser?: boolean
  sshKey?: boolean
}>({})
const reveal = ref(false)
const testing = ref(false)
const saving = ref(false)
const failure = ref<{ message: string; detail?: string; code?: string } | null>(null)
const nameInput = ref<HTMLInputElement>()

watch(open, async value => {
  if (!value) return
  Object.assign(form, createForm())
  saved.password = false
  saved.sshPassword = false
  const target = props.connection
  if (target) {
    const id = target.id
    // 带上目标：密码只在保存时的同一 host/port/user 上才算「已保存」
    void hasCredential(id, {
      db: target.source === 'sqlite'
        ? undefined
        : { host: target.host, port: Number(target.port) || 0, user: target.username ?? '' },
      ssh: target.ssh && target.sshHost
        ? { host: target.sshHost, port: Number(target.sshPort) || 22, user: target.sshUser ?? '' }
        : undefined,
    }).then(result => {
      if (props.connection?.id !== id) return
      saved.password = result.password
      saved.sshPassword = result.sshPassword
    })
  }
  Object.keys(errors).forEach(key => { delete (errors as Record<string, boolean | undefined>)[key] })
  reveal.value = false
  testing.value = false
  saving.value = false
  failure.value = null
  await nextTick()
  window.setTimeout(() => {
    nameInput.value?.focus()
    nameInput.value?.select()
  }, 80)
})

function pickSource(id: DataSourceId) {
  const previous = dataSources.find(item => item.id === form.source)
  const next = dataSources.find(item => item.id === id)
  form.source = id
  if (next && (!form.port || String(previous?.port) === form.port)) {
    form.port = next.port ? String(next.port) : ''
  }
  if (id === 'sqlite') {
    form.host = ''
    form.port = ''
    form.username = ''
    form.password = ''
    form.database = ''
    // 本地文件不存在网络链路，SSL / SSH 都没有意义
    form.ssl = false
    form.ssh = false
  } else if (id === 'redis') {
    // Redis 默认无用户名，避免把 MySQL 的 root 带过去触发 AUTH
    if (form.username === 'root') form.username = ''
    // MySQL 库名对 Redis 无意义，清掉避免被当成非法 DB 索引
    if (form.database.trim() && !/^(?:db)?\d{1,3}$/i.test(form.database.trim())) form.database = ''
  } else if ((previous?.id === 'redis' || previous?.id === 'sqlite') && !form.username) {
    form.username = 'root'
  }

  // 从 SQLite 切回网络数据源时补回默认主机，避免保存出空地址
  if (previous?.id === 'sqlite' && id !== 'sqlite' && !form.host.trim()) {
    form.host = '127.0.0.1'
  }
}

function validate() {
  Object.keys(errors).forEach(key => { delete (errors as Record<string, boolean | undefined>)[key] })
  const needHost = form.source !== 'sqlite'
  // Redis 6 以下默认用户无密码，用户名同样可以留空
  const needAuth = form.source !== 'sqlite' && form.source !== 'redis'
  if (!form.name.trim()) errors.name = true
  if (form.source === 'sqlite' && !form.file.trim()) errors.file = true
  if (needHost && !form.host.trim()) errors.host = true
  if (needHost) {
    const port = Number(form.port)
    if (!form.port.trim() || !Number.isInteger(port) || port < 1 || port > 65535) errors.port = true
  }
  if (form.source === 'redis' && form.database.trim() && !/^(?:db)?\d{1,3}$/i.test(form.database.trim())) {
    errors.database = true
  }
  if (needAuth && !form.username.trim()) errors.username = true
  if (!isSqlite.value && form.ssh) {
    if (!form.sshHost.trim()) errors.sshHost = true
    if (!form.sshUser.trim()) errors.sshUser = true
    if (form.sshAuth === 'key' && !form.sshKeyPath.trim()) errors.sshKey = true
  }
  return !Object.keys(errors).length
}

function buildProfile(): Omit<ConnectionProfile, 'id'> {
  const sqlite = form.source === 'sqlite'
  return {
    name: form.name.trim(),
    host: sqlite ? '' : form.host.trim(),
    port: sqlite ? 0 : Number(form.port) || 0,
    username: sqlite ? '' : form.username.trim(),
    // SQLite 只有一个主库，schema 固定为 main
    database: sqlite ? 'main' : form.database.trim(),
    file: sqlite ? form.file.trim() : '',
    source: form.source,
    ssl: form.ssl,
    sslVerify: form.sslVerify,
    ssh: form.ssh,
    sshHost: form.ssh ? form.sshHost.trim() : '',
    sshPort: form.ssh ? (Number(form.sshPort) || 22) : 0,
    sshUser: form.ssh ? form.sshUser.trim() : '',
    sshAuth: form.sshAuth,
    sshKeyPath: form.ssh ? form.sshKeyPath.trim() : '',
    sshVerifyHost: form.sshVerifyHost,
    sshPassword: form.ssh ? form.sshPassword : '',
    password: form.password,
  }
}

async function chooseKey() {
  const result = await pickSshKey()
  if (!result.ok || !result.path) return
  form.sshKeyPath = result.path
  errors.sshKey = false
}

async function chooseSqliteFile() {
  const result = await pickSqliteFile()
  if (result.canceled) return
  if (!result.ok || !result.path) {
    if (result.error) push(result.error, 'error')
    return
  }
  form.file = result.path
  errors.file = false
  if (!form.name.trim() || form.name === '本地开发') {
    form.name = sqliteFileName(result.path)
  }
}

async function createSqliteDatabase() {
  const result = await createSqliteFile()
  if (result.canceled) return
  if (!result.ok || !result.path) {
    if (result.error) push(result.error, 'error')
    return
  }
  form.file = result.path
  errors.file = false
  if (!form.name.trim() || form.name === '本地开发') {
    form.name = sqliteFileName(result.path)
  }
  push(`已创建 ${sqliteFileName(result.path)}，保存连接后即可建表`, 'success')
}

/** 从文件路径里取一个不带扩展名的默认连接名 */
function sqliteFileName(filePath: string) {
  const name = filePath.split(/[\\/]/).pop() ?? ''
  return name.replace(/\.(?:db|sqlite|sqlite3|db3)$/i, '') || name || 'SQLite'
}

async function test() {
  if (!validate()) {
    push('请先补全必填项', 'error')
    return
  }

  testing.value = true
  failure.value = null

  const supported = form.source === 'mysql' || form.source === 'redis' || form.source === 'sqlite'
  const outcome: { ok: boolean; version?: string; latency?: number; error?: string; detail?: string; code?: string } =
    supported
      ? (await dbTest({
        id: props.connection?.id ?? 'test',
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port) || (form.source === 'redis' ? 6379 : 3306),
        username: form.username.trim(),
        database: isSqlite.value ? 'main' : form.database.trim(),
        file: isSqlite.value ? form.file.trim() : '',
        source: form.source,
        ssl: form.ssl,
        sslVerify: form.sslVerify,
        ssh: form.ssh,
        sshHost: form.ssh ? form.sshHost.trim() : '',
        sshPort: form.ssh ? (Number(form.sshPort) || 22) : 0,
        sshUser: form.ssh ? form.sshUser.trim() : '',
        sshAuth: form.sshAuth,
        sshKeyPath: form.ssh ? form.sshKeyPath.trim() : '',
        sshVerifyHost: form.sshVerifyHost,
      }, form.password, form.ssh ? form.sshPassword : '') ?? { ok: false, error: '连接失败' })
      : { ok: false, error: `${sourceMeta[form.source].label} 驱动暂未接入` }

  testing.value = false

  if (outcome.ok) {
    push(`连接成功 · ${outcome.version} · ${outcome.latency} ms`, 'success')
    return
  }

  failure.value = { message: outcome.error ?? '连接失败', detail: outcome.detail, code: outcome.code }
  push(outcome.error ?? '连接失败', 'error')
  }

async function save() {
  if (!validate()) {
    push('请先补全必填项', 'error')
    return
  }

  const profile = buildProfile()
  const payload = props.connection ? { ...profile, id: props.connection.id } : profile

  if (!props.submit) {
    emit('save', payload)
    open.value = false
    return
  }

  saving.value = true
  failure.value = null
  const result = await props.submit(payload)
  saving.value = false

  if (result.ok) {
    open.value = false
    return
  }

  failure.value = { message: result.error ?? '连接失败', detail: result.detail, code: result.code }
  push(result.error ?? '连接失败', 'error')
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="dlg-scrim" />
      <DialogContent class="dlg" @open-auto-focus.prevent>
        <header class="dlg-header">
          <div class="dlg-heading">
            <DialogTitle class="dlg-title">{{ isEditing ? '编辑连接' : '新建连接' }}</DialogTitle>
            <DialogDescription class="dlg-subtitle">选择数据源并填写连接信息，凭据将加密保存在本地</DialogDescription>
          </div>
          <DialogClose as-child>
            <button class="dlg-close" type="button" title="关闭" aria-label="关闭"><X :size="11" :stroke-width="1.9" /></button>
          </DialogClose>
        </header>

        <div class="dlg-divider" />

        <div class="dlg-body">
          <section class="dlg-section">
            <div class="dlg-label-row">
              <span class="dlg-label">数据源</span>
              <span class="dlg-required">*</span>
            </div>
            <div class="source-grid">
              <button
                v-for="source in dataSources"
                :key="source.id"
                type="button"
                class="source-card"
                :class="{
                  'is-active': form.source === source.id,
                  'is-disabled': !supportedSources.includes(source.id),
                }"
                :aria-pressed="form.source === source.id"
                :aria-disabled="!supportedSources.includes(source.id)"
                :disabled="!supportedSources.includes(source.id)"
                :title="supportedSources.includes(source.id) ? source.label : source.label + ' 驱动尚未接入'"
                @click="pickSource(source.id)"
              >
                <component :is="sourceIcons[source.id]" :size="15" :stroke-width="1.6" />
                <span>{{ source.label }}</span>
                <span v-if="!supportedSources.includes(source.id)" class="source-badge">即将支持</span>
              </button>
            </div>
          </section>

          <label class="dlg-field">
            <span class="dlg-label">连接名称</span>
            <span class="dlg-input" :class="{ 'is-invalid': errors.name }">
              <input ref="nameInput" v-model="form.name" type="text" maxlength="60" placeholder="例如：生产环境 · 主库" aria-label="连接名称" />
              <Check v-if="form.name.trim() && !errors.name" :size="12" :stroke-width="2" class="dlg-check" />
            </span>
          </label>

          <label v-if="isSqlite" class="dlg-field">
            <span class="dlg-label-row">
              <span class="dlg-label">数据库文件</span>
              <span class="dlg-required">*</span>
            </span>
            <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.file }">
              <input
                v-model="form.file"
                type="text"
                maxlength="4096"
                readonly
                placeholder="点击右侧按钮选择 .db / .sqlite 文件"
                aria-label="数据库文件"
                title="路径需经文件选择器授权，不能手动输入"
              />
              <button class="dlg-pick" type="button" title="选择已有数据库文件" @click.prevent="chooseSqliteFile">
                <FolderOpen :size="12" :stroke-width="1.7" />
              </button>
              <button class="dlg-pick" type="button" title="新建数据库文件" @click.prevent="createSqliteDatabase">
                <FilePlus2 :size="12" :stroke-width="1.7" />
              </button>
            </span>
            <span class="dlg-hint">需通过右侧按钮选择，建表与查询都会写回该文件</span>
          </label>

          <div v-if="!isSqlite" class="dlg-row is-port">
            <label class="dlg-field">
              <span class="dlg-label">主机</span>
              <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.host }">
                <input v-model="form.host" type="text" maxlength="253" aria-label="主机" />
              </span>
            </label>
            <label class="dlg-field is-port">
              <span class="dlg-label">端口</span>
              <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.port }">
                <input v-model="form.port" inputmode="numeric" maxlength="5" aria-label="端口" />
              </span>
            </label>
          </div>

          <label v-if="!isSqlite" class="dlg-field">
            <span class="dlg-label">{{ isRedis ? 'DB 索引' : '数据库' }}</span>
            <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.database }">
              <input
                v-model="form.database"
                type="text"
                :maxlength="isRedis ? 8 : 64"
                :placeholder="isRedis ? '0' : ''"
                :aria-label="isRedis ? 'DB 索引' : '数据库'"
              />
              <span class="dlg-hint">{{ isRedis ? '可选，留空为 0' : '可选' }}</span>
            </span>
          </label>

          <div v-if="!isSqlite" class="dlg-row">
            <label class="dlg-field">
              <span class="dlg-label">{{ isRedis ? '用户名（ACL）' : '用户名' }}</span>
              <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.username }">
                <input
                  v-model="form.username"
                  type="text"
                  maxlength="64"
                  :placeholder="isRedis ? '默认用户可留空' : ''"
                  :aria-label="isRedis ? '用户名（ACL）' : '用户名'"
                />
              </span>
            </label>
            <label class="dlg-field">
              <span class="dlg-label">密码</span>
              <span class="dlg-input is-mono">
                <input v-model="form.password" :type="reveal ? 'text' : 'password'" maxlength="128" :placeholder="saved.password ? '已保存，留空沿用' : ''" aria-label="密码" />
                <button class="dlg-reveal" type="button" :title="reveal ? '隐藏密码' : '显示密码'" @click.prevent="reveal = !reveal">
                  <component :is="reveal ? EyeOff : Eye" :size="13" :stroke-width="1.6" />
                </button>
              </span>
            </label>
          </div>

          <div v-if="!isSqlite" class="dlg-options">
            <div class="dlg-option">
              <span class="dlg-option-label">
                使用 SSL 加密
                <em class="dlg-tag">推荐</em>
              </span>
              <button class="switch" :class="{ 'is-on': form.ssl }" type="button" role="switch" :aria-checked="form.ssl" aria-label="使用 SSL 加密" @click="form.ssl = !form.ssl">
                <span class="switch-knob" />
              </button>
            </div>
            <div v-if="form.ssl" class="dlg-option">
              <span class="dlg-option-label">校验证书与主机名</span>
              <button
                class="switch"
                :class="{ 'is-on': form.sslVerify }"
                type="button"
                role="switch"
                :aria-checked="form.sslVerify"
                aria-label="校验证书与主机名"
                @click="form.sslVerify = !form.sslVerify"
              >
                <span class="switch-knob" />
              </button>
            </div>
            <div class="dlg-option">
              <span class="dlg-option-label">通过 SSH 隧道连接</span>
              <button class="switch" :class="{ 'is-on': form.ssh }" type="button" role="switch" :aria-checked="form.ssh" aria-label="通过 SSH 隧道连接" @click="form.ssh = !form.ssh">
                <span class="switch-knob" />
              </button>
            </div>
          </div>

          <p v-if="form.ssl && !form.sslVerify" class="dlg-warning">
            已关闭证书校验，连接可能被中间人截获，仅建议在可信网络中使用。
          </p>

          <div v-if="form.ssh" class="ssh-fields">
            <div class="dlg-row is-port">
              <label class="dlg-field">
                <span class="dlg-label">SSH 主机</span>
                <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.sshHost }">
                  <input v-model="form.sshHost" type="text" maxlength="253" placeholder="bastion.internal" aria-label="SSH 主机" />
                </span>
              </label>
              <label class="dlg-field">
                <span class="dlg-label">端口</span>
                <span class="dlg-input is-mono">
                  <input v-model="form.sshPort" inputmode="numeric" maxlength="5" aria-label="SSH 端口" />
                </span>
              </label>
            </div>
            <div class="dlg-row">
              <label class="dlg-field">
                <span class="dlg-label">SSH 用户名</span>
                <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.sshUser }">
                  <input v-model="form.sshUser" type="text" maxlength="64" aria-label="SSH 用户名" />
                </span>
              </label>
              <div class="dlg-field">
                <span class="dlg-label">认证方式</span>
                <div class="set-segmented is-compact">
                  <button
                    class="set-segment"
                    :class="{ 'is-active': form.sshAuth === 'password' }"
                    type="button"
                    @click="form.sshAuth = 'password'"
                  >密码</button>
                  <button
                    class="set-segment"
                    :class="{ 'is-active': form.sshAuth === 'key' }"
                    type="button"
                    @click="form.sshAuth = 'key'"
                  >私钥</button>
                </div>
              </div>
            </div>

            <label v-if="form.sshAuth === 'password'" class="dlg-field">
              <span class="dlg-label">SSH 密码</span>
              <span class="dlg-input is-mono">
                <input v-model="form.sshPassword" type="password" maxlength="128" :placeholder="saved.sshPassword ? '已保存，留空沿用' : ''" aria-label="SSH 密码" />
              </span>
            </label>

            <template v-else>
              <label class="dlg-field">
                <span class="dlg-label">私钥文件</span>
                <span class="dlg-input is-mono" :class="{ 'is-invalid': errors.sshKey }">
                  <input :value="form.sshKeyPath" readonly placeholder="~/.ssh/id_ed25519" aria-label="私钥文件" />
                  <button class="dlg-pick" type="button" @click.prevent="chooseKey">选择</button>
                </span>
              </label>
              <label class="dlg-field">
                <span class="dlg-label">私钥口令</span>
                <span class="dlg-input is-mono">
                  <input v-model="form.sshPassword" type="password" maxlength="128" :placeholder="saved.sshPassword ? '已保存，留空沿用' : '无口令可留空'" aria-label="私钥口令" />
                </span>
              </label>
            </template>

            <div class="dlg-option">
              <span class="dlg-option-label">校验 known_hosts 主机指纹</span>
              <button
                class="switch"
                :class="{ 'is-on': form.sshVerifyHost }"
                type="button"
                role="switch"
                :aria-checked="form.sshVerifyHost"
                aria-label="校验 known_hosts 主机指纹"
                @click="form.sshVerifyHost = !form.sshVerifyHost"
              >
                <span class="switch-knob" />
              </button>
            </div>
          </div>

          <div v-if="failure" class="dlg-error" role="alert">
            <span class="dlg-error-title">{{ failure.message }}</span>
            <span v-if="failure.detail" class="dlg-error-detail">{{ failure.detail }}</span>
            <span v-if="failure.code" class="dlg-error-code">{{ failure.code }}</span>
          </div>
        </div>

        <div class="dlg-divider" />

        <footer class="dlg-footer">
          <span class="dlg-footer-hint">保存后自动加入对象树</span>
          <div class="dlg-footer-actions">
            <button
              class="dlg-btn"
              type="button"
              :disabled="testing || saving"
              title="向数据库发起真实连接测试"
              @click="test"
            >
              {{ testing ? '测试中…' : '测试连接' }}
            </button>
            <button class="dlg-btn is-primary" type="button" :disabled="saving || testing" @click="save">
              {{ saving ? '连接中…' : (isEditing ? '保存修改' : '保存并连接') }}
            </button>
          </div>
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
