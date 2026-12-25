<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { safeParse } from 'valibot';
import { Alert, Button, CatalogRow, Spinner } from '@remakelive/ui';
import { Dialog, SchemaForm } from '@remakelive/ui/advanced';
import {
  EditorError, UpdateSchema, editorForms,
  type EditableDocument, type EditableRecord, type EditableTarget, type EditorAdapter,
} from '../contract/editor-v1.ts';

const { adapter } = defineProps<{ adapter: EditorAdapter }>();
type FormValues = NonNullable<InstanceType<typeof SchemaForm>['$props']['modelValue']>;
const targets = ref<EditableTarget[]>([]);
const targetLookupFailed = ref(false);
const discoveringTargets = ref(false);
const open = ref(false);
const current = ref<EditableRecord>();
const saved = ref<EditableRecord>();
const draft = ref<FormValues>({});
const busy = ref(false);
const review = ref(false);
const stale = ref(false);
const problem = ref('');
const notice = ref('');
const formKey = ref(0);

function fields(document: EditableDocument): FormValues {
  if (document.schema === 'preferences/v1') return { theme: document.theme, reduced_motion: document.reduced_motion };
  return { title: document.title, done: document.done };
}

const dirty = computed(() => current.value !== undefined && Object.entries(fields(current.value.document))
  .some(([key, value]) => draft.value[key] !== value));
const update = computed(() => current.value && safeParse(UpdateSchema, {
  id: current.value.id,
  expectedRevision: current.value.revision,
  document: { ...draft.value, schema: current.value.document.schema },
}));
const fieldErrors = computed((): Readonly<Record<string, string>> => {
  if (dirty.value && current.value?.document.schema === 'task/v1' && update.value?.success === false) {
    return { title: 'Use 1–512 characters and include text.' };
  }
  return {};
});
const editorTitle = computed(() => current.value ? editorForms[current.value.document.schema].title : 'Stored documents');

function fieldTitle(kind: EditableDocument['schema'], key: string): string {
  const properties: Record<string, { title: string }> = editorForms[kind].properties;
  return properties[key]?.title ?? key;
}

function display(value: unknown): string {
  return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
}

function stage(record: EditableRecord) {
  current.value = record;
  draft.value = fields(record.document);
  formKey.value++;
  review.value = false;
  stale.value = false;
  saved.value = undefined;
  problem.value = '';
}

function close() {
  open.value = false;
  current.value = undefined;
  saved.value = undefined;
  notice.value = '';
  problem.value = '';
  review.value = false;
}

function chooseDocument() {
  current.value = undefined;
  review.value = false;
  problem.value = '';
  notice.value = '';
}

function errorMessage(error: unknown) {
  if (error instanceof EditorError) {
    if (error.code === 'missing') return 'This record is missing or belongs to a different account.';
    if (error.code === 'unauthorized') return 'The backend rejected the gateway’s session.';
    if (error.code === 'invalid') return 'The backend rejected the document values.';
  }
  return 'The Manager could not read this document.';
}

async function load(target: EditableTarget) {
  busy.value = true;
  notice.value = '';
  problem.value = '';
  try {
    const record = await adapter.read(target.id);
    if (record.document.schema !== target.schema) throw new EditorError('failed');
    stage(record);
  } catch (error) {
    problem.value = errorMessage(error);
  } finally {
    busy.value = false;
  }
}

async function compareSaved() {
  if (!current.value) return;
  busy.value = true;
  try {
    saved.value = await adapter.read(current.value.id);
    problem.value = '';
  } catch (error) {
    problem.value = errorMessage(error);
  } finally {
    busy.value = false;
  }
}

async function save() {
  const change = update.value;
  if (!review.value || stale.value || busy.value || !dirty.value || !change?.success) return;
  busy.value = true;
  problem.value = '';
  try {
    const record = await adapter.update(change.output);
    stage(record);
    notice.value = `Saved revision ${record.revision}.`;
  } catch (error) {
    review.value = false;
    const conflict = error instanceof EditorError && error.code === 'conflict';
    const uncertain = !(error instanceof EditorError) || error.code === 'failed';
    stale.value = conflict || uncertain;
    problem.value = conflict
      ? 'This document changed after you opened it. Compare with the saved revision before editing again.'
      : uncertain ? 'The save could not be confirmed. Compare with the saved revision before editing again.'
      : errorMessage(error);
  } finally {
    busy.value = false;
  }
}

async function discoverTargets() {
  discoveringTargets.value = true;
  try {
    targets.value = await adapter.targets();
    targetLookupFailed.value = false;
  } catch {
    targetLookupFailed.value = true;
  } finally {
    discoveringTargets.value = false;
  }
}

onMounted(discoverTargets);
</script>

<template>
  <Alert v-if="targetLookupFailed" title="Could not load editable documents." compact>
    <Button size="sm" :disabled="discoveringTargets" @click="discoverTargets">Retry loading documents</Button>
  </Alert>
  <Button v-else-if="targets.length" size="sm" @click="open = true">Edit documents</Button>

  <Dialog v-model:open="open" :title="editorTitle" :width="600" :closable="!dirty && !busy"
    mobile-fullscreen @update:open="value => { if (!value) close() }">
    <Alert v-if="problem" :title="problem" />
    <p v-if="notice" role="status">{{ notice }}</p>

    <template v-if="!current">
      <Spinner v-if="busy" label="Loading document…" />
      <ul v-else class="manager-list" aria-label="Editable records">
        <CatalogRow v-for="target in targets" :key="target.id"
          :title="target.id" :description="editorForms[target.schema].title"
          openable @open="load(target)" />
      </ul>
    </template>

    <template v-else>
      <p class="manager-edit-revision">{{ current.id }} · revision {{ current.revision }}</p>

      <dl v-if="review" class="manager-details">
        <template v-for="(value, key) in fields(current.document)" :key="key">
          <template v-if="value !== draft[key]">
            <dt>{{ fieldTitle(current.document.schema, key) }}</dt>
            <dd>{{ display(value) }} → {{ display(draft[key]) }}</dd>
          </template>
        </template>
      </dl>
      <SchemaForm v-else :key="formKey" v-model="draft" :schema="editorForms[current.document.schema]"
        :disabled="busy || stale" :field-errors="fieldErrors" />

      <section v-if="saved" class="manager-compare" aria-label="Saved version">
        <h3>Saved revision {{ saved.revision }}</h3>
        <dl class="manager-details">
          <template v-for="(value, key) in fields(saved.document)" :key="key">
            <dt>{{ fieldTitle(saved.document.schema, key) }}</dt><dd>{{ display(value) }}</dd>
          </template>
        </dl>
        <Button @click="stage(saved)">Discard draft and load saved revision</Button>
      </section>
    </template>

    <template #footer>
      <Button v-if="current && !dirty && !busy" variant="ghost" @click="chooseDocument">All documents</Button>
      <Button v-if="dirty && !review" :disabled="busy" @click="close">Discard draft</Button>
      <Button v-if="review" :disabled="busy" @click="review = false">Back to draft</Button>
      <Button v-if="stale && !saved" :disabled="busy" @click="compareSaved">Compare with saved</Button>
      <Button v-if="review" variant="primary" :disabled="busy" @click="save">Save changes</Button>
      <Button v-else-if="current && !stale" variant="primary" :disabled="busy || !dirty || !update?.success"
        @click="review = true">Review changes</Button>
      <Button v-if="!dirty && !busy" @click="close">Close editor</Button>
    </template>
  </Dialog>
</template>
