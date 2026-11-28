<script setup lang="ts">
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui';
import { X } from '@lucide/vue';

const open = defineModel<boolean>({ required: true });
defineProps<{ title: string; description: string; wide?: boolean; busy?: boolean }>();
</script>

<template>
  <DialogRoot :open="open" @update:open="value => { if (!busy) open = value }">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-40 bg-black/25" />
      <DialogContent
        class="fixed top-1/2 left-1/2 z-50 grid max-h-[90dvh] w-[calc(100%-2rem)] -translate-1/2 gap-5 overflow-y-auto rounded-xl border border-border bg-background p-6 shadow-xl"
        :class="wide ? 'max-w-2xl' : 'max-w-lg'"
        @interact-outside.prevent
      >
        <header class="pr-8">
          <DialogTitle class="text-lg font-semibold tracking-tight">{{ title }}</DialogTitle>
          <DialogDescription class="mt-1 text-sm text-muted-foreground">{{ description }}</DialogDescription>
        </header>
        <DialogClose class="absolute top-4 right-4 rounded-md p-2 text-muted-foreground hover:bg-muted focus-visible:outline-2 disabled:opacity-50" aria-label="关闭" :disabled="busy">
          <X :size="16" aria-hidden="true" />
        </DialogClose>
        <slot />
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
