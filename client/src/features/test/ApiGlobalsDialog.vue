<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { confirmDialog } from '@/composables/useConfirm'
import type { ApiEnvironment } from './globals'
import ApiKvTable from './ApiKvTable.vue'
import {
  MAX_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, defaultVariableCount, globalHeaderCount, useApiGlobals,
  type GlobalsTab,
} from './globals'
import { COMMON_HEADER_NAMES } from './requests'

const open = defineModel<boolean>('open', { required: true })
const props = withDefaults(defineProps<{ tab?: GlobalsTab }>(), { tab: 'headers' })

const {
  globalHeaders, variables, timeoutSeconds,
  environments, activeEnvironmentId, activeEnvironment,
  addEnvironment, duplicateEnvironment, removeEnvironment, renameEnvironment, setActiveEnvironment,
} = useApiGlobals()
const activeTab = ref<GlobalsTab>(props.tab)

function clampTimeout() {
  const value = Number(timeoutSeconds.value)
  timeoutSeconds.value = Number.isFinite(value)
    ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(value)))
    : 30
}

watch(open, value => {
  if (value) activeTab.value = props.tab
})
watch(() => props.tab, value => {
  if (open.value) activeTab.value = value
})

const tabs = computed<{ id: GlobalsTab; label: string; count: number }[]>(() => [
  { id: 'headers', label: '公共请求头', count: globalHeaderCount.value },
  { id: 'variables', label: '环境变量', count: defaultVariableCount.value },
  { id: 'environments', label: '环境', count: environments.value.length },
  { id: 'request', label: '请求设置', count: 0 },
])

/* ── 环境管理 ──────────────────────────────────────────────────── */

function envVariableCount(env: ApiEnvironment) {
  return env.variables.filter(row => row.enabled && row.key.trim()).length
}

/** 环境名直接在输入框里改；失焦/回车时归一化（留空保留原名） */
const envNameDraft = ref('')
watch(activeEnvironment, env => {
  envNameDraft.value = env?.name ?? ''
}, { immediate: true })

function commitEnvName() {
  if (!activeEnvironment.value) return
  renameEnvironment(activeEnvironment.value.id, envNameDraft.value)
  envNameDraft.value = activeEnvironment.value.name
}

async function removeActiveEnvironment() {
  const env = activeEnvironment.value
  if (!env) return
  const ok = await confirmDialog({
    title: '删除环境',
    description: `确定删除环境「${env.name}」吗？`,
    detail: '该环境里的变量会一并删除，删除后不可恢复。',
    confirmLabel: '删除环境',
    tone: 'danger',
  })
  if (!ok) return
  removeEnvironment(env.id)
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
        <div class="api-globals" role="dialog" aria-modal="true" aria-label="公共配置">
          <div class="api-globals-head">
            <h2>公共请求头、环境变量与请求设置</h2>
            <p>
              公共请求头会附加到每个请求；环境变量用
              <code v-pre>{{name}}</code>
              的形式在 URL、参数、请求头与请求体里引用，发送前替换；
              「环境」可以把 dev / test / prod 的变量各存一套，随时切换。
            </p>
            <button class="api-globals-close" type="button" title="关闭" aria-label="关闭" @click="close">
              <X :size="12" :stroke-width="1.9" />
            </button>
          </div>

          <div class="api-globals-tabs" role="tablist">
            <button
              v-for="item in tabs"
              :key="item.id"
              type="button"
              role="tab"
              class="api-detail-tab"
              :class="{ 'is-active': activeTab === item.id }"
              :aria-selected="activeTab === item.id"
              @click="activeTab = item.id"
            >
              {{ item.label }}
              <span v-if="item.count" class="api-tab-count">{{ item.count }}</span>
            </button>
          </div>

          <div class="api-globals-body">
            <template v-if="activeTab === 'headers'">
              <ApiKvTable
                :rows="globalHeaders"
                :name-options="COMMON_HEADER_NAMES"
                key-placeholder="头名称"
                value-placeholder="头值"
                desc-placeholder="备注（可选）"
              />
              <p class="api-globals-hint">
                与单条请求里的同名请求头冲突时，以请求内的设置为准；取消勾选可临时停用某一行。
              </p>
            </template>
            <template v-else-if="activeTab === 'variables'">
              <ApiKvTable
                :rows="variables"
                key-placeholder="变量名"
                value-placeholder="变量值"
                desc-placeholder="说明（可选）"
              />
              <p class="api-globals-hint">
                这是所有环境共享的默认变量；同名变量在具体环境里可被覆盖。
                示例：变量 <code>baseUrl</code> 填 <code>https://api.example.com</code>，
                请求 URL 写 <code v-pre>{{baseUrl}}/users</code>，发送时会替换成真实地址。
              </p>
            </template>
            <template v-else-if="activeTab === 'environments'">
              <div class="api-env-bar">
                <button
                  class="api-env-chip"
                  :class="{ 'is-active': !activeEnvironmentId }"
                  type="button"
                  title="不使用环境，只使用默认变量"
                  @click="setActiveEnvironment('')"
                >不使用环境</button>
                <button
                  v-for="env in environments"
                  :key="env.id"
                  class="api-env-chip"
                  :class="{ 'is-active': env.id === activeEnvironmentId }"
                  type="button"
                  :title="`启用环境 ${env.name}`"
                  @click="setActiveEnvironment(env.id)"
                >
                  {{ env.name }}
                  <span class="api-tab-count">{{ envVariableCount(env) }}</span>
                </button>
                <button
                  class="api-env-chip is-add"
                  type="button"
                  title="新建环境"
                  :disabled="environments.length >= 20"
                  @click="addEnvironment()"
                >+ 新建</button>
              </div>

              <template v-if="activeEnvironment">
                <div class="api-env-toolbar">
                  <input
                    v-model="envNameDraft"
                    class="api-field-input"
                    spellcheck="false"
                    placeholder="环境名称，如 dev / test / prod"
                    aria-label="环境名称"
                    @change="commitEnvName"
                  />
                  <button class="dlg-btn" type="button" title="复制当前环境（变量一并复制）" @click="duplicateEnvironment()">
                    复制
                  </button>
                  <button class="dlg-btn" type="button" @click="removeActiveEnvironment">删除</button>
                </div>
                <ApiKvTable
                  :rows="activeEnvironment.variables"
                  key-placeholder="变量名"
                  value-placeholder="变量值"
                  desc-placeholder="说明（可选）"
                />
                <p class="api-globals-hint">
                  同名变量以当前环境里的值为准；环境里没定义的仍取「环境变量」标签里的默认值。
                  把 <code>baseUrl</code>、<code>token</code> 按环境各存一份，切换环境即可整站切换。
                </p>
              </template>
              <p v-else class="api-globals-hint">
                当前不使用环境，请求只使用「环境变量」标签里的默认变量。点「+ 新建」创建 dev / test / prod 环境。
              </p>
            </template>
            <template v-else>
              <div class="api-globals-field">
                <label for="api-globals-timeout">请求超时</label>
                <input
                  id="api-globals-timeout"
                  v-model.number="timeoutSeconds"
                  class="api-field-input is-narrow"
                  type="number"
                  :min="MIN_TIMEOUT_SECONDS"
                  :max="MAX_TIMEOUT_SECONDS"
                  step="1"
                  aria-label="请求超时秒数"
                  @change="clampTimeout"
                />
                <span class="api-globals-unit">秒</span>
                <span class="api-globals-range">
                  {{ MIN_TIMEOUT_SECONDS }} ~ {{ MAX_TIMEOUT_SECONDS }} 秒
                </span>
              </div>
              <p class="api-globals-hint">
                超时后请求会被中止，按 Ctrl+Enter 重新发送即可；发送过程中点「取消」可随时终止当前请求。
                重定向始终跟随，并在每一跳校验目标地址是否允许访问。
              </p>
            </template>
          </div>

          <div class="api-globals-foot">
            <span>修改会自动保存到本机，不随接口一起同步</span>
            <button class="dlg-btn is-primary" type="button" @click="close">完成</button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
