<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue';
import {
  Alert, Badge, Button, CatalogRow, DataFilterBar, EmptyState, SearchInput, Spinner,
} from '@remakelive/ui';
import { Tabs } from '@remakelive/ui/advanced';
import { IconFilter, IconFlow, IconLayers, IconPuzzle, IconRefresh } from '@remakelive/ui/icons';
import type { EditorAdapter } from '../contract/editor-v1.ts';
import RecommendationDetail from './RecommendationDetail.vue';
import {
  domains, ManagerError, MAX_ENTRIES, type Capabilities, type Domain, type List, type ManagerAdapter,
} from '../contract/v1.ts';

const DocumentEditor = defineAsyncComponent(() => import('./DocumentEditor.vue'));
const { adapter, editor } = defineProps<{ adapter: ManagerAdapter; editor?: EditorAdapter }>();
const sections = {
  actions: { label: 'Actions', title: 'Action templates', icon: IconFlow },
  conditions: { label: 'Conditions', title: 'Condition templates', icon: IconFilter },
  profiles: { label: 'Profiles', title: 'Profile templates', icon: IconLayers },
  plugins: { label: 'Plugins', title: 'Plugin recommendations', icon: IconPuzzle },
};
const selected = ref<Domain>('actions');
const recommendation = ref<Summary>();
const detailsOpen = ref(false);

function openDetails(row: Summary) {
  recommendation.value = row;
  detailsOpen.value = true;
}
const capabilities = ref<Capabilities>();
const current = ref<List>();
const search = ref('');
const visibleLimit = ref(MAX_ENTRIES);
const loading = ref(true);
const problem = ref('');
let generation = 0;
let listing = false;

const tabs = computed(() => domains.map(value => ({
  value, label: sections[value].label, icon: sections[value].icon,
  disabled: capabilities.value?.[value] === false,
})));
const visible = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  return (current.value?.entries ?? []).filter(row =>
    [row.title, row.summary, row.id].some(text => text.toLocaleLowerCase().includes(query)));
});

type Summary = List['entries'][number];
function detail(row: Summary): string {
  if ('templateVersion' in row) return row.trigger;
  if ('triggers' in row) return row.triggers.join(', ');
  if ('profileVersion' in row) return `${row.templateCount} ${row.templateCount === 1 ? 'template' : 'templates'}`;
  return [row.publisher, row.version].filter(Boolean).join(' · ');
}

function message(error: unknown): string {
  if (error instanceof ManagerError && error.code === 'unauthorized') {
    return 'The backend rejected the connection. Check the Manager gateway’s session.';
  }
  if (error instanceof ManagerError && error.code === 'unavailable') {
    return 'This catalog is temporarily unavailable.';
  }
  return 'The Manager could not load this catalog.';
}

async function load(domain: Domain, ticket: number) {
  // Keep just the latest selection and one bridge request in flight.
  if (listing) return;
  listing = true;
  current.value = undefined;
  visibleLimit.value = MAX_ENTRIES;
  loading.value = true;
  problem.value = '';
  try {
    const result = await adapter.list(domain);
    if (ticket === generation) current.value = result;
  } catch (error) {
    if (ticket === generation) problem.value = message(error);
  } finally {
    listing = false;
    if (ticket === generation) loading.value = false;
    else void load(selected.value, generation);
  }
}

async function refresh() {
  const ticket = ++generation;
  current.value = undefined;
  visibleLimit.value = MAX_ENTRIES;
  loading.value = true;
  problem.value = '';
  try {
    const result = await adapter.capabilities();
    if (ticket !== generation) return;
    capabilities.value = result;
    const domain = result[selected.value] ? selected.value : domains.find(key => result[key]);
    if (domain === undefined) {
      loading.value = false;
      return;
    }
    selected.value = domain;
    await load(domain, ticket);
  } catch (error) {
    if (ticket !== generation) return;
    capabilities.value = undefined;
    problem.value = message(error);
    loading.value = false;
  }
}

function select(domain: Domain) {
  if (capabilities.value?.[domain] !== true) return;
  selected.value = domain;
  void load(domain, ++generation);
}

watch(selected, () => { search.value = ''; });
watch(search, () => { visibleLimit.value = MAX_ENTRIES; });
onMounted(refresh);
</script>

<template>
  <main class="manager">
    <header class="manager-header">
      <div>
        <h1>Manager</h1>
        <p>Browse templates and plugin recommendations.</p>
      </div>
      <div class="manager-header-actions">
        <DocumentEditor v-if="editor" :adapter="editor" />
        <Button :disabled="loading" size="sm" @click="refresh">
          <template #icon><IconRefresh aria-hidden="true" /></template>
          Refresh
        </Button>
      </div>
    </header>

    <section v-if="!capabilities" class="manager-state" aria-label="Connection">
      <Spinner v-if="loading" label="Connecting…" />
      <Alert v-else :title="problem" />
    </section>

    <section v-else-if="!domains.some(domain => capabilities?.[domain])" class="manager-state">
      <EmptyState title="No catalogs available" description="The connected host has not enabled a Manager catalog." />
    </section>

    <Tabs v-else :model-value="selected" :tabs="tabs" label="Manager sections" host-panel-motion @update:model-value="select">
      <div class="manager-panel" :aria-busy="loading">
        <div class="manager-panel-heading">
          <h2>{{ sections[selected].title }}</h2>
          <p v-if="domains.some(domain => capabilities?.[domain] === false)">
            Disabled sections are unavailable from this host.
          </p>
        </div>

        <Spinner v-if="loading" label="Loading catalog…" />
        <Alert v-else-if="problem" :title="problem" />
        <template v-else-if="current">
          <DataFilterBar v-if="current.entries.length" label="Filter catalog" :count="`${visible.length} of ${current.entries.length}`">
            <template #search>
              <SearchInput v-model="search" label="Search catalog" clear-label="Clear search" placeholder="Search catalog"
                :input-attrs="{ maxlength: '160' }" />
            </template>
          </DataFilterBar>
          <ul v-if="visible.length" class="manager-list" :aria-label="sections[selected].title">
            <CatalogRow v-for="row in visible.slice(0, visibleLimit)" :key="row.id" :title="row.title"
              :description="row.summary" openable @open="openDetails(row)">
              <template #leading><component :is="sections[selected].icon" aria-hidden="true" /></template>
              <template #metadata>
                <span class="manager-row-detail">{{ detail(row) }}</span>
                <Badge v-if="'source' in row" :tone="row.source === 'reviewed' ? 'ok' : 'info'">
                  {{ row.source === 'reviewed' ? 'Reviewed' : 'Published' }}
                </Badge>
              </template>
            </CatalogRow>
          </ul>
          <EmptyState v-else-if="current.entries.length" title="No results match your search." />
          <EmptyState v-else title="Nothing listed" :description="`This host has no ${sections[selected].title.toLowerCase()} to show.`" />
          <Button v-if="visible.length > visibleLimit" size="sm" class="manager-more"
            @click="visibleLimit += MAX_ENTRIES">Show more releases</Button>
        </template>
      </div>
    </Tabs>
    <RecommendationDetail v-if="recommendation" v-model:open="detailsOpen" :row="recommendation" />
  </main>
</template>
