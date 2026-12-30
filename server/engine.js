/**
 * O motor do backup. Cada versão é uma pasta comum, com data no nome, dentro do destino:
 *
 *   <destino>/<trabalho>/2026-12-09_19-30-05/dados/...   (os arquivos, navegáveis no Explorer)
 *   <destino>/<trabalho>/2026-12-09_19-30-05/arca.json   (a lista: tamanho, data e SHA-256 de cada um)
 *
 * Incremental: o que não mudou desde a versão anterior vira um "hard link" para o mesmo
 * arquivo no disco, sem ocupar espaço de novo, mas cada versão continua completa (dá para
 * apagar qualquer uma sem estragar as outras). Se o disco de destino não aceita hard link
 * (pendrive FAT32/exFAT), copia tudo e avisa.
 *
 * A versão é montada numa pasta "….em-andamento" e só ganha o nome final quando termina: um
 * backup interrompido nunca parece completo.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { compileExclude } from './shared/patterns.js';
import { parseSnapshotId, plan as retentionPlan, snapshotId } from './shared/retention.js';

export class BackupError extends Error {
  constructor(code, message, status = 400, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const MANIFEST = 'arca.json';
const DATA = 'dados';
const WORK = '.em-andamento';
const LOCK = '.arca-trava';
const toRel = (root, p) => relative(root, p).split(sep).join('/');
const norm = (p) => resolve(p).toLowerCase().replace(/[\\/]+$/, '');
const inside = (child, parent) => norm(child).startsWith(`${norm(parent)}${sep}`) || norm(child) === norm(parent);

export const slugify = (s) =>
  String(s)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'backup';

const reasonOf = (error) =>
  error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES'
    ? 'arquivo em uso ou sem permissão'
    : error.code === 'ENOENT'
      ? 'o arquivo sumiu durante o backup'
      : error.code === 'ENOSPC'
        ? 'o disco de destino encheu'
        : `erro ${error.code ?? error.message}`;

/** Origem e destino que fazem sentido: existem, são pastas e um não está dentro do outro. */
export async function checkPaths(sourceIn, destIn) {
  const errors = {};
  const clean = (p) => String(p ?? '').trim().replace(/^"(.*)"$/, '$1');
  const source = clean(sourceIn) ? resolve(clean(sourceIn)) : '';
  const dest = clean(destIn) ? resolve(clean(destIn)) : '';
  if (!source) errors.source = 'Informe a pasta que vai ser copiada.';
  else {
    const st = await stat(source).catch(() => null);
    if (!st) errors.source = `A pasta "${source}" não existe.`;
    else if (!st.isDirectory()) errors.source = `"${source}" é um arquivo; escolha a pasta.`;
  }
  if (!dest) errors.dest = 'Informe onde guardar as cópias (de preferência outro disco ou um pendrive/HD externo).';
  else {
    const st = await stat(dest).catch(() => null);
    if (!st) errors.dest = `A pasta "${dest}" não existe (o disco está conectado?).`;
    else if (!st.isDirectory()) errors.dest = `"${dest}" é um arquivo; escolha a pasta.`;
  }
  if (source && dest && !errors.source && !errors.dest) {
    if (inside(dest, source)) errors.dest = 'O destino não pode ficar dentro da pasta copiada (o backup copiaria a si mesmo).';
    else if (inside(source, dest)) errors.source = 'A pasta copiada não pode ficar dentro do destino.';
  }
  return { source, dest, errors };
}

// ------------------------------------------------------------------ ler a origem
/** Lista os arquivos da origem: atalhos (links) e o que casar com os padrões ficam de fora. */
export async function scan(source, exclude = []) {
  const isExcluded = compileExclude(exclude);
  const files = [];
  const skipped = { excluded: 0, links: 0, unreadable: [] };
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      skipped.unreadable.push({ path: toRel(source, dir) || '.', reason: reasonOf(error) });
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      const rel = toRel(source, full);
      if (isExcluded(rel)) {
        skipped.excluded += 1;
        continue;
      }
      if (e.isSymbolicLink()) {
        skipped.links += 1;
        continue;
      }
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        try {
          const st = await lstat(full);
          files.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
        } catch (error) {
          skipped.unreadable.push({ path: rel, reason: reasonOf(error) });
        }
      }
    }
  }
  await walk(source);
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, skipped };
}

/** Copia calculando o SHA-256 no caminho e mantém a data de modificação. */
async function copyWithHash(from, to, mtime, read = createReadStream) {
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  await pipeline(read(from), tap, createWriteStream(to, { flags: 'wx' }));
  await utimes(to, new Date(mtime), new Date(mtime));
  return { sha256: hash.digest('hex'), bytes };
}

export async function hashFile(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

// ------------------------------------------------------------------ versões existentes
export async function listSnapshots(dest, slug) {
  const root = join(dest, slug);
  let names = [];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (name.endsWith(WORK)) {
      const id = name.slice(0, -WORK.length);
      if (parseSnapshotId(id)) out.push({ id, complete: false, dir: join(root, name) });
      continue;
    }
    if (!parseSnapshotId(name)) continue;
    let manifest = null;
    try {
      manifest = JSON.parse(await readFile(join(root, name, MANIFEST), 'utf8'));
    } catch {
      manifest = null;
    }
    out.push({ id: name, complete: Boolean(manifest), dir: join(root, name), manifest });
  }
  return out.sort((a, b) => b.id.localeCompare(a.id));
}

async function readManifest(dest, slug, id) {
  if (!parseSnapshotId(String(id))) throw new BackupError('invalid_snapshot', 'Versão inválida.');
  try {
    return JSON.parse(await readFile(join(dest, slug, id, MANIFEST), 'utf8'));
  } catch {
    throw new BackupError('snapshot_not_found', `A versão ${id} não existe (ou está incompleta) no destino.`, 404);
  }
}

// ------------------------------------------------------------------ trava (um backup por vez)
async function acquireLock(root, { now }) {
  await mkdir(root, { recursive: true });
  const file = join(root, LOCK);
  try {
    const fh = await open(file, 'wx');
    await fh.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), at: now().toISOString() }));
    await fh.close();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let info = {};
    try {
      info = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      info = {};
    }
    // trava abandonada: processo que não existe mais (nesta máquina) ou mais de 12 h
    const stale = (info.host === hostname() && !alive(info.pid)) || now() - new Date(info.at ?? 0) > 12 * 3600_000;
    if (!stale) throw new BackupError('locked', `Já tem um backup deste trabalho rodando${info.at ? ` desde ${new Date(info.at).toLocaleTimeString('pt-BR')}` : ''}.`, 409);
    await unlink(file).catch(() => {});
    return acquireLock(root, { now });
  }
  return () => unlink(file).catch(() => {});
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// ------------------------------------------------------------------ fazer o backup
/**
 * @param {{ name: string, source: string, dest: string, exclude?: string[] }} job
 * @param {{ now?: () => Date, onProgress?: (p: object) => void, link?: typeof link, read?: typeof createReadStream }} [o]
 *   link e read podem ser trocados nos testes (simular disco sem hard link ou arquivo em uso)
 */
export async function runBackup(job, { now = () => new Date(), onProgress = () => {}, link: makeLink = link, read = createReadStream } = {}) {
  const { source, dest, errors } = await checkPaths(job.source, job.dest);
  if (Object.keys(errors).length) throw new BackupError('invalid_paths', Object.values(errors)[0], 422, errors);
  const slug = slugify(job.name);
  const root = join(dest, slug);
  const release = await acquireLock(root, { now });
  const startedAt = now();
  try {
    const snapshots = await listSnapshots(dest, slug);
    const prev = snapshots.find((s) => s.complete) ?? null;
    let id = snapshotId(startedAt);
    if (snapshots.some((s) => s.id === id)) throw new BackupError('too_soon', 'Já existe uma versão com este horário; espere um segundo e tente de novo.', 409);
    const work = join(root, `${id}${WORK}`);
    await mkdir(join(work, DATA), { recursive: true });

    onProgress({ phase: 'lendo', done: 0, total: 0 });
    const { files, skipped } = await scan(source, job.exclude ?? []);
    const total = files.length;
    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    const prevFiles = prev?.manifest?.files ?? {};
    const madeDirs = new Set();
    const ensureDir = async (d) => {
      if (madeDirs.has(d)) return;
      await mkdir(d, { recursive: true });
      madeDirs.add(d);
    };

    let canLink = true;
    let linkProblem = null;
    const manifestFiles = {};
    const stats = { files: 0, bytes: 0, newBytes: 0, added: 0, modified: 0, unchanged: 0, removed: 0, failed: 0 };
    const changes = { added: [], modified: [], removed: [] };
    const failed = [];
    let doneBytes = 0;
    let lastReport = 0;

    for (const [i, f] of files.entries()) {
      const from = join(source, ...f.path.split('/'));
      const to = join(work, DATA, ...f.path.split('/'));
      await ensureDir(dirname(to));
      const before = prevFiles[f.path];
      const unchanged = before && before.size === f.size && before.mtime === f.mtime;
      try {
        let entry = null;
        if (unchanged && canLink) {
          try {
            await makeLink(join(prev.dir, DATA, ...f.path.split('/')), to);
            entry = { ...before };
          } catch (error) {
            // o destino não aceita hard link (FAT32/exFAT, alguns NAS): a partir daqui, copia tudo
            canLink = false;
            linkProblem = error.code ?? error.message;
          }
        }
        if (!entry) {
          const { sha256 } = await copyWithHash(from, to, f.mtime, read);
          const after = await stat(from);
          if (after.size !== f.size || Math.round(after.mtimeMs) !== f.mtime) throw Object.assign(new Error('mudou durante a cópia'), { code: 'CHANGED' });
          entry = { size: f.size, mtime: f.mtime, sha256 };
          if (!unchanged) stats.newBytes += f.size;
        }
        manifestFiles[f.path] = entry;
        stats.files += 1;
        stats.bytes += f.size;
        if (!before) {
          stats.added += 1;
          if (changes.added.length < 500) changes.added.push(f.path);
        } else if (!unchanged || before.sha256 !== entry.sha256) {
          stats.modified += 1;
          if (changes.modified.length < 500) changes.modified.push(f.path);
        } else stats.unchanged += 1;
      } catch (error) {
        await rm(to, { force: true });
        const reason = error.code === 'CHANGED' ? 'o arquivo mudou enquanto era copiado (estava sendo salvo?)' : reasonOf(error);
        // se havia uma cópia anterior, a versão nova fica com ela (melhor do que perder o arquivo)
        if (before && prev) {
          try {
            await makeLink(join(prev.dir, DATA, ...f.path.split('/')), to).catch(async () => {
              await copyWithHash(join(prev.dir, DATA, ...f.path.split('/')), to, before.mtime);
            });
            manifestFiles[f.path] = { ...before, kept: true };
            stats.files += 1;
            stats.bytes += before.size;
            failed.push({ path: f.path, reason: `${reason}; ficou a cópia anterior` });
          } catch {
            failed.push({ path: f.path, reason });
          }
        } else failed.push({ path: f.path, reason });
        stats.failed += 1;
        if (error.code === 'ENOSPC') {
          await rm(work, { recursive: true, force: true });
          throw new BackupError('disk_full', 'O disco de destino encheu. Libere espaço (ou diminua as versões guardadas) e rode de novo; a versão incompleta foi descartada.', 507);
        }
      }
      doneBytes += f.size;
      if (i === total - 1 || Date.now() - lastReport > 250) {
        lastReport = Date.now();
        onProgress({ phase: 'copiando', done: i + 1, total, doneBytes, totalBytes, current: f.path });
      }
    }
    for (const path of Object.keys(prevFiles)) {
      if (!manifestFiles[path] && !failed.some((x) => x.path === path)) {
        stats.removed += 1;
        if (changes.removed.length < 500) changes.removed.push(path);
      }
    }

    const finishedAt = now();
    const manifest = {
      format: 1,
      id,
      job: job.name,
      source,
      host: hostname(),
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      previous: prev?.id ?? null,
      mode: canLink ? 'hardlink' : 'copia',
      linkProblem,
      status: failed.length ? 'avisos' : 'ok',
      stats,
      skipped: { excluded: skipped.excluded, links: skipped.links, unreadable: skipped.unreadable.slice(0, 100) },
      failed: failed.slice(0, 500),
      changes,
      files: manifestFiles,
    };
    await writeFile(join(work, MANIFEST), JSON.stringify(manifest));
    await rename(work, join(root, id));
    onProgress({ phase: 'pronto', done: total, total });
    const { files: _omit, ...summary } = manifest;
    return summary;
  } finally {
    await release();
  }
}

// ------------------------------------------------------------------ consultar
export async function snapshots(job) {
  const list = await listSnapshots(job.dest, slugify(job.name));
  return list.map((s) => {
    if (!s.complete) return { id: s.id, complete: false };
    const { files: _f, changes, ...m } = s.manifest;
    return { ...m, complete: true, changes: { added: changes.added.length, modified: changes.modified.length, removed: changes.removed.length } };
  });
}

export async function snapshotDetail(job, id) {
  const m = await readManifest(job.dest, slugify(job.name), id);
  const { files: _f, ...rest } = m;
  return rest;
}

/** Conteúdo de uma pasta dentro de uma versão: subpastas (com tamanho total) e arquivos. */
export async function browse(job, id, dir = '') {
  const m = await readManifest(job.dest, slugify(job.name), id);
  const prefix = dir ? `${dir.replace(/\/+$/, '')}/` : '';
  const folders = new Map();
  const files = [];
  for (const [path, f] of Object.entries(m.files)) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) files.push({ name: rest, path, size: f.size, mtime: new Date(f.mtime).toISOString(), changed: m.changes.added.includes(path) ? 'novo' : m.changes.modified.includes(path) ? 'alterado' : null, kept: Boolean(f.kept) });
    else {
      const name = rest.slice(0, slash);
      const x = folders.get(name) ?? { name, path: `${prefix}${name}`, files: 0, size: 0 };
      x.files += 1;
      x.size += f.size;
      folders.set(name, x);
    }
  }
  if (dir && !folders.size && !files.length) throw new BackupError('folder_not_found', `A pasta "${dir}" não existe nesta versão.`, 404);
  const coll = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
  return { id, dir: prefix.replace(/\/$/, ''), folders: [...folders.values()].sort((a, b) => coll.compare(a.name, b.name)), files: files.sort((a, b) => coll.compare(a.name, b.name)) };
}

/** Diferença entre duas versões (pela lista de cada uma). */
export async function compare(job, fromId, toId) {
  const slug = slugify(job.name);
  const [a, b] = await Promise.all([readManifest(job.dest, slug, fromId), readManifest(job.dest, slug, toId)]);
  const out = { added: [], removed: [], modified: [] };
  for (const [p, f] of Object.entries(b.files)) {
    if (!a.files[p]) out.added.push(p);
    else if (a.files[p].sha256 !== f.sha256) out.modified.push(p);
  }
  for (const p of Object.keys(a.files)) if (!b.files[p]) out.removed.push(p);
  return out;
}

// ------------------------------------------------------------------ conferir
/** Recalcula o SHA-256 de cada arquivo da versão e compara com a lista: acha arquivo corrompido ou que sumiu. */
export async function verify(job, id, { onProgress = () => {} } = {}) {
  const slug = slugify(job.name);
  const m = await readManifest(job.dest, slug, id);
  const base = join(job.dest, slug, id, DATA);
  const bad = [];
  const entries = Object.entries(m.files);
  for (const [i, [path, f]] of entries.entries()) {
    const at = join(base, ...path.split('/'));
    try {
      const st = await stat(at);
      if (st.size !== f.size) bad.push({ path, reason: `tamanho diferente (${st.size} em vez de ${f.size} bytes)` });
      else if ((await hashFile(at)) !== f.sha256) bad.push({ path, reason: 'conteúdo diferente do original (arquivo corrompido)' });
    } catch {
      bad.push({ path, reason: 'o arquivo sumiu da cópia' });
    }
    if (i % 50 === 0 || i === entries.length - 1) onProgress({ phase: 'conferindo', done: i + 1, total: entries.length });
  }
  return { id, checked: entries.length, ok: !bad.length, bad };
}

// ------------------------------------------------------------------ restaurar
/**
 * Restaura arquivos (ou pastas inteiras, pelo prefixo) de uma versão para `target`.
 * Nunca sobrescreve: arquivo igual é pulado; diferente é salvo como "nome (restaurado 2026-12-09).ext".
 * Confere o SHA-256 de cada arquivo restaurado.
 */
export async function restore(job, id, { paths = [], target } = {}) {
  const slug = slugify(job.name);
  const m = await readManifest(job.dest, slug, id);
  const to = String(target ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!to) throw new BackupError('validation_failed', 'Escolha para onde restaurar.', 422, { target: 'Escolha a pasta para onde restaurar.' });
  const targetDir = resolve(to);
  if (inside(targetDir, join(job.dest, slug))) throw new BackupError('validation_failed', 'Restaure para fora da pasta das cópias.', 422, { target: 'Restaure para fora da pasta das cópias.' });
  const wanted = (Array.isArray(paths) ? paths : []).map((p) => String(p).replace(/\/+$/, ''));
  const selected = Object.entries(m.files).filter(([p]) => !wanted.length || wanted.some((w) => p === w || p.startsWith(`${w}/`)));
  if (!selected.length) throw new BackupError('nothing_selected', 'Nada para restaurar com essa seleção.', 404);
  const day = id.slice(0, 10);
  const base = join(job.dest, slug, id, DATA);
  const result = { restored: [], skipped: [], renamed: [], failed: [] };
  for (const [path, f] of selected) {
    const from = join(base, ...path.split('/'));
    let dest = join(targetDir, ...path.split('/'));
    try {
      await mkdir(dirname(dest), { recursive: true });
      const existing = await stat(dest).catch(() => null);
      if (existing) {
        if (existing.size === f.size && (await hashFile(dest)) === f.sha256) {
          result.skipped.push(path);
          continue;
        }
        const { dir, name, ext } = parse(dest);
        let n = 1;
        do {
          dest = join(dir, `${name} (restaurado ${day}${n > 1 ? ` ${n}` : ''})${ext}`);
          n += 1;
        } while (await stat(dest).catch(() => null));
        result.renamed.push({ path, as: toRel(targetDir, dest) });
      }
      const { sha256 } = await copyWithHash(from, dest, f.mtime);
      if (sha256 !== f.sha256) throw Object.assign(new Error('a cópia guardada está corrompida'), { code: 'CORRUPT' });
      result.restored.push(path);
    } catch (error) {
      result.failed.push({ path, reason: error.code === 'CORRUPT' ? 'a cópia guardada está corrompida (o conteúdo não bate com o SHA-256)' : reasonOf(error) });
    }
  }
  return { target: targetDir, ...result };
}

// ------------------------------------------------------------------ limpar versões antigas
/** Apaga as versões que a política não guarda (e versões interrompidas há mais de um dia). */
export async function prune(job, policy, { now = () => new Date(), dryRun = false } = {}) {
  const slug = slugify(job.name);
  const list = await listSnapshots(job.dest, slug);
  const { keep, remove } = retentionPlan(list, policy);
  const stale = list.filter((s) => !s.complete && now() - parseSnapshotId(s.id) > 86_400_000).map((s) => s.id);
  if (!dryRun) {
    for (const id of remove) await rm(join(job.dest, slug, id), { recursive: true, force: true });
    for (const id of stale) await rm(join(job.dest, slug, `${id}${WORK}`), { recursive: true, force: true });
  }
  return { keep: Object.fromEntries(keep), removed: remove, abandoned: stale };
}
