import { createApp, onMounted, h, shallowRef } from 'vue';
import { Alert, Spinner } from '@remakelive/ui';
import '@remakelive/ui/styles.css';
import '@remakelive/ui/advanced.css';
import App from './App.vue';
import { connectManager } from './adapters.ts';
import { standaloneEditor } from './editor-adapter.ts';
import type { ManagerAdapter } from '../contract/v1.ts';
import './manager.css';

const root = document.documentElement;
root.classList.add('rm-theme');
const theme = window.matchMedia('(prefers-color-scheme: dark)');
function updateTheme() {
  root.dataset.theme = theme.matches ? 'dark' : 'light';
}
theme.addEventListener('change', updateTheme);
updateTheme();

createApp({
  setup() {
    const adapter = shallowRef<ManagerAdapter>();
    const failed = shallowRef(false);
    onMounted(async () => {
      try {
        adapter.value = await connectManager();
      } catch {
        failed.value = true;
      }
    });
    return () => adapter.value
      ? h(App, { adapter: adapter.value, editor: window.parent === window ? standaloneEditor : undefined })
      : h('main', { class: 'manager manager-start' }, [
        h('h1', 'Manager'),
        failed.value
          ? h(Alert, { title: 'The Manager could not connect.' }, () => 'Reopen the Manager from its host.')
          : h(Spinner, { label: 'Connecting…' }),
      ]);
  },
}).mount('#app');
