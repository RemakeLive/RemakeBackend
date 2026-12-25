import { attachManagerHost } from '../contract/host-v1.ts';
import { fixtureAdapter } from '../server/fixtures.ts';

const frame = document.querySelector<HTMLIFrameElement>('iframe');
const source = frame?.dataset.source;
if (!frame || !source) throw new Error('Missing browser test frame.');

attachManagerHost({
  frame,
  managerOrigin: new URL(source).origin,
  adapter: fixtureAdapter,
  onDismiss: () => frame.remove(),
});
frame.src = source;
