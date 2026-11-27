<script setup lang="ts">
import { useToast } from '@/composables/useToast'

withDefaults(defineProps<{ placement?: 'top' | 'bottom' }>(), { placement: 'bottom' })

const { items } = useToast()
</script>

<template>
  <div class="toast-stack" :class="'is-' + placement" aria-live="polite">
    <TransitionGroup name="toast">
      <div v-for="item in items" :key="item.id" class="toast" :class="'is-' + item.tone">
        <span class="toast-dot" />
        <span>{{ item.text }}</span>
      </div>
    </TransitionGroup>
  </div>
</template>
