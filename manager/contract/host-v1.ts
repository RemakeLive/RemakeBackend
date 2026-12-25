import { safeParse } from 'valibot';
import { DismissSchema, exactOrigin, RequestSchema, respond, type ManagerAdapter } from './v1.ts';

/** Register before setting the frame's src, and dispose when closing the modal. */
export function attachManagerHost(options: {
  frame: HTMLIFrameElement;
  managerOrigin: string;
  adapter: ManagerAdapter;
  onDismiss?: () => void;
}): () => void {
  const { frame, adapter } = options;
  const origin = exactOrigin(options.managerOrigin);
  if (origin === window.location.origin) throw new Error('Use an isolated Manager origin.');
  const limit = 4;
  const pending = new Set<string>();
  let attached = true;

  async function receive(event: MessageEvent<unknown>) {
    const source = frame.contentWindow;
    if (!source || event.origin !== origin || event.source !== source) return;
    if (safeParse(DismissSchema, event.data).success) {
      options.onDismiss?.();
      return;
    }
    const parsed = safeParse(RequestSchema, event.data);
    if (!parsed.success || pending.size >= limit || pending.has(parsed.output.requestId)) return;
    const request = parsed.output;
    pending.add(request.requestId);
    try {
      const response = await respond(adapter, request);
      if (attached && frame.contentWindow === source) source.postMessage(response, origin);
    } finally {
      pending.delete(request.requestId);
    }
  }

  window.addEventListener('message', receive);
  return () => {
    attached = false;
    window.removeEventListener('message', receive);
  };
}
