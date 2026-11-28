<script setup lang="ts">
const model = defineModel<string>({ default: '' });
</script>

<template>
  <input v-model="model" class="field">
</template>
