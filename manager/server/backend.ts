import { request } from 'node:http';
import * as v from 'valibot';
import {
  WebListSchema, ManagerError, exactOrigin,
  type ManagerAdapter,
} from '../contract/v1.ts';
import {
  EditableRecordSchema, EditableTargetsSchema, EditorError, UpdateSchema,
  type EditorAdapter,
} from '../contract/editor-v1.ts';

const component = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const lowerHex = (length: number) => v.pipe(v.string(), v.regex(new RegExp(`^[a-f0-9]{${length}}$`)));
const u32 = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4294967295));

const pluginTarget = v.picklist(['web', 'desktop']);
const ReviewedListing = v.strictObject({
  source: v.string(),
  artifact: v.string(),
  targets: v.pipe(v.array(pluginTarget), v.minLength(1), v.maxLength(2)),
  web: v.boolean(),
  review: v.strictObject({
    approved: v.literal(true),
    signature: v.pipe(v.string(), v.regex(/^[a-fA-F0-9]{128}$/)),
    release: v.strictObject({
      publisher: component, plugin: component, version: v.strictTuple([u32, u32, u32]),
      commit: lowerHex(40), sha256: lowerHex(64),
    }),
    targets: v.optional(v.pipe(v.array(pluginTarget), v.minLength(1), v.maxLength(2))),
  }),
});

export function projectReviewedCatalog(value: unknown) {
  const listings = v.parse(v.array(ReviewedListing), value);
  return v.parse(WebListSchema, {
    domain: 'plugins',
    entries: listings.map(({ review, source, artifact }) => {
      const { publisher, plugin, commit } = review.release;
      const version = review.release.version.join('.');
      const repo = `https://github.com/${publisher}/${plugin}`;
      if (source !== `${repo}/tree/${commit}` || artifact !== `${repo}/releases/download/v${version}/${plugin}.plugin`) {
        throw new ManagerError('failed');
      }
      return {
        id: `${publisher}/${plugin}@${version}`, title: plugin, summary: '',
        publisher, version, source: 'reviewed',
      };
    }),
  });
}

class BackendStatus extends Error {
  readonly status: number | undefined;
  constructor(status: number | undefined) {
    super('The backend returned an unsuccessful response.');
    this.status = status;
  }
}

function readJsonResponse(origin: string, token: string, path: string, write?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = write === undefined ? undefined : JSON.stringify(write);
    const req = request(new URL(path, origin), {
      method: body === undefined ? 'GET' : 'PUT',
      headers: {
        Authorization: `Bearer ${token}`, Accept: 'application/json',
        ...(body === undefined ? {} : {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        }),
      },
      agent: false,
      signal: AbortSignal.timeout(5000),
    }, async response => {
      try {
        if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0] !== 'application/json') {
          throw new BackendStatus(response.statusCode);
        }
        // /v1/catalog adds two generated URLs to each row of a 1 MiB publication.
        const maxBytes = path === '/v1/catalog' ? 4 * 1024 * 1024 : 256 * 1024;
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw new Error('Backend response exceeds its bound.');
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.once('error', reject);
    req.end(body);
  });
}

export const BackendConfigSchema = v.strictObject({
  origin: v.string(),
  token: lowerHex(64),
  editable: v.optional(EditableTargetsSchema),
});

export function backendAdapters(config: unknown): { catalog: ManagerAdapter; editor: EditorAdapter } {
  const { origin, token, editable = [] } = v.parse(BackendConfigSchema, config);
  const url = new URL(exactOrigin(origin));
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Provide the backend’s explicit IPv4 loopback HTTP address.');
  }
  const allowed = new Map(editable.map(target => [target.id, target.schema]));
  async function document(id: string, write?: { expected_revision: number; document: unknown }) {
    const kind = allowed.get(id);
    if (!kind) throw new EditorError('unavailable');
    try {
      const record = v.parse(EditableRecordSchema, await readJsonResponse(origin, token, `/v1/documents/${id}`, write));
      if (record.id !== id || record.document.schema !== kind ||
          (write && record.revision !== write.expected_revision + 1)) {
        throw new EditorError('failed');
      }
      return record;
    } catch (error) {
      if (error instanceof BackendStatus) {
        if (error.status === 401) throw new EditorError('unauthorized');
        if (error.status === 404) throw new EditorError('missing');
        if (error.status === 409) throw new EditorError('conflict');
        if (error.status === 400 || error.status === 422) throw new EditorError('invalid');
      }
      throw new EditorError('failed');
    }
  }

  return {
    catalog: {
      async capabilities() {
        return { actions: false, conditions: false, profiles: false, plugins: true };
      },
      async list(domain) {
        if (domain !== 'plugins') throw new ManagerError('unavailable');
        try {
          return projectReviewedCatalog(await readJsonResponse(origin, token, '/v1/catalog'));
        } catch (error) {
          if (error instanceof BackendStatus && error.status === 401) throw new ManagerError('unauthorized');
          if (error instanceof BackendStatus && error.status === 503) throw new ManagerError('unavailable');
          throw new ManagerError('failed');
        }
      },
    },
    editor: {
      async targets() { return editable; },
      async read(id) { return document(id); },
      async update(change) {
        const { id, document: value, expectedRevision } = v.parse(UpdateSchema, change);
        if (allowed.get(id) !== value.schema) throw new EditorError('unavailable');
        return document(id, { expected_revision: expectedRevision, document: value });
      },
    },
  };
}
