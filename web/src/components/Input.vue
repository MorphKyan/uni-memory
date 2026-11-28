<script setup lang="ts">
import { cn } from '../ui';

const model = defineModel<string>({ default: '' });
const props = defineProps<{ class?: string }>();
</script>

<template>
  <input v-model="model" :class="cn('field', props.class)">
</template>
