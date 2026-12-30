import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../bin/arca.js';
import { createBackupServer } from '../server/app.js';
import { createJobs, nextRun } from '../server/jobs.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'arca-api-'));
  const source = join(root, 'Documentos');
  const dest = join(root, 'HD externo');
  mkdirSync(join(source, 'contratos'), { recursive: true });
  mkdirSync(dest);
  writeFileSync(join(source, 'contratos', 'cliente-a.pdf'), 'PDF A');
  writeFileSync(join(source, 'planilha.xlsx'), 'v1');
  let t = new Date(2026, 11, 9, 19, 0, 0).getTime();
  const jobs = createJobs({ dataDir: join(root, '.arca'), now: () => new Date((t += 1000)) });
  return { root, source, dest, jobs, advance: (ms) => (t += ms) };
}

describe('agendamento', () => {
  const at = (h, m = 0, d = 9) => new Date(2026, 11, d, h, m);
  it('diário: hoje se ainda não rodou depois do horário; atrasado roda já; manual nunca', () => {
    const job = { enabled: true, schedule: { mode: 'daily', time: '19:30' } };
    expect(nextRun(job, null, at(10))).toEqual(at(19, 30));
    expect(nextRun(job, at(19, 31), at(20))).toEqual(at(19, 30, 10));
    expect(nextRun(job, at(19, 31, 7), at(20))).toEqual(at(20)); // computador desligado ontem e hoje no horário: roda já
    expect(nextRun({ enabled: true, schedule: { mode: 'interval', hours: 6 } }, at(8), at(9))).toEqual(at(14));
    expect(nextRun({ enabled: true, schedule: { mode: 'manual' } }, null, at(9))).toBeNull();
    expect(nextRun({ ...job, enabled: false }, null, at(9))).toBeNull();
  });
});

describe('trabalhos, API local e linha de comando', () => {
  const ctx = setup();
  let server;
  let base;
  beforeAll(async () => {
    server = createBackupServer({ jobs: ctx.jobs, home: ctx.root });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  const call = async (method, path, body, headers = { 'X-Arca': '1' }) => {
    const res = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  const waitIdle = async (id) => {
    for (let i = 0; i < 200; i += 1) {
      const j = (await call('GET', `/api/jobs/${id}`)).body;
      if (!j.running) return j;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('backup não terminou');
  };
  let id;

  it('protege contra outros sites (cabeçalho e Host) e valida o trabalho campo a campo', async () => {
    expect((await call('GET', '/api/jobs', null, {})).body.error.code).toBe('missing_header');
    const rebinding = await new Promise((ok) => request(`${base}/api/jobs`, { headers: { Host: 'evil.example', 'X-Arca': '1' } }, (res) => (res.resume(), ok(res.statusCode))).end());
    expect(rebinding).toBe(403);
    const bad = await call('POST', '/api/jobs', { name: '', source: join(ctx.root, 'nada'), dest: ctx.source, policy: { last: 0 }, schedule: { mode: 'daily', time: '25:00' } });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toMatchObject({ name: expect.any(String), source: expect.stringMatching(/não existe/), 'policy.last': expect.any(String), 'schedule.time': 'Horário no formato 19:30.' });
  });

  it('cria, roda pelo painel (com progresso), lista versões, navega, confere e restaura', async () => {
    const created = await call('POST', '/api/jobs', { name: 'Documentos', source: ctx.source, dest: ctx.dest, schedule: { mode: 'daily', time: '19:30' } });
    expect(created.status).toBe(201);
    id = created.body.id;
    expect(created.body).toMatchObject({ slug: 'documentos', policy: { last: 7 }, exclude: expect.arrayContaining(['~$*']), nextRun: new Date(2026, 11, 9, 19, 30).toISOString() });
    expect((await call('POST', `/api/jobs/${id}/run`)).status).toBe(202);
    const after = await waitIdle(id);
    expect(after.lastRun).toMatchObject({ status: 'ok', stats: { files: 2 }, mode: 'hardlink' });
    const snaps = (await call('GET', `/api/jobs/${id}/snapshots`)).body.snapshots;
    expect(snaps).toHaveLength(1);
    const snap = snaps[0].id;
    expect((await call('GET', `/api/jobs/${id}/snapshots/${snap}/browse`)).body).toMatchObject({ folders: [{ name: 'contratos', files: 1 }], files: [{ name: 'planilha.xlsx', changed: 'novo' }] });
    expect((await call('POST', `/api/jobs/${id}/snapshots/${snap}/verify`)).body).toMatchObject({ ok: true, checked: 2 });
    const target = join(ctx.root, 'Restaurado');
    const r = await call('POST', `/api/jobs/${id}/snapshots/${snap}/restore`, { paths: ['contratos'], target });
    expect(r.body).toMatchObject({ restored: ['contratos/cliente-a.pdf'], failed: [] });
    expect(readFileSync(join(target, 'contratos', 'cliente-a.pdf'), 'utf8')).toBe('PDF A');
    expect((await call('GET', `/api/jobs/${id}/snapshots/../../etc`)).status).toBe(404);
    expect((await call('GET', `/api/jobs/${id}/snapshots/2026-01-01_00-00-00`)).body.error.code).toBe('snapshot_not_found');
    expect((await call('GET', `/api/jobs/${id}/prune-preview`)).body).toMatchObject({ removed: [] });
  });

  it('não deixa trocar o nome de um trabalho que já tem versões; apagar o trabalho mantém as cópias', async () => {
    const r = await call('PUT', `/api/jobs/${id}`, { name: 'Outro nome' });
    expect(r.body.error.details.name).toMatch(/crie um trabalho novo/);
    expect((await call('PUT', `/api/jobs/${id}`, { schedule: { mode: 'interval', hours: 6 } })).body.schedule).toEqual({ mode: 'interval', hours: 6 });
    const b = await call('GET', '/api/browse?path=' + encodeURIComponent(ctx.root));
    expect(b.body.folders.map((f) => f.name)).toEqual(['Documentos', 'HD externo', 'Restaurado']);
  });

  it('linha de comando: trabalhos, rodar (com o que mudou), versões, conferir, restaurar', async () => {
    const out = [];
    const run = async (args) => {
      out.length = 0;
      const code = await main(args, { jobs: ctx.jobs, log: (s = '') => out.push(String(s)) });
      return { code, text: out.join('\n') };
    };
    expect((await run(['trabalhos'])).text).toMatch(/Documentos .*\n.*→.*\n\s+último: ok/);
    ctx.advance(3600_000);
    writeFileSync(join(ctx.source, 'planilha.xlsx'), 'versão 2 maior');
    const r = await run(['rodar', 'documentos']);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/✓ versão 2026-12-09_\d\d-\d\d-\d\d: 2 arquivo\(s\), .* · 0 novo\(s\), 1 alterado\(s\), 0 apagado\(s\) desde a anterior · 15 B copiados/);
    expect((await run(['versoes', 'Documentos'])).text.split('\n')).toHaveLength(2);
    expect((await run(['conferir', 'Documentos'])).text).toMatch(/✓ 2 arquivo\(s\) da versão .* todos íntegros/);
    const target = join(ctx.root, 'Restaurado');
    const rest = await run(['restaurar', 'Documentos', 'ultima', target, 'planilha.xlsx']);
    expect(rest.text).toContain('1 arquivo(s) restaurado(s)');
    expect(readFileSync(join(target, 'planilha.xlsx'), 'utf8')).toBe('versão 2 maior');
    expect((await run(['rodar', 'inexistente'])).text).toMatch(/não encontrado. Existentes: Documentos/);
    expect((await run(['criar', 'X', ctx.source, ctx.source])).text).toMatch(/não pode ficar dentro/);
    expect((await run([])).text).toContain('Uso:');
  });

  it('o comando de verdade (processo separado): criar e rodar', async () => {
    const dataDir = join(ctx.root, 'outra-config');
    const env = { ...process.env, NO_COLOR: '1', HOME: dataDir, USERPROFILE: dataDir };
    mkdirSync(dataDir);
    const bin = resolve(__dirname, '../bin/arca.js');
    await promisify(execFile)(process.execPath, [bin, 'criar', 'Fotos', ctx.source, ctx.dest, '--pular', '*.xlsx'], { env });
    const { stdout } = await promisify(execFile)(process.execPath, [bin, 'rodar', '--todos'], { env });
    expect(stdout).toMatch(/Fotos: .*\n\s+✓ versão .*: 1 arquivo\(s\)/);
    expect(readdirSync(join(ctx.dest))).toEqual(['documentos', 'fotos']);
  });
});
