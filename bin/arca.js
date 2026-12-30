#!/usr/bin/env node
/**
 * Arca na linha de comando. Feito para o Agendador de Tarefas do Windows (ou o cron):
 *   node bin/arca.js rodar "Documentos da empresa"
 *
 *   arca trabalhos                          lista os trabalhos (criados no painel ou com "criar")
 *   arca criar <nome> <origem> <destino>    cria um trabalho (opções: --pular, --diario HH:MM, --a-cada N)
 *   arca rodar <trabalho | --todos>         faz o backup agora e limpa as versões antigas
 *   arca versoes <trabalho>                 lista as versões guardadas
 *   arca conferir <trabalho> [versão]       confere o SHA-256 de cada arquivo (padrão: a mais nova)
 *   arca restaurar <trabalho> <versão|ultima> <pasta-destino> [caminho...]
 *   arca painel                             abre o painel em http://localhost:3023
 */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BackupError } from '../server/engine.js';
import { createJobs } from '../server/jobs.js';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = paint(1);
const dim = paint(2);
const green = paint(32);
const yellow = paint(33);
const red = paint(31);

export const USAGE = `Uso:
  arca trabalhos                              lista os trabalhos de backup
  arca criar <nome> <origem> <destino>        cria um trabalho
      --pular "padrão"   (pode repetir; ex.: "node_modules", "*.tmp")
      --diario 19:30 | --a-cada 6   agendamento pelo painel (sem isso, só manual)
  arca rodar <trabalho> | --todos            faz o backup agora e limpa as versões antigas
  arca versoes <trabalho>                     versões guardadas
  arca conferir <trabalho> [versão]           confere a integridade (SHA-256) de uma versão
  arca restaurar <trabalho> <versão|ultima> <pasta> [caminho...]
                                              restaura tudo ou só os caminhos dados, sem sobrescrever
  arca painel                                 abre o painel em http://localhost:3023

O trabalho pode ser indicado pelo nome (sem diferenciar maiúsculas) ou pelo id.
Para agendar no Windows: Agendador de Tarefas → Criar tarefa básica → programa "node",
argumentos: "C:\\caminho\\backup-tool\\bin\\arca.js" rodar --todos`;

const size = (b) => (b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(1)} KB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${(b / 1024 ** 3).toFixed(2)} GB`).replace('.', ',');
const when = (iso) => new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

export async function main(argv = process.argv.slice(2), { jobs = createJobs(), log = console.log } = {}) {
  const [command, ...rest] = argv;
  const find = async (ref) => {
    if (!ref) throw Object.assign(new Error('Diga qual trabalho (o nome ou o id). Veja com: arca trabalhos'), { usage: true });
    const list = await jobs.list();
    const j = list.find((x) => x.id === ref || x.name.toLowerCase() === ref.toLowerCase());
    if (!j) throw new Error(`Trabalho "${ref}" não encontrado. Existentes: ${list.map((x) => x.name).join(', ') || 'nenhum'}.`);
    return j;
  };
  const latest = async (j, ref) => {
    const list = (await jobs.snapshots(j.id)).filter((s) => s.complete);
    if (!list.length) throw new Error(`"${j.name}" ainda não tem nenhuma versão.`);
    if (!ref || ref === 'ultima' || ref === 'última') return list[0].id;
    if (!list.some((s) => s.id === ref)) throw new Error(`A versão ${ref} não existe. Veja com: arca versoes "${j.name}"`);
    return ref;
  };
  try {
    switch (command) {
      case 'trabalhos': {
        const list = await jobs.list();
        if (!list.length) log('Nenhum trabalho. Crie com: arca criar "Documentos" "C:\\Users\\voce\\Documents" "E:\\Backup"');
        for (const j of list) {
          const last = j.lastRun ? `${j.lastRun.status === 'erro' ? red('erro') : j.lastRun.status === 'avisos' ? yellow('avisos') : green('ok')} ${when(j.lastRun.at)}` : dim('nunca rodou');
          log(`${bold(j.name)} ${dim(`(${j.id})`)}\n  ${j.source} → ${j.dest}\n  último: ${last}${j.nextRun ? `  ·  próximo: ${when(j.nextRun)}` : ''}`);
        }
        return 0;
      }
      case 'criar': {
        const [name, source, dest, ...opts] = rest;
        const exclude = [];
        let schedule = { mode: 'manual' };
        for (let i = 0; i < opts.length; i += 1) {
          if (opts[i] === '--pular') exclude.push(opts[++i] ?? '');
          else if (opts[i] === '--diario' || opts[i] === '--diário') schedule = { mode: 'daily', time: opts[++i] };
          else if (opts[i] === '--a-cada') schedule = { mode: 'interval', hours: Number(opts[++i]) };
          else throw Object.assign(new Error(`Opção desconhecida: ${opts[i]}`), { usage: true });
        }
        const j = await jobs.create({ name, source, dest, ...(exclude.length ? { exclude } : {}), schedule });
        log(green(`Trabalho "${j.name}" criado (${j.id}).`));
        log(dim(`Rode agora com: arca rodar "${j.name}"`));
        return 0;
      }
      case 'rodar': {
        const targets = rest[0] === '--todos' ? await jobs.list() : [await find(rest[0])];
        if (!targets.length) throw new Error('Nenhum trabalho cadastrado.');
        let worst = 0;
        for (const j of targets) {
          log(`${bold(j.name)}: ${j.source} → ${j.dest}`);
          try {
            const r = await jobs.runNow(j.id);
            const s = r.stats;
            log(`  ${r.status === 'ok' ? green('✓') : yellow('!')} versão ${r.id}: ${s.files} arquivo(s), ${size(s.bytes)} · ${s.added} novo(s), ${s.modified} alterado(s), ${s.removed} apagado(s) desde a anterior · ${size(s.newBytes)} copiados`);
            if (r.mode === 'copia') log(yellow(`  O destino não aceita hard link (${r.linkProblem}): esta versão copiou tudo (ocupa o espaço inteiro).`));
            for (const f of r.failed.slice(0, 10)) log(yellow(`  ${f.path}: ${f.reason}`));
            if (r.failed.length > 10) log(yellow(`  …e mais ${r.failed.length - 10}`));
            if (r.pruned.removed.length) log(dim(`  ${r.pruned.removed.length} versão(ões) antiga(s) apagada(s) pela política de retenção.`));
            if (r.status !== 'ok') worst = Math.max(worst, 3);
          } catch (error) {
            log(red(`  ${error.message}`));
            worst = 1;
          }
        }
        return worst;
      }
      case 'versoes':
      case 'versões': {
        const j = await find(rest[0]);
        const list = await jobs.snapshots(j.id);
        if (!list.length) log('Nenhuma versão ainda.');
        for (const s of list) {
          if (!s.complete) log(`${s.id}  ${yellow('incompleta (backup interrompido)')}`);
          else log(`${s.id}  ${String(s.stats.files).padStart(6)} arquivo(s)  ${size(s.stats.bytes).padStart(10)}  ${dim(`+${s.changes.added} ~${s.changes.modified} -${s.changes.removed}`)}${s.status === 'avisos' ? yellow(`  ${s.failed.length} aviso(s)`) : ''}`);
        }
        return 0;
      }
      case 'conferir': {
        const j = await find(rest[0]);
        const id = await latest(j, rest[1]);
        const r = await jobs.verifyNow(j.id, id);
        if (r.ok) log(green(`✓ ${r.checked} arquivo(s) da versão ${id} conferidos: todos íntegros.`));
        else {
          log(red(`✗ ${r.bad.length} de ${r.checked} arquivo(s) com problema na versão ${id}:`));
          for (const b of r.bad.slice(0, 20)) log(red(`  ${b.path}: ${b.reason}`));
        }
        return r.ok ? 0 : 1;
      }
      case 'restaurar': {
        const [ref, snap, target, ...paths] = rest;
        const j = await find(ref);
        const id = await latest(j, snap);
        if (!target) throw Object.assign(new Error('Diga para qual pasta restaurar.'), { usage: true });
        const r = await jobs.restore(j.id, id, { target, paths });
        log(green(`${r.restored.length} arquivo(s) restaurado(s) da versão ${id} em ${r.target}`));
        if (r.skipped.length) log(dim(`${r.skipped.length} já estavam iguais lá (pulados).`));
        for (const x of r.renamed) log(yellow(`  ${x.path} já existia diferente: salvo como ${x.as}`));
        for (const f of r.failed) log(red(`  ${f.path}: ${f.reason}`));
        return r.failed.length ? 1 : 0;
      }
      case 'painel':
        await import('../server/index.js');
        return 0;
      default:
        log(USAGE);
        return command ? 2 : 0;
    }
  } catch (error) {
    if (error instanceof BackupError && error.details) {
      log(red(error.message));
      for (const v of Object.values(error.details)) log(red(`  ${v}`));
      return 2;
    }
    log(red(error.message));
    return error.usage ? 2 : 1;
  }
}

const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isMain) main().then((code) => process.argv[2] !== 'painel' && (process.exitCode = code));
