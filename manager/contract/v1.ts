import * as v from 'valibot';

export const PROTOCOL = 'remakelive.manager/v1';
export const domains = ['actions', 'conditions', 'profiles', 'plugins'] as const;
export const MAX_ENTRIES = 128;
// A backend review occupies more than 256 bytes even with the shortest names.
// Its 1 MiB publication input cannot contain this many reviews.
export const MAX_WEB_RELEASES = 4096;
export const DomainSchema = v.picklist(domains);
export type Domain = v.InferOutput<typeof DomainSchema>;

const label = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max), v.regex(/[^\s]/u), v.regex(/^[^\p{Cc}]*$/u));
const summary = v.pipe(v.string(), v.maxLength(1000), v.regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f]*$/u));
const id = label(256);
const row = { id, title: label(240), summary };
const sourceVersion = v.literal(1);

export const ActionSummarySchema = v.strictObject({
  ...row, templateVersion: sourceVersion,
  actionTypes: v.pipe(v.array(label(256)), v.minLength(1), v.maxLength(8)),
  trigger: label(256),
});
export const ConditionSummarySchema = v.strictObject({
  ...row, triggers: v.pipe(v.array(label(256)), v.minLength(1), v.maxLength(32)),
});
export const ProfileSummarySchema = v.strictObject({
  ...row, profileVersion: sourceVersion,
  templateCount: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32)),
});
export const PluginSummarySchema = v.strictObject({
  ...row,
  publisher: v.nullable(label(160)),
  version: v.pipe(label(128), v.regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/)),
  source: v.picklist(['reviewed', 'published']),
});
export type ActionSummary = v.InferOutput<typeof ActionSummarySchema>;
export type ConditionSummary = v.InferOutput<typeof ConditionSummarySchema>;
export type ProfileSummary = v.InferOutput<typeof ProfileSummarySchema>;
export type PluginSummary = v.InferOutput<typeof PluginSummarySchema>;

export const CapabilitiesSchema = v.strictObject({
  actions: v.boolean(), conditions: v.boolean(), profiles: v.boolean(), plugins: v.boolean(),
});
export type Capabilities = v.InferOutput<typeof CapabilitiesSchema>;

const unique = (entries: readonly { id: string }[]) => new Set(entries.map(row => row.id)).size === entries.length;
const listSchema = (plugins: number) => v.variant('domain', [
  v.strictObject({ domain: v.literal('actions'), entries: v.pipe(v.array(ActionSummarySchema), v.maxLength(MAX_ENTRIES), v.check(entries => unique(entries))) }),
  v.strictObject({ domain: v.literal('conditions'), entries: v.pipe(v.array(ConditionSummarySchema), v.maxLength(MAX_ENTRIES), v.check(entries => unique(entries))) }),
  v.strictObject({ domain: v.literal('profiles'), entries: v.pipe(v.array(ProfileSummarySchema), v.maxLength(MAX_ENTRIES), v.check(entries => unique(entries))) }),
  v.strictObject({ domain: v.literal('plugins'), entries: v.pipe(v.array(PluginSummarySchema), v.maxLength(plugins), v.check(entries => unique(entries))) }),
]);
export const ListSchema = listSchema(MAX_ENTRIES);
export const WebListSchema = listSchema(MAX_WEB_RELEASES);
export type List = v.InferOutput<typeof ListSchema>;

const envelope = {
  protocol: v.literal(PROTOCOL),
  requestId: v.pipe(v.string(), v.regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)),
};
export const RequestSchema = v.variant('operation', [
  v.strictObject({ ...envelope, type: v.literal('request'), operation: v.literal('capabilities') }),
  v.strictObject({ ...envelope, type: v.literal('request'), operation: v.literal('list'), domain: DomainSchema }),
]);
const responseSchema = (list: typeof ListSchema) => v.variant('status', [
  v.strictObject({ ...envelope, type: v.literal('response'), status: v.literal('ok'), operation: v.literal('capabilities'), data: CapabilitiesSchema }),
  v.strictObject({ ...envelope, type: v.literal('response'), status: v.literal('ok'), operation: v.literal('list'), data: list }),
  v.strictObject({
    ...envelope, type: v.literal('response'), status: v.literal('error'),
    code: v.picklist(['unavailable', 'unauthorized', 'failed']),
  }),
]);
export const ResponseSchema = responseSchema(ListSchema);
export const WebResponseSchema = responseSchema(WebListSchema);
export const DismissSchema = v.strictObject({ protocol: v.literal(PROTOCOL), type: v.literal('dismiss') });
export type ManagerDismiss = v.InferOutput<typeof DismissSchema>;
export type ManagerRequest = v.InferOutput<typeof RequestSchema>;
export type ManagerResponse = v.InferOutput<typeof ResponseSchema>;
export type ErrorCode = Extract<ManagerResponse, { status: 'error' }>['code'];

export interface ManagerAdapter {
  capabilities(): Promise<Capabilities>;
  list(domain: Domain): Promise<List>;
}

export class ManagerError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

export async function respond(adapter: ManagerAdapter, request: ManagerRequest, list = ListSchema): Promise<ManagerResponse> {
  const envelope = { protocol: PROTOCOL, type: 'response', requestId: request.requestId } as const;
  try {
    const capabilities = v.parse(CapabilitiesSchema, await adapter.capabilities());
    if (request.operation === 'capabilities') {
      return { ...envelope, status: 'ok', operation: 'capabilities', data: capabilities };
    }
    if (!capabilities[request.domain]) throw new ManagerError('unavailable');
    const data = v.parse(list, await adapter.list(request.domain));
    if (data.domain !== request.domain) throw new ManagerError('failed');
    return { ...envelope, status: 'ok', operation: 'list', data };
  } catch (error) {
    return { ...envelope, status: 'error', code: error instanceof ManagerError ? error.code : 'failed' };
  }
}

export function exactOrigin(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== value) {
    throw new Error('The Manager bridge requires an exact HTTP or HTTPS origin.');
  }
  return value;
}

export const NATIVE_MANAGER_ORIGINS = {
  parent: 'tiktools://app',
  frame: 'tiktools-manager://app',
} as const;

/** Accept the dedicated native pair or two distinct concrete web origins. */
export function validateManagerOrigins(parent: string, frame: string): void {
  if (parent === NATIVE_MANAGER_ORIGINS.parent && frame === NATIVE_MANAGER_ORIGINS.frame) return;
  if (exactOrigin(parent) === exactOrigin(frame)) throw new Error('Use an isolated Manager origin.');
}
