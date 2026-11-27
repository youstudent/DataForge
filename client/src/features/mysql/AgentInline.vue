<script setup lang="ts">
import type { InlineSegment } from './markdown'

defineProps<{ segments: InlineSegment[] }>()
</script>

<template>
  <template v-for="(segment, index) in segments" :key="index">
    <a
      v-if="segment.link"
      class="agent-md-link"
      :class="{ 'is-bold': segment.bold, 'is-italic': segment.italic }"
      :href="segment.link"
      target="_blank"
      rel="noreferrer noopener"
    >{{ segment.text }}</a>
    <code
      v-else-if="segment.code"
      class="agent-inline-code"
      :class="{ 'is-bold': segment.bold, 'is-italic': segment.italic }"
    >{{ segment.text }}</code>
    <strong v-else-if="segment.bold">{{ segment.text }}</strong>
    <em v-else-if="segment.italic">{{ segment.text }}</em>
    <template v-else>{{ segment.text }}</template>
  </template>
</template>