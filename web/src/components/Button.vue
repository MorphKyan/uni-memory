<script setup lang="ts">
import { cva } from 'class-variance-authority';
import { cn } from '../ui';

const props = withDefaults(defineProps<{
  variant?: 'primary' | 'outline' | 'ghost' | 'danger';
  type?: 'submit' | 'button';
  class?: string;
}>(), { variant: 'primary', type: 'button' });

const button = cva(
  'inline-flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-md px-3.5 py-2 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4',
  { variants: { variant: {
    primary: 'bg-primary text-primary-foreground hover:bg-primary/85',
    outline: 'border border-border bg-background text-foreground hover:bg-muted',
    ghost: 'text-foreground hover:bg-muted',
    danger: 'bg-destructive text-white hover:bg-destructive/85',
  } } },
);
</script>

<template>
  <button :type="props.type" :class="cn(button({ variant: props.variant }), props.class)"><slot /></button>
</template>
