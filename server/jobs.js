/**
 * Os "trabalhos" de backup (o que copiar, para onde, o que pular, quantas versões guardar e
 * quando rodar) ficam em ~/.arca/config.json. O resultado da última execução fica em
 * ~/.arca/estado.json. As versões em si ficam só no destino (é ele que vale).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BackupError, browse, checkPaths, prune, restore, runBackup, slugify, snapshotDetail, snapshots, verify } from './engine.js';
import { DEFAULT_EXCLUDE, normalizePatterns } from './shared/patterns.js';
import { DEFAULT_POLICY, normalizePolicy } from './shared/retention.js';

/** Próximo horário de um trabalho agendado. Se o computador estava desligado na hora, é "agora". */
export function nextRun(job, lastAt, now) {
  const s = job.schedule ?? { mode: 'manual' };
  if (!job.enabled || s.mode === 'manual') return null;
  const last = lastAt ? new Date(lastAt) : null;
  if (s.mode === 'interval') return last ? new Date(last.getTime() + s.hours * 3600_000) : now;
  // diário às HH:MM: o horário de hoje, se ainda não rodou depois dele; senão, o de amanhã
  const [h, m] = s.time.split(':').map(Number);
  const today = new Date(now);
  today.setHours(h, m, 0, 0);
  if (!last) return today <= now ? now : today;
  if (last >= today) {
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    return tomorrow;
  }
  return today <= now ? now : today;
}

export async function normalizeJob(input, current = {}) {
  const b = { ...current, ...input };
  const errors = {};
  const name = String(b.name ?? '').trim();
  if (!name) errors.name = 'Dê um nome (ex.: "Documentos da empresa").';
  else if (name.length > 60) errors.name = 'No máximo 60 caracteres.';
  const paths = await checkPaths(b.source, b.dest);
  Object.assign(errors, paths.errors);
  const ex = normalizePatterns(b.exclude ?? DEFAULT_EXCLUDE);
  if (ex.errors.length) errors.exclude = ex.errors[0];
  const pol = normalizePolicy(b.policy ?? DEFAULT_POLICY);
  for (const [k, v] of Object.entries(pol.errors)) errors[`policy.${k}`] = v;
  const s = b.schedule ?? { mode: 'manual' };
  let schedule = { mode: 'manual' };
  if (s.mode === 'daily') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.time ?? ''))) errors['schedule.time'] = 'Horário no formato 19:30.';
    else schedule = { mode: 'daily', time: s.time };
  } else if (s.mode === 'interval') {
    const hours = Number(s.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) errors['schedule.hours'] = 'A cada 1 a 168 horas.';
    else schedule = { mode: 'interval', hours };
  }
  if (Object.keys(errors).length) throw new BackupError('validation_failed', 'Confira os campos destacados.', 422, errors);
  return { name, source: paths.source, dest: paths.dest, exclude: ex.patterns, policy: pol.policy, schedule, enabled: b.enabled !== false };
}

/**
 * @param {{ dataDir?: string, now?: () => Date, engine?: object }} [o]
 */
export function createJobs({ dataDir = join(homedir(), '.arca'), now = () => new Date(), engine = {} } = {}) {
  const configFile = join(dataDir, 'config.json');
  const stateFile = join(dataDir, 'estado.json');
  const run = engine.runBackup ?? runBackup;
  const live = new Map(); // id → { kind, progress, startedAt }

  async function readJson(file, fallback) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return fallback;
    }
  }
  async function writeJson(file, data) {
    await mkdir(dataDir, { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`);
    await rename(tmp, file); // troca de uma vez: um corte de energia não deixa o arquivo pela metade
  }
  const config = async () => (await readJson(configFile, { jobs: [] })).jobs ?? [];
  const state = () => readJson(stateFile, {});

  async function list() {
    const jobs = await config();
    const st = await state();
    return jobs.map((j) => decorate(j, st[j.id]));
  }
  function decorate(j, s = {}) {
    const next = nextRun(j, s.lastRun?.at ?? null, now());
    return { ...j, slug: slugify(j.name), lastRun: s.lastRun ?? null, nextRun: next ? next.toISOString() : null, running: live.get(j.id) ?? null };
  }
  async function get(id) {
    const j = (await config()).find((x) => x.id === id);
    if (!j) throw new BackupError('job_not_found', 'Trabalho de backup não encontrado.', 404);
    return decorate(j, (await state())[id]);
  }

  async function create(input) {
    const job = { id: `t-${randomBytes(4).toString('hex')}`, ...(await normalizeJob(input)), createdAt: now().toISOString() };
    const jobs = await config();
    if (jobs.some((j) => slugify(j.name) === slugify(job.name) && j.dest.toLowerCase() === job.dest.toLowerCase())) throw new BackupError('validation_failed', 'Já existe um trabalho com esse nome nesse destino.', 422, { name: 'Já existe um trabalho com esse nome nesse destino.' });
    await writeJson(configFile, { jobs: [...jobs, job] });
    return get(job.id);
  }
  async function update(id, input) {
    const jobs = await config();
    const i = jobs.findIndex((j) => j.id === id);
    if (i < 0) throw new BackupError('job_not_found', 'Trabalho de backup não encontrado.', 404);
    const next = { ...jobs[i], ...(await normalizeJob(input, jobs[i])) };
    // trocar o nome mudaria a pasta das versões no destino: as antigas deixariam de aparecer
    if (slugify(next.name) !== slugify(jobs[i].name) && (await snapshots(jobs[i])).length) throw new BackupError('validation_failed', 'Este trabalho já tem versões guardadas com o nome atual; crie um trabalho novo para usar outro nome.', 422, { name: 'Já há versões com o nome atual: crie um trabalho novo para mudar o nome.' });
    jobs[i] = next;
    await writeJson(configFile, { jobs });
    return get(id);
  }
  /** Tira o trabalho da lista. As versões no destino NÃO são apagadas. */
  async function remove(id) {
    const jobs = await config();
    if (!jobs.some((j) => j.id === id)) throw new BackupError('job_not_found', 'Trabalho de backup não encontrado.', 404);
    await writeJson(configFile, { jobs: jobs.filter((j) => j.id !== id) });
  }

  /** Roda o backup e depois a limpeza das versões antigas; grava o resultado. */
  async function runNow(id, { wait = true } = {}) {
    const job = await get(id);
    if (live.has(id)) throw new BackupError('locked', 'Este backup já está rodando.', 409);
    const entry = { kind: 'backup', startedAt: now().toISOString(), progress: { phase: 'começando', done: 0, total: 0 } };
    live.set(id, entry);
    const task = (async () => {
      let lastRun;
      try {
        const summary = await run(job, { now, onProgress: (p) => (entry.progress = p) });
        entry.progress = { phase: 'limpando', done: 0, total: 0 };
        const pruned = await prune(job, job.policy, { now });
        lastRun = { at: summary.finishedAt, id: summary.id, status: summary.status, stats: summary.stats, mode: summary.mode, failed: summary.failed.length, removed: pruned.removed.length };
        return { ...summary, pruned };
      } catch (error) {
        lastRun = { at: now().toISOString(), status: 'erro', error: error instanceof BackupError ? error.message : `Falha inesperada: ${error.message}` };
        throw error;
      } finally {
        const st = await state();
        st[id] = { ...(st[id] ?? {}), lastRun };
        await writeJson(stateFile, st);
        live.delete(id);
      }
    })();
    if (wait) return task;
    task.catch(() => {});
    return { started: true };
  }

  async function verifyNow(id, snapshot) {
    const job = await get(id);
    if (live.has(id)) throw new BackupError('locked', 'Espere o backup em andamento terminar.', 409);
    const entry = { kind: 'verificação', startedAt: now().toISOString(), progress: { phase: 'conferindo', done: 0, total: 0 } };
    live.set(id, entry);
    try {
      return await verify(job, snapshot, { onProgress: (p) => (entry.progress = p) });
    } finally {
      live.delete(id);
    }
  }

  /** Trabalhos cujo horário chegou (para o agendador do painel). */
  async function due() {
    return (await list()).filter((j) => !j.running && j.nextRun && new Date(j.nextRun) <= now());
  }

  return {
    list,
    get,
    create,
    update,
    remove,
    runNow,
    verifyNow,
    due,
    snapshots: async (id) => snapshots(await get(id)),
    detail: async (id, snap) => snapshotDetail(await get(id), snap),
    browse: async (id, snap, dir) => browse(await get(id), snap, dir),
    restore: async (id, snap, o) => restore(await get(id), snap, o),
    /** O que a limpeza apagaria hoje (sem apagar). */
    prunePreview: async (id) => {
      const job = await get(id);
      return prune(job, job.policy, { now, dryRun: true });
    },
  };
}
