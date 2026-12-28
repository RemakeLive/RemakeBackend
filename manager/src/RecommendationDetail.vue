<script setup lang="ts">
import { computed } from 'vue';
import { Button } from '@remakelive/ui';
import { Dialog } from '@remakelive/ui/advanced';
import type { List } from '../contract/v1.ts';

const { row } = defineProps<{ row: List['entries'][number] }>();
const open = defineModel<boolean>('open', { required: true });
const details = computed(() => {
  if ('templateVersion' in row) return [
    { label: 'Event trigger', value: row.trigger },
    { label: 'Action types', value: row.actionTypes.join(', ') },
  ];
  if ('triggers' in row) return [{ label: 'Event triggers', value: row.triggers.join(', ') }];
  if ('profileVersion' in row) return [{ label: 'Templates', value: String(row.templateCount) }];
  return [
    { label: 'Publisher', value: row.publisher ?? 'Unspecified' },
    { label: 'Version', value: row.version },
    { label: 'Catalog status', value: row.source === 'reviewed' ? 'Reviewed' : 'Published' },
  ];
});
</script>

<template>
  <Dialog v-model:open="open" :title="row.title">
    <p v-if="row.summary">{{ row.summary }}</p>
    <dl class="manager-details">
      <template v-for="{ label, value } in details" :key="label">
        <dt>{{ label }}</dt><dd>{{ value }}</dd>
      </template>
    </dl>
    <p v-if="'triggers' in row">Apply this preset in the RemakeLive Studio event editor.</p>
    <p v-else-if="!('source' in row)">Use the RemakeLive Studio template or profile import flow to review and apply it.</p>
    <template #footer>
      <Button @click="open = false">Close details</Button>
    </template>
  </Dialog>
</template>
