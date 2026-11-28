<script setup lang="ts">
const props = withDefaults(defineProps<{
  variant?: 'primary' | 'outline' | 'ghost' | 'danger';
  type?: 'submit' | 'button';
}>(), { variant: 'primary', type: 'button' });
</script>

<template>
  <button :type="props.type" class="button" :class="'button-' + props.variant"><slot /></button>
</template>
