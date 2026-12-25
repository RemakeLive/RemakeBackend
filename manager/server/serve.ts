import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { safeParse } from 'valibot';
import { RequestSchema, exactOrigin, respond, type ManagerAdapter } from '../contract/v1.ts';
import { backendAdapter } from './backend.ts';
import { fixtureAdapter } from './fixtures.ts';

const dist = new URL('../dist/', import.meta.url);
const args = process.argv.slice(2);
let adapter: ManagerAdapter | undefined;
let parentOrigin: string | undefined;

async function readJson(source: NodeJS.ReadableStream) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error('Input exceeds 4 KiB.');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

try {
  if (args.length === 1 && args[0] === '--fixture') {
    adapter = fixtureAdapter;
  } else if (args.length === 2 && args[0] === '--embed') {
    parentOrigin = exactOrigin(args[1]);
    if (/[\s;'"]/.test(parentOrigin)) throw new Error('Invalid CSP origin.');
  } else if (args.length === 0) {
    adapter = backendAdapter(await readJson(process.stdin));
  } else {
    throw new Error('Invalid arguments.');
  }
} catch {
  console.error('Use a backend config on stdin, --fixture, or --embed followed by an exact parent origin.');
  process.exit(1);
}

const assets = new Set(await readdir(new URL('assets/', dist)));
const browserApi = '/manager-api/v1/request';
const server = createServer(async (req, res) => {
  const address = server.address();
  if (address === null || typeof address === 'string' || req.headers.host !== `127.0.0.1:${address.port}`) {
    res.writeHead(403).end();
    return;
  }
  const origin = `http://${req.headers.host}`;
  const headers = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors ${parentOrigin ?? "'none'"}`,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
  const path = req.url ?? '/';

  function reply(status: number, value: unknown) {
    res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
  }

  if (path === browserApi && adapter) {
    // Same-origin POST with explicit headers. No CORS or ambient browser auth.
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' ||
        req.headers['x-remake-manager'] !== '1' ||
        (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin')) {
      res.writeHead(403, headers).end();
      return;
    }
    try {
      const parsed = safeParse(RequestSchema, await readJson(req));
      if (!parsed.success) {
        res.writeHead(400, headers).end();
        return;
      }
      reply(200, await respond(adapter, parsed.output));
    } catch {
      res.writeHead(400, headers).end();
    }
    return;
  }

  if (req.method !== 'GET') {
    res.writeHead(405, headers).end();
    return;
  }
  if (path === '/manager-embed.json' && parentOrigin) {
    reply(200, { parentOrigin });
    return;
  }
  const asset = path.startsWith('/assets/') ? path.slice('/assets/'.length) : '';
  const extension = asset.split('.').at(-1);
  const staticAsset = assets.has(asset) && (extension === 'js' || extension === 'css');
  if (path !== '/' && path !== '/index.html' && !staticAsset) {
    res.writeHead(404, headers).end();
    return;
  }
  try {
    const file = staticAsset ? new URL(`assets/${asset}`, dist) : new URL('index.html', dist);
    const body = await readFile(fileURLToPath(file));
    const contentType = !staticAsset ? 'text/html' : extension === 'js' ? 'text/javascript' : 'text/css';
    res.writeHead(200, { ...headers, 'Content-Type': `${contentType}; charset=utf-8` }).end(body);
  } catch {
    res.writeHead(500, headers).end();
  }
});
server.requestTimeout = 10000;
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log(`http://127.0.0.1:${address.port}`);
});
