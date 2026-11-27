<script setup lang="ts">
/* rows 是与父组件共享的响应式数组，增删行直接作用于这份数据是既有约定 */
/* eslint-disable vue/no-mutating-props */
import { X } from 'lucide-vue-next'
import { computed } from 'vue'
import ApiHeaderCombobox from './ApiHeaderCombobox.vue'
import { blankRow, type KeyValueRow } from './requests'

const props = withDefaults(defineProps<{
  rows: KeyValueRow[]
  keyPlaceholder?: string
  valuePlaceholder?: string
  descPlaceholder?: string
  showDesc?: boolean
  /** 提供后「键」列变成可搜索的常用名称下拉（请求头用） */
  nameOptions?: string[]
}>(), {
  keyPlaceholder: '键',
  valuePlaceholder: '值',
  descPlaceholder: '描述（可选）',
  showDesc: true,
})

/** 已启用的名称集合：用于下拉里标记「已添加」 */
const usedNames = computed(() =>
  props.rows.filter(row => row.enabled && row.key.trim()).map(row => row.key.trim()),
)

function addRowIfNeeded() {
  const last = props.rows[props.rows.length - 1]
  if (last && (last.key || last.value)) props.rows.push(blankRow())
}

function removeRow(id: number) {
  const index = props.rows.findIndex(row => row.id === id)
  if (index >= 0) props.rows.splice(index, 1)
  if (!props.rows.length) props.rows.push(blankRow())
}
</script>

<template>
  <table class="api-kv-table">
    <thead>
      <tr>
        <th class="is-check"><span class="api-sr-only">启用</span></th>
        <th>{{ keyPlaceholder }}</th>
        <th>{{ valuePlaceholder }}</th>
        <th v-if="showDesc" class="is-desc">描述</th>
        <th class="is-row-action"><span class="api-sr-only">操作</span></th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="row in rows" :key="row.id">
        <td class="is-check">
          <input v-model="row.enabled" class="api-check" type="checkbox" :aria-label="`启用 ${row.key || '该行'}`" />
        </td>
        <td>
          <ApiHeaderCombobox
            v-if="nameOptions"
            v-model="row.key"
            :options="nameOptions"
            :used="usedNames"
            :placeholder="keyPlaceholder"
            @input="addRowIfNeeded"
          />
          <input
            v-else
            v-model="row.key"
            class="api-cell-input"
            spellcheck="false"
            :placeholder="keyPlaceholder"
            @input="addRowIfNeeded"
          />
        </td>
        <td>
          <input
            v-model="row.value"
            class="api-cell-input"
            spellcheck="false"
            :placeholder="valuePlaceholder"
            @input="addRowIfNeeded"
          />
        </td>
        <td v-if="showDesc" class="is-desc">
          <input
            v-model="row.desc"
            class="api-cell-input is-desc"
            spellcheck="false"
            :placeholder="descPlaceholder"
          />
        </td>
        <td class="is-row-action">
          <button class="api-row-remove" type="button" title="删除该行" @click="removeRow(row.id)">
            <X :size="12" :stroke-width="1.8" />
          </button>
        </td>
      </tr>
    </tbody>
  </table>
</template>
