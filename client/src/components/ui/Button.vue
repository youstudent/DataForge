<script setup lang="ts">
import { cn } from '@/lib/utils'

const props = withDefaults(defineProps<{
  variant?: 'primary' | 'outline' | 'ghost'
  class?: string
  type?: 'button' | 'submit'
}>(), { variant: 'ghost', type: 'button' })
</script>

<template>
  <button :type="props.type" :class="cn('ui-button', 'button-' + props.variant, props.class)">
    <slot />
  </button>
</template>
