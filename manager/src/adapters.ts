import * as v from 'valibot';
import {
  ManagerError, NATIVE_MANAGER_ORIGINS, PROTOCOL, ResponseSchema, WebResponseSchema, validateManagerOrigins,
  type ManagerAdapter, type ManagerDismiss, type ManagerRequest, type ManagerResponse,
} from '../contract/v1.ts';

import { newRequestId } from './request-id.ts';

const timeout = 7000;
const responseSchema = v.strictObject({ parentOrigin: v.string() });
type Send = (request: ManagerRequest) => Promise<unknown>;

function connect(send: Send, schema = ResponseSchema): ManagerAdapter {
  async function exchange(request: ManagerRequest): Promise<Extract<ManagerResponse, { status: 'ok' }>> {
    const parsed = v.safeParse(schema, await send(request));
    if (!parsed.success || parsed.output.requestId !== request.requestId) throw new ManagerError('failed');
    const response = parsed.output;
    if (response.status === 'error') throw new ManagerError(response.code);
    if (response.operation !== request.operation ||
        (response.operation === 'list' && request.operation === 'list' && response.data.domain !== request.domain)) {
      throw new ManagerError('failed');
    }
    return response;
  }

  const envelope = () => ({ protocol: PROTOCOL, type: 'request', requestId: newRequestId() } as const);
  return {
    async capabilities() {
      const response = await exchange({ ...envelope(), operation: 'capabilities' });
      if (response.operation !== 'capabilities') throw new ManagerError('failed');
      return response.data;
    },
    async list(domain) {
      const response = await exchange({ ...envelope(), operation: 'list', domain });
      if (response.operation !== 'list') throw new ManagerError('failed');
      return response.data;
    },
  };
}

export async function postManagerRequest(path: string, request: unknown) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Remake-Manager': '1' },
    signal: AbortSignal.timeout(timeout),
    body: JSON.stringify(request),
  });
  if (!response.ok) throw new ManagerError('failed');
  return response.json();
}

function embeddedRequest(origin: string, request: ManagerRequest): Promise<unknown> {
  const parent = window.parent;
  return new Promise((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
    }

    function receive(event: MessageEvent<unknown>) {
      if (event.origin !== origin || event.source !== parent) return;
      const parsed = v.safeParse(ResponseSchema, event.data);
      if (!parsed.success || parsed.output.requestId !== request.requestId) return;
      cleanup();
      resolve(parsed.output);
    }

    const timer = setTimeout(() => {
      cleanup();
      reject(new ManagerError('unavailable'));
    }, timeout);
    window.addEventListener('message', receive);
    try {
      parent.postMessage(request, origin);
    } catch {
      cleanup();
      reject(new ManagerError('unavailable'));
    }
  });
}

function enableFrameDismiss(origin: string) {
  const dismiss: ManagerDismiss = { protocol: PROTOCOL, type: 'dismiss' };
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !event.isTrusted || event.defaultPrevented || event.isComposing || event.repeat) return;
    // Native dialogs consume Escape via a cancel event after keydown.
    if (document.querySelector('dialog[open]')) return;
    event.preventDefault();
    window.parent.postMessage(dismiss, origin);
  });
}

async function readWebEmbedParent(): Promise<string> {
  // The child asset server pins the web parent. Query strings and referrers never configure trust.
  const response = await fetch('./manager-embed.json', {
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new ManagerError('unavailable');
  return v.parse(responseSchema, await response.json()).parentOrigin;
}

export async function connectManager(): Promise<ManagerAdapter> {
  if (window.parent === window) return connect(request => postManagerRequest('./manager-api/v1/request', request), WebResponseSchema);

  const parentOrigin = window.origin === NATIVE_MANAGER_ORIGINS.frame
    ? NATIVE_MANAGER_ORIGINS.parent
    : await readWebEmbedParent();
  validateManagerOrigins(parentOrigin, window.origin);
  enableFrameDismiss(parentOrigin);
  return connect(request => embeddedRequest(parentOrigin, request));
}
