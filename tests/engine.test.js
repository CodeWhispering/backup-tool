import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BackupError, browse, checkPaths, compare, prune, restore, runBackup, scan, snapshots, verify } from '../server/engine.js';
import { compileExclude, normalizePatterns } from '../server/shared/patterns.js';
import { isoWeek, normalizePolicy, parseSnapshotId, plan, snapshotId } from '../server/shared/retention.js';

/** Relógio que anda um minuto a cada leitura (cada backup ganha um horário diferente). */
function clock(start = new Date(2026, 11, 9, 19, 30, 0)) {
  let t = start.getTime();
  return { now: () => new Date(t), advance: (ms) => (t += ms) };
}
function setup(files) {
  const root = mkdtempSync(join(tmpdir(), 'arca-'));
  const source = join(root, 'Documentos');
  const dest = join(root, 'HD externo');
  mkdirSync(source);
  mkdirSync(dest);
  const write = (rel, content, mtime = new Date(2026, 10, 1)) => {
    const p = join(source, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
    utimesSync(p, mtime, mtime);
  };
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  return { root, source, dest, write, job: { name: 'Documentos da empresa', source, dest, exclude: ['~$*', 'node_modules', '*.tmp'] } };
}
const ids = (list) => list.map((s) => s.id);

describe('regras puras', () => {
  it('nome da versão e semana ISO', () => {
    expect(snapshotId(new Date(2026, 0, 5, 8, 4, 9))).toBe('2026-01-05_08-04-09');
    expect(parseSnapshotId('2026-01-05_08-04-09')?.getHours()).toBe(8);
    expect(parseSnapshotId('2026-02-30_00-00-00')).toBeNull();
    expect(parseSnapshotId('qualquer')).toBeNull();
    expect(isoWeek(new Date(2027, 0, 1))).toBe('2026-S53');
  });

  it('retenção avô-pai-filho: as N mais novas, uma por dia, por semana e por mês', () => {
    // uma versão a cada 12 h durante 70 dias
    const list = [];
    for (let i = 0; i < 140; i += 1) list.push({ id: snapshotId(new Date(2026, 9, 1, 8 + (i % 2) * 12, 0, i % 60)), complete: true });
    for (let i = 0; i < 140; i += 1) list[i].id = snapshotId(new Date(new Date(2026, 9, 1, 8).getTime() + i * 12 * 3600_000));
    list.push({ id: '2026-12-09_23-00-00', complete: false });
    const { keep, remove } = plan(list, { last: 3, daily: 5, weekly: 4, monthly: 3 });
    expect(keep.get('2026-12-09_20-00-00')).toEqual(['recente', 'do dia', 'da semana', 'do mês']);
    expect(keep.get('2026-12-09_08-00-00')).toEqual(['recente']);
    expect(keep.has('2026-12-09_23-00-00')).toBe(false); // incompleta não conta…
    expect(remove).not.toContain('2026-12-09_23-00-00'); // …nem é apagada pela retenção
    expect(keep.size).toBeLessThanOrEqual(3 + 5 + 4 + 3);
    expect(keep.has('2026-10-31_20-00-00')).toBe(true); // a última de outubro (do mês)
    expect(remove.length).toBe(140 - keep.size);
    expect(normalizePolicy({ last: 0 }).errors.last).toMatch(/1 a 1\.000/);
  });

  it('padrões para pular: por nome em qualquer pasta ou por caminho', () => {
    const ex = compileExclude(['node_modules', '*.TMP', 'Fotos/rascunhos', 'Projetos/**/dist']);
    expect(['a/node_modules', 'node_modules', 'x/y.tmp', 'Fotos/rascunhos', 'Projetos/site/web/dist'].map(ex)).toEqual([true, true, true, true, true]);
    expect(['Fotos/rascunhos2', 'Projetos/dist2', 'notas.txt'].map(ex)).toEqual([false, false, false]);
    expect(normalizePatterns(['C:\\Users\\x', '../fora', ' ok ']).errors).toHaveLength(2);
  });
});

describe('backup de verdade', () => {
  it('não aceita destino dentro da origem (nem o contrário) nem pasta que não existe', async () => {
    const { source, dest, root } = setup({});
    expect((await checkPaths(source, join(source))).errors.dest).toMatch(/não pode ficar dentro/);
    mkdirSync(join(source, 'bkp'));
    expect((await checkPaths(source, join(source, 'bkp'))).errors.dest).toMatch(/não pode ficar dentro/);
    expect((await checkPaths(root, dest)).errors.dest).toMatch(/não pode ficar dentro/); // o destino está dentro de root
    mkdirSync(join(dest, 'pasta'));
    expect((await checkPaths(join(dest, 'pasta'), dest)).errors.source).toMatch(/não pode ficar dentro do destino/);
    expect((await checkPaths(join(root, 'nada'), dest)).errors.source).toMatch(/não existe/);
    expect((await checkPaths(`"${source}"`, dest)).errors).toEqual({});
  });

  it('primeira versão completa; a segunda só copia o que mudou (o resto é hard link)', async () => {
    const t = clock();
    const { source, dest, job, write } = setup({ 'contratos/2026/cliente-a.pdf': 'PDF A', 'planilha.xlsx': 'v1', '~$planilha.xlsx': 'lock', 'site/node_modules/x.js': 'x', 'notas.txt': 'oi' });
    const s1 = await runBackup(job, { now: t.now });
    expect(s1).toMatchObject({ id: '2026-12-09_19-30-00', mode: 'hardlink', status: 'ok', previous: null, stats: { files: 3, added: 3, modified: 0, unchanged: 0, newBytes: 9 }, skipped: { excluded: 2 } });
    const snap1 = join(dest, 'documentos-da-empresa', s1.id);
    expect(readFileSync(join(snap1, 'dados', 'contratos', '2026', 'cliente-a.pdf'), 'utf8')).toBe('PDF A');
    expect(statSync(join(snap1, 'dados', 'planilha.xlsx')).mtime.getTime()).toBe(new Date(2026, 10, 1).getTime());
    expect(existsSync(join(snap1, 'dados', '~$planilha.xlsx'))).toBe(false);

    t.advance(3600_000);
    write('planilha.xlsx', 'versão 2', new Date(2026, 11, 9, 20));
    write('novo.docx', 'novo');
    await rm(join(source, 'notas.txt'));
    const s2 = await runBackup(job, { now: t.now });
    expect(s2).toMatchObject({ previous: s1.id, stats: { files: 3, added: 1, modified: 1, unchanged: 1, removed: 1, newBytes: 13 }, changes: { added: ['novo.docx'], modified: ['planilha.xlsx'], removed: ['notas.txt'] } });
    const snap2 = join(dest, 'documentos-da-empresa', s2.id);
    // o PDF que não mudou é o MESMO arquivo no disco (hard link): não ocupa espaço de novo
    expect(statSync(join(snap2, 'dados', 'contratos', '2026', 'cliente-a.pdf')).ino).toBe(statSync(join(snap1, 'dados', 'contratos', '2026', 'cliente-a.pdf')).ino);
    expect(readFileSync(join(snap1, 'dados', 'planilha.xlsx'), 'utf8')).toBe('v1'); // a versão antiga continua lá
    expect(ids(await snapshots(job))).toEqual([s2.id, s1.id]);
    expect(await compare(job, s1.id, s2.id)).toEqual({ added: ['novo.docx'], removed: ['notas.txt'], modified: ['planilha.xlsx'] });
    const b = await browse(job, s2.id);
    expect(b.folders).toEqual([{ name: 'contratos', path: 'contratos', files: 1, size: 5 }]);
    expect(b.files.map((f) => [f.name, f.changed])).toEqual([['novo.docx', 'novo'], ['planilha.xlsx', 'alterado']]);
    expect((await browse(job, s2.id, 'contratos/2026')).files[0].name).toBe('cliente-a.pdf');
  });

  it('destino que não aceita hard link (pendrive FAT32/exFAT): copia tudo e avisa', async () => {
    const t = clock();
    const { job } = setup({ 'a.txt': 'a', 'b.txt': 'b' });
    await runBackup(job, { now: t.now });
    t.advance(60_000);
    const noLink = async () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };
    const s2 = await runBackup(job, { now: t.now, link: noLink });
    expect(s2).toMatchObject({ mode: 'copia', linkProblem: 'EPERM', status: 'ok', stats: { files: 2, unchanged: 2, failed: 0 } });
  });

  it('arquivo em uso: avisa e mantém a cópia anterior; arquivo novo em uso fica de fora', async () => {
    const t = clock();
    const { source, job, write } = setup({ 'aberto.xlsx': 'v1', 'ok.txt': 'ok' });
    await runBackup(job, { now: t.now });
    t.advance(60_000);
    write('aberto.xlsx', 'v2 sendo salva', new Date(2026, 11, 9, 21));
    write('novo-aberto.docx', 'n');
    // simula o Windows recusando a leitura de arquivos abertos no Excel/Word (EBUSY)
    const { createReadStream } = await import('node:fs');
    const busy = (p) => {
      if (/aberto/.test(p) && p.startsWith(source)) {
        const s = new Readable({ read() {} });
        process.nextTick(() => s.destroy(Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' })));
        return s;
      }
      return createReadStream(p);
    };
    const s2 = await runBackup(job, { now: t.now, read: busy });
    expect(s2.status).toBe('avisos');
    expect(s2.failed).toEqual([
      { path: 'aberto.xlsx', reason: 'arquivo em uso ou sem permissão; ficou a cópia anterior' },
      { path: 'novo-aberto.docx', reason: 'arquivo em uso ou sem permissão' },
    ]);
  });

  it('confere a integridade (acha arquivo corrompido ou apagado) e restaura sem sobrescrever', async () => {
    const t = clock();
    const { root, dest, job } = setup({ 'contratos/a.pdf': 'AAAA', 'contratos/b.pdf': 'BBBB', 'foto.jpg': 'JPG' });
    const s = await runBackup(job, { now: t.now });
    expect(await verify(job, s.id)).toEqual({ id: s.id, checked: 3, ok: true, bad: [] });

    const target = join(root, 'restaurado');
    mkdirSync(join(target, 'contratos'), { recursive: true });
    writeFileSync(join(target, 'contratos', 'a.pdf'), 'AAAA'); // igual: pula
    writeFileSync(join(target, 'contratos', 'b.pdf'), 'outra coisa'); // diferente: não sobrescreve
    const r = await restore(job, s.id, { paths: ['contratos'], target });
    expect(r).toMatchObject({ restored: ['contratos/b.pdf'], skipped: ['contratos/a.pdf'], renamed: [{ path: 'contratos/b.pdf', as: 'contratos/b (restaurado 2026-12-09).pdf' }], failed: [] });
    expect(readFileSync(join(target, 'contratos', 'b.pdf'), 'utf8')).toBe('outra coisa');
    expect(readFileSync(join(target, 'contratos', 'b (restaurado 2026-12-09).pdf'), 'utf8')).toBe('BBBB');
    expect(existsSync(join(target, 'foto.jpg'))).toBe(false);

    // estraga a cópia guardada
    const stored = join(dest, 'documentos-da-empresa', s.id, 'dados');
    writeFileSync(join(stored, 'foto.jpg'), 'JPX');
    await rm(join(stored, 'contratos', 'a.pdf'));
    const v = await verify(job, s.id);
    expect(v.ok).toBe(false);
    expect(v.bad).toEqual([
      { path: 'contratos/a.pdf', reason: 'o arquivo sumiu da cópia' },
      { path: 'foto.jpg', reason: 'conteúdo diferente do original (arquivo corrompido)' },
    ]);
    const r2 = await restore(job, s.id, { paths: ['foto.jpg'], target: join(root, 'outra') });
    expect(r2.failed).toEqual([{ path: 'foto.jpg', reason: 'a cópia guardada está corrompida (o conteúdo não bate com o SHA-256)' }]);
    await expect(restore(job, s.id, { target: join(dest, 'documentos-da-empresa') })).rejects.toThrow(/fora da pasta das cópias/);
  });

  it('limpa versões antigas sem estragar as que ficam (hard links) e apaga interrompidas velhas', async () => {
    const t = clock();
    const { dest, job, write } = setup({ 'sempre.txt': 'igual' });
    const made = [];
    for (let i = 0; i < 5; i += 1) {
      write(`dia-${i}.txt`, `${i}`);
      made.push((await runBackup(job, { now: t.now })).id);
      t.advance(86_400_000);
    }
    mkdirSync(join(dest, 'documentos-da-empresa', '2026-12-01_10-00-00.em-andamento'));
    const r = await prune(job, { last: 2, daily: 0, weekly: 0, monthly: 0 }, { now: t.now });
    expect(r.removed).toEqual(made.slice(0, 3).reverse());
    expect(r.abandoned).toEqual(['2026-12-01_10-00-00']);
    expect(readdirSync(join(dest, 'documentos-da-empresa')).filter((n) => !n.startsWith('.'))).toEqual(made.slice(3));
    // o arquivo que só existia por hard link nas versões apagadas continua íntegro na que ficou
    expect(await verify(job, made[4])).toMatchObject({ ok: true, checked: 6 });
  });

  it('trava: dois backups do mesmo trabalho ao mesmo tempo não rodam', async () => {
    const t = clock();
    const { job } = setup({ 'a.txt': 'a' });
    let release;
    const slowLink = (a, b) => new Promise((r) => (release = r)).then(() => link(a, b));
    await runBackup(job, { now: t.now });
    t.advance(1000);
    // o segundo backup fica parado no primeiro hard link; enquanto isso, um terceiro é recusado
    const second = runBackup(job, { now: t.now, link: slowLink });
    await new Promise((r) => setTimeout(r, 50));
    t.advance(1000);
    await expect(runBackup(job, { now: t.now })).rejects.toMatchObject({ code: 'locked' });
    release();
    await second;
    t.advance(1000);
    await expect(runBackup(job, { now: t.now })).resolves.toMatchObject({ status: 'ok' });
  });

  it('lista da origem com atalhos e pastas ilegíveis', async (ctx) => {
    const { source } = setup({ 'a.txt': 'a' });
    const { symlinkSync } = await import('node:fs');
    try {
      symlinkSync(join(source, 'a.txt'), join(source, 'atalho.txt'));
    } catch {
      ctx.skip(); // Windows sem permissão para criar link (sem modo de desenvolvedor)
    }
    const r = await scan(source);
    expect(r.files.map((f) => f.path)).toEqual(['a.txt']);
    expect(r.skipped.links).toBe(1);
    expect(await snapshots({ name: 'x', dest: join(source, 'nada') })).toEqual([]);
    await expect(browse({ name: 'x', dest: source }, '2026-01-01_00-00-00')).rejects.toBeInstanceOf(BackupError);
  });
});
