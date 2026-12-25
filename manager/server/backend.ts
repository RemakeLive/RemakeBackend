import { request } from 'node:http';
import * as v from 'valibot';
import {
  ListSchema, ManagerError, exactOrigin,
  type ManagerAdapter,
} from '../contract/v1.ts';

const component = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,63}$/));
const lowerHex = (length: number) => v.pipe(v.string(), v.regex(new RegExp(`^[a-f0-9]{${length}}$`)));
const u32 = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4294967295));

const ReviewedListing = v.strictObject({
  source: v.string(),
  artifact: v.string(),
  review: v.strictObject({
    approved: v.literal(true),
    signature: lowerHex(128),
    release: v.strictObject({
      publisher: component, plugin: component, version: v.strictTuple([u32, u32, u32]),
      commit: lowerHex(40), sha256: lowerHex(64),
    }),
  }),
});

export function projectReviewedCatalog(value: unknown) {
  const listings = v.parse(v.array(ReviewedListing), value);
  return v.parse(ListSchema, {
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

function fetchCatalog(origin: string, token: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(new URL('/v1/catalog', origin), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      agent: false,
      signal: AbortSignal.timeout(5000),
    }, async response => {
      try {
        if (response.statusCode === 401) throw new ManagerError('unauthorized');
        if (response.statusCode === 503) throw new ManagerError('unavailable');
        if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0] !== 'application/json') {
          throw new ManagerError('failed');
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > 256 * 1024) throw new ManagerError('failed');
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.once('error', reject);
    req.end();
  });
}

export const BackendConfigSchema = v.strictObject({ origin: v.string(), token: lowerHex(64) });

export function backendAdapter(config: unknown): ManagerAdapter {
  const { origin, token } = v.parse(BackendConfigSchema, config);
  const url = new URL(exactOrigin(origin));
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Provide the backend’s explicit IPv4 loopback HTTP address.');
  }
  return {
    async capabilities() {
      return { actions: false, conditions: false, profiles: false, plugins: true };
    },
    async list(domain) {
      if (domain !== 'plugins') throw new ManagerError('unavailable');
      return projectReviewedCatalog(await fetchCatalog(origin, token));
    },
  };
}
