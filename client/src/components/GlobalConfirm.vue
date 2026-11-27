<script setup lang="ts">
import { computed } from 'vue'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import { resolveConfirm, useConfirmState } from '@/composables/useConfirm'

const state = useConfirmState()
const open = computed({
  get: () => state.value.open,
  set: value => { state.value.open = value },
})
</script>

<template>
  <ConfirmDialog
    v-model:open="open"
    :title="state.title"
    :description="state.description"
    :detail="state.detail"
    :confirm-label="state.confirmLabel"
    :cancel-label="state.cancelLabel"
    :tone="state.tone"
    @confirm="resolveConfirm(true)"
    @cancel="resolveConfirm(false)"
  />
</template>