/**
 * API local do Arca. Escuta só em 127.0.0.1 e aceita apenas pedidos:
 *  - com Host localhost/127.0.0.1 (protege contra DNS rebinding);
 *  - com o cabeçalho X-Arca (um site qualquer não consegue mandar sem o preflight de CORS,
 *    que o servidor não libera). Assim, um site aberto no navegador não lê nem restaura nada.
 */
import { existsSync, readdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { BackupError } from './engine.js';
import { HttpError, createHttpServer, createRouter, readJson, sendJson } from './http.js';
import { DEFAULT_EXCLUDE } from './shared/patterns.js';
import { DEFAULT_POLICY } from './shared/retention.js';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** Atalhos para escolher pastas: as do usuário e, no Windows, os outros discos (D:, E:…). */
export function places(home = homedir()) {
  const out = [];
  const seen = new Set();
  for (const [dir, label] of [['Documents', 'Documentos'], ['Documentos', 'Documentos'], ['Desktop', 'Área de Trabalho'], ['Pictures', 'Imagens'], ['Imagens', 'Imagens']]) {
    const p = join(home, dir);
    if (existsSync(p) && !seen.has(label)) {
      seen.add(label);
      out.push({ path: p, label, kind: 'pasta' });
    }
  }
  if (platform() === 'win32') for (const l of 'DEFGHIJKLMNOPQRSTUVWXYZ') if (existsSync(`${l}:\\`)) out.push({ path: `${l}:\\`, label: `Disco ${l}:`, kind: 'disco' });
  // HDs externos e pendrives no Linux e no macOS
  for (const base of ['/media', '/mnt', '/Volumes']) {
    try {
      for (const d of readdirSync(base)) out.push({ path: join(base, d), label: d, kind: 'disco' });
    } catch {
      // não existe nesta máquina
    }
  }
  return out;
}

/**
 * @param {{ jobs: ReturnType<import('./jobs.js').createJobs>, staticDir?: string|null, home?: string, now?: () => number }} o
 */
export function createBackupServer({ jobs, staticDir = null, home = homedir(), now = () => Date.now() }) {
  const guard = (handler) => async (ctx) => {
    const host = String(ctx.req.headers.host ?? '');
    if (!LOCAL_HOST.test(host)) throw new HttpError(403, 'forbidden_host', 'O Arca só atende pelo endereço local (localhost).');
    if (ctx.req.headers['x-arca'] !== '1') throw new HttpError(403, 'missing_header', 'Pedido sem o cabeçalho X-Arca: use o painel ou a linha de comando.');
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof BackupError) throw new HttpError(error.status, error.code, error.message, error.details);
      throw error;
    }
  };

  const router = createRouter()
    .get('/api/health', ({ res }) => sendJson(res, 200, { status: 'ok' }))
    .get('/api/defaults', guard(({ res }) => sendJson(res, 200, { exclude: DEFAULT_EXCLUDE, policy: DEFAULT_POLICY, places: places(home) })))
    .get('/api/jobs', guard(async ({ res }) => sendJson(res, 200, { jobs: await jobs.list() })))
    .post('/api/jobs', guard(async ({ req, res }) => sendJson(res, 201, await jobs.create(await readJson(req)))))
    .get('/api/jobs/:id', guard(async ({ res, params }) => sendJson(res, 200, await jobs.get(params.id))))
    .put('/api/jobs/:id', guard(async ({ req, res, params }) => sendJson(res, 200, await jobs.update(params.id, await readJson(req)))))
    .delete('/api/jobs/:id', guard(async ({ res, params }) => {
      await jobs.remove(params.id);
      res.writeHead(204).end();
    }))
    /** Começa o backup e responde na hora; o progresso aparece em GET /api/jobs/:id (running). */
    .post('/api/jobs/:id/run', guard(async ({ res, params }) => sendJson(res, 202, await jobs.runNow(params.id, { wait: false }))))
    .get('/api/jobs/:id/snapshots', guard(async ({ res, params }) => sendJson(res, 200, { snapshots: await jobs.snapshots(params.id) })))
    .get('/api/jobs/:id/prune-preview', guard(async ({ res, params }) => sendJson(res, 200, await jobs.prunePreview(params.id))))
    .get('/api/jobs/:id/snapshots/:snap', guard(async ({ res, params }) => sendJson(res, 200, await jobs.detail(params.id, params.snap))))
    .get('/api/jobs/:id/snapshots/:snap/browse', guard(async ({ res, params, query }) => sendJson(res, 200, await jobs.browse(params.id, params.snap, query.get('dir') ?? ''))))
    .post('/api/jobs/:id/snapshots/:snap/verify', guard(async ({ res, params }) => sendJson(res, 200, await jobs.verifyNow(params.id, params.snap))))
    .post('/api/jobs/:id/snapshots/:snap/restore', guard(async ({ req, res, params }) => {
      const b = (await readJson(req)) ?? {};
      sendJson(res, 200, await jobs.restore(params.id, params.snap, { paths: Array.isArray(b.paths) ? b.paths.map(String).slice(0, 5000) : [], target: b.target }));
    }))
    /** Navegar pelas pastas (o navegador não entrega o caminho de uma pasta). */
    .get('/api/browse', guard(async ({ res, query }) => {
      const path = resolve(query.get('path') || home);
      let entries;
      try {
        entries = await readdir(path, { withFileTypes: true });
      } catch {
        throw new HttpError(404, 'folder_not_found', `Não foi possível abrir "${path}".`);
      }
      const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$')).map((e) => ({ name: e.name, path: join(path, e.name) })).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
      sendJson(res, 200, { path, parent: parse(path).root === path ? null : dirname(path), folders: folders.slice(0, 500) });
    }));

  return createHttpServer({ router, staticDir, corsOrigins: [], rateLimit: { limit: 1200, windowMs: 60_000 }, now });
}
