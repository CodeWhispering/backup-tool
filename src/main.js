import '@fontsource/figtree/400.css';
import '@fontsource/figtree/600.css';
import '@fontsource/figtree/800.css';
import '@fontsource/spline-sans-mono/400.css';
import './style.css';

import { ApiError, get, post, request } from './lib/api.js';
import { $, $$, closeDialog, errorText, fail, fill, fullTime, h, openDialog, relTime, showFieldErrors, toast } from './lib/dom.js';

const POLL_MS = 700;
let defaults = null;
let pollTimer = null;

const size = (b) => {
  if (b === null || b === undefined) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toLocaleString('pt-BR', { maximumFractionDigits: i ? 1 : 0 })} ${u[i]}`;
};
const snapDate = (id) => {
  const [d, t] = id.split('_');
  const [y, m, day] = d.split('-');
  return `${day}/${m}/${y} ${t.slice(0, 5).replace('-', ':')}`;
};
const STATUS = { ok: ['ok', 'Concluído'], avisos: ['warn', 'Concluído com avisos'], erro: ['bad', 'Falhou'] };
const badge = (status) => {
  const [tone, label] = STATUS[status] ?? ['none', status];
  return h('span', { class: `badge badge--${tone}` }, h('i', { 'aria-hidden': 'true' }, tone === 'ok' ? '✓' : tone === 'warn' ? '!' : '✕'), label);
};
const scheduleText = (s) => (s.mode === 'daily' ? `todo dia às ${s.time}` : s.mode === 'interval' ? `a cada ${s.hours} h` : 'só manual');

// ------------------------------------------------------------------ escolher pasta (diálogo próprio, por cima do formulário)
async function pickFolder(start) {
  const dlg = $('#picker');
  return new Promise((resolve) => {
    const show = async (path) => {
      let data;
      try {
        data = await get(`/api/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`);
      } catch (error) {
        if (path) return show(null);
        fail(error);
        return resolve(null);
      }
      fill(
        dlg,
        h(
          'div',
          { class: 'dialog__body' },
          h('h2', {}, 'Escolher pasta'),
          h('p', { class: 'mono path' }, data.path),
          defaults?.places?.length ? h('div', { class: 'chips' }, defaults.places.map((p) => h('button', { type: 'button', class: `chip${p.kind === 'disco' ? ' chip--disk' : ''}`, onclick: () => show(p.path) }, p.label))) : '',
          h(
            'ul',
            { class: 'browser', id: 'browser' },
            data.parent ? h('li', {}, h('button', { type: 'button', class: 'browser__item', onclick: () => show(data.parent) }, '↑ pasta de cima')) : '',
            data.folders.map((f) => h('li', {}, h('button', { type: 'button', class: 'browser__item', onclick: () => show(f.path) }, h('span', { class: 'folder-icon', 'aria-hidden': 'true' }), f.name))),
          ),
          h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: () => (dlg.close(), resolve(null)) }, 'Cancelar'), h('button', { type: 'button', class: 'btn', id: 'use-folder', onclick: () => (dlg.close(), resolve(data.path)) }, 'Usar esta pasta')),
        ),
      );
      if (!dlg.open) dlg.showModal();
      return undefined;
    };
    show(start || null);
  });
}

// ------------------------------------------------------------------ formulário do trabalho
function jobForm(current = null) {
  const j = current ?? { name: '', source: '', dest: '', exclude: defaults.exclude, policy: defaults.policy, schedule: { mode: 'daily', time: '19:00' } };
  const err = (k) => h('small', { class: 'error', 'data-error': k });
  const pathField = (name, label, hint) => {
    const input = h('input', { name, value: j[name] ?? '', spellcheck: 'false', class: 'mono', placeholder: name === 'source' ? 'C:\\Users\\voce\\Documents' : 'E:\\Backups' });
    return h('label', { class: 'field' }, h('span', {}, label), h('div', { class: 'with-btn' }, input, h('button', { type: 'button', class: 'btn btn--ghost', onclick: async () => {
      const p = await pickFolder(input.value);
      if (p) input.value = p;
    } }, 'Escolher…')), hint ? h('small', { class: 'muted' }, hint) : '', err(name));
  };
  const num = (k, label) => h('label', { class: 'field' }, h('span', {}, label), h('input', { name: `policy.${k}`, type: 'number', min: k === 'last' ? 1 : 0, value: j.policy[k] }), err(`policy.${k}`));
  const mode = j.schedule.mode;
  const form = h(
    'form',
    {
      class: 'form',
      id: 'job-form',
      onsubmit: async (e) => {
        e.preventDefault();
        const f = form.elements;
        const m = f.mode.value;
        const body = {
          name: f.name.value,
          source: f.source.value,
          dest: f.dest.value,
          exclude: f.exclude.value.split('\n'),
          policy: Object.fromEntries(['last', 'daily', 'weekly', 'monthly'].map((k) => [k, f[`policy.${k}`].value === '' ? '' : Number(f[`policy.${k}`].value)])),
          schedule: m === 'daily' ? { mode: m, time: f.time.value } : m === 'interval' ? { mode: m, hours: Number(f.hours.value) } : { mode: 'manual' },
        };
        try {
          const saved = await request(current ? `/api/jobs/${current.id}` : '/api/jobs', { method: current ? 'PUT' : 'POST', body });
          closeDialog();
          toast(current ? 'Trabalho salvo.' : `"${saved.name}" criado. Faça o primeiro backup quando quiser.`);
          location.hash = `#/trabalho/${saved.id}`;
          if (current) route();
        } catch (error) {
          if (!showFieldErrors(form, error)) $('[data-error="form"]', form).textContent = errorText(error);
        }
      },
    },
    h('h2', {}, current ? `Editar "${current.name}"` : 'Novo trabalho de backup'),
    h('label', { class: 'field' }, h('span', {}, 'Nome'), h('input', { name: 'name', value: j.name, maxlength: 60, placeholder: 'Documentos da empresa', required: true }), current ? h('small', { class: 'muted' }, 'O nome vira a pasta das cópias no destino.') : '', err('name')),
    pathField('source', 'O que copiar (pasta de origem)'),
    pathField('dest', 'Onde guardar as cópias', 'De preferência outro disco: um HD externo, um pendrive ou uma pasta de rede. No mesmo disco, uma pane leva os dois.'),
    h('label', { class: 'field' }, h('span', {}, 'Pular (um por linha)'), h('textarea', { name: 'exclude', rows: 4, class: 'mono', spellcheck: 'false' }, j.exclude.join('\n')), h('small', { class: 'muted' }, 'Nome em qualquer pasta ("node_modules", "*.tmp") ou caminho a partir da origem ("Fotos/rascunhos").'), err('exclude')),
    h('fieldset', { class: 'group' }, h('legend', {}, 'Quantas versões guardar'), h('div', { class: 'row row--4' }, num('last', 'Últimas'), num('daily', 'Uma por dia (dias)'), num('weekly', 'Uma por semana'), num('monthly', 'Uma por mês')), h('small', { class: 'muted' }, 'As versões que não mudaram dividem o mesmo espaço no disco (hard link): guardar muitas custa pouco.')),
    h(
      'fieldset',
      { class: 'group' },
      h('legend', {}, 'Quando'),
      h(
        'div',
        { class: 'radios' },
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'mode', value: 'daily', checked: mode === 'daily' }), 'Todo dia às ', h('input', { name: 'time', type: 'time', value: j.schedule.time ?? '19:00', class: 'inline' })),
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'mode', value: 'interval', checked: mode === 'interval' }), 'A cada ', h('input', { name: 'hours', type: 'number', min: 1, max: 168, value: j.schedule.hours ?? 6, class: 'inline inline--n' }), ' horas'),
        h('label', { class: 'check' }, h('input', { type: 'radio', name: 'mode', value: 'manual', checked: mode === 'manual' }), 'Só quando eu mandar'),
      ),
      err('schedule.time'),
      err('schedule.hours'),
      h('small', { class: 'muted' }, 'O agendamento roda com o painel aberto (npm start). Se o computador estiver desligado no horário, o backup sai assim que ele abrir. Também dá para usar o Agendador de Tarefas com "arca rodar".'),
    ),
    h('p', { class: 'error', 'data-error': 'form', role: 'alert' }),
    h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, 'Cancelar'), h('button', { class: 'btn' }, current ? 'Salvar' : 'Criar trabalho')),
  );
  openDialog(form);
  form.elements.name.focus();
}

// ------------------------------------------------------------------ progresso
function progressBar(running) {
  const p = running.progress;
  const pctDone = p.totalBytes ? p.doneBytes / p.totalBytes : p.total ? p.done / p.total : 0;
  const label = p.phase === 'lendo' ? 'Lendo a pasta de origem…' : p.phase === 'copiando' ? `Copiando ${p.done.toLocaleString('pt-BR')} de ${p.total.toLocaleString('pt-BR')} arquivos` : p.phase === 'limpando' ? 'Apagando versões antigas pela política…' : p.phase === 'conferindo' ? `Conferindo ${p.done} de ${p.total}` : 'Começando…';
  return h('div', { class: 'progress', role: 'status' }, h('div', { class: 'progress__bar' }, h('i', { style: `width:${Math.round(pctDone * 100)}%` })), h('p', { class: 'small' }, label, p.current ? h('span', { class: 'mono muted progress__file' }, p.current) : ''));
}

function watch(id, done) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      const j = await get(`/api/jobs/${id}`);
      const slot = $(`[data-progress="${id}"]`);
      if (j.running) {
        if (slot) fill(slot, progressBar(j.running));
        watch(id, done);
      } else done(j);
    } catch {
      watch(id, done);
    }
  }, POLL_MS);
}

async function runJob(job, after) {
  try {
    await post(`/api/jobs/${job.id}/run`);
    toast(`Backup de "${job.name}" começou.`);
    // redesenha a página antes de vigiar (a página também vigia: este vigia, com o aviso, fica por último)
    await after();
    watch(job.id, (j) => {
      const r = j.lastRun;
      toast(r?.status === 'erro' ? `"${j.name}": ${r.error}` : `"${j.name}": versão pronta, ${r.stats.added + r.stats.modified} arquivo(s) novo(s) ou alterado(s)${r.failed ? `, ${r.failed} com aviso` : ''}.`);
      route();
    });
  } catch (error) {
    fail(error);
  }
}

// ------------------------------------------------------------------ lista
async function showList(main) {
  const { jobs } = await get('/api/jobs');
  fill(
    main,
    h('header', { class: 'page__head' }, h('div', {}, h('h1', {}, 'Backups'), h('p', { class: 'muted' }, 'Cada trabalho copia uma pasta para outro lugar e guarda as versões anteriores.')), h('button', { type: 'button', class: 'btn', id: 'new-job', onclick: () => jobForm() }, '+ Novo trabalho')),
    jobs.length
      ? h(
          'ul',
          { class: 'jobs', id: 'jobs' },
          jobs.map((j) => {
            const r = j.lastRun;
            return h(
              'li',
              { class: `job${r?.status === 'erro' ? ' job--bad' : ''}`, dataset: { id: j.id } },
              h('a', { class: 'job__name', href: `#/trabalho/${j.id}` }, j.name),
              h('p', { class: 'job__paths mono' }, h('span', {}, j.source), h('b', { 'aria-hidden': 'true' }, ' → '), h('span', { class: 'sr-only' }, ' para '), h('span', {}, j.dest)),
              h('div', { class: 'job__meta' }, r ? badge(r.status) : h('span', { class: 'badge badge--none' }, 'Nunca rodou'), r ? h('span', { class: 'small muted', title: fullTime(r.at) }, `último ${relTime(r.at)}${r.stats ? ` · ${r.stats.files.toLocaleString('pt-BR')} arquivos · ${size(r.stats.bytes)}` : ''}`) : '', h('span', { class: 'small muted' }, j.nextRun ? `próximo ${relTime(j.nextRun)}` : scheduleText(j.schedule))),
              r?.status === 'erro' ? h('p', { class: 'job__error small' }, r.error) : '',
              h('div', { dataset: { progress: j.id } }, j.running ? progressBar(j.running) : ''),
              h('button', { type: 'button', class: 'btn job__run', disabled: Boolean(j.running), onclick: () => runJob(j, () => showList(main)) }, j.running ? 'Rodando…' : 'Fazer backup agora'),
            );
          }),
        )
      : h('div', { class: 'empty' }, h('span', { class: 'empty__icon', 'aria-hidden': 'true' }), h('h2', {}, 'Nenhum backup configurado'), h('p', {}, 'Escolha uma pasta (Documentos, a pasta da empresa, as fotos) e um disco para guardar as cópias. O Arca copia só o que mudou e guarda as versões anteriores.'), h('button', { type: 'button', class: 'btn', onclick: () => jobForm() }, 'Criar o primeiro backup')),
  );
  const running = jobs.find((j) => j.running);
  if (running) watch(running.id, () => route());
}

// ------------------------------------------------------------------ detalhe: versões, navegar, restaurar
const view = { snap: null, dir: '', selected: new Set() };

async function showJob(main, id) {
  const [job, { snapshots }, keep] = await Promise.all([get(`/api/jobs/${id}`), get(`/api/jobs/${id}/snapshots`), get(`/api/jobs/${id}/prune-preview`)]);
  const complete = snapshots.filter((s) => s.complete);
  if (!complete.some((s) => s.id === view.snap)) {
    view.snap = complete[0]?.id ?? null;
    view.dir = '';
    view.selected.clear();
  }
  const r = job.lastRun;
  fill(
    main,
    h('a', { class: 'back', href: '#/' }, '← Backups'),
    h(
      'header',
      { class: 'page__head' },
      h('div', {}, h('h1', { id: 'job-name' }, job.name), h('p', { class: 'job__paths mono' }, h('span', {}, job.source), h('b', { 'aria-hidden': 'true' }, ' → '), h('span', {}, job.dest)), h('p', { class: 'small muted' }, `${scheduleText(job.schedule)}${job.nextRun ? ` · próximo ${relTime(job.nextRun)}` : ''} · guarda ${job.policy.last} últimas, ${job.policy.daily} diárias, ${job.policy.weekly} semanais, ${job.policy.monthly} mensais`)),
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', class: 'btn', id: 'run', disabled: Boolean(job.running), onclick: () => runJob(job, () => showJob(main, id)) }, job.running ? 'Rodando…' : 'Fazer backup agora'),
        h('button', { type: 'button', class: 'btn btn--ghost', id: 'edit', onclick: () => jobForm(job) }, 'Editar'),
        h('button', { type: 'button', class: 'btn btn--ghost btn--danger', id: 'remove', onclick: async () => {
          if (!window.confirm(`Tirar "${job.name}" da lista? As cópias que já estão em ${job.dest} NÃO são apagadas.`)) return;
          try {
            await request(`/api/jobs/${id}`, { method: 'DELETE' });
            toast('Trabalho removido (as cópias continuam no destino).');
            location.hash = '#/';
          } catch (error) {
            fail(error);
          }
        } }, 'Remover'),
      ),
    ),
    h('div', { dataset: { progress: id } }, job.running ? progressBar(job.running) : ''),
    r?.status === 'erro' ? h('p', { class: 'alert', role: 'alert' }, h('b', {}, 'O último backup falhou: '), r.error) : '',
    h(
      'div',
      { class: 'split' },
      h(
        'section',
        { class: 'card', 'aria-labelledby': 'versions-title' },
        h('h2', { id: 'versions-title' }, `Versões (${complete.length})`),
        snapshots.length
          ? h(
              'ol',
              { class: 'versions', id: 'versions' },
              snapshots.map((s) =>
                s.complete
                  ? h(
                      'li',
                      {},
                      h(
                        'button',
                        { type: 'button', class: `version${s.id === view.snap ? ' is-current' : ''}`, 'aria-pressed': String(s.id === view.snap), onclick: () => ((view.snap = s.id), (view.dir = ''), view.selected.clear(), showJob(main, id)) },
                        h('span', { class: 'version__date' }, snapDate(s.id)),
                        h('span', { class: 'version__meta small' }, `${s.stats.files.toLocaleString('pt-BR')} arquivos · ${size(s.stats.bytes)}`),
                        h('span', { class: 'version__changes small mono' }, s.previous ? `+${s.changes.added} ~${s.changes.modified} −${s.changes.removed}` : 'primeira'),
                        h('span', { class: 'version__tags' }, s.status === 'avisos' ? h('span', { class: 'tag tag--warn' }, `${s.failed.length} aviso(s)`) : '', s.mode === 'copia' ? h('span', { class: 'tag tag--warn', title: 'O destino não aceita hard link: esta versão ocupa o espaço inteiro' }, 'cópia cheia') : '', (keep.keep[s.id] ?? []).map((why) => h('span', { class: 'tag' }, why))),
                      ),
                    )
                  : h('li', {}, h('p', { class: 'version version--broken small' }, `${snapDate(s.id)} · interrompida (será apagada)`)),
              ),
            )
          : h('p', { class: 'muted' }, 'Nenhuma versão ainda. Faça o primeiro backup.'),
        keep.removed.length ? h('p', { class: 'small muted' }, `A próxima limpeza apaga ${keep.removed.length} versão(ões) que a política não guarda.`) : '',
      ),
      view.snap ? h('section', { class: 'card', id: 'snapshot', 'aria-label': 'Conteúdo da versão' }) : '',
    ),
  );
  if (view.snap) await drawSnapshot(id, complete.find((s) => s.id === view.snap));
  if (job.running) watch(id, () => route());
}

async function drawSnapshot(jobId, snap) {
  const box = $('#snapshot');
  const data = await get(`/api/jobs/${jobId}/snapshots/${snap.id}/browse?dir=${encodeURIComponent(view.dir)}`);
  const crumbs = view.dir ? view.dir.split('/') : [];
  const go = (dir) => {
    view.dir = dir;
    drawSnapshot(jobId, snap);
  };
  const toggle = (path, on) => {
    if (on) view.selected.add(path);
    else view.selected.delete(path);
    updateRestore();
  };
  const check = (path) => h('input', { type: 'checkbox', checked: view.selected.has(path), 'aria-label': `Selecionar ${path}`, onchange: (e) => toggle(path, e.target.checked) });
  fill(
    box,
    h('header', { class: 'snap__head' }, h('div', {}, h('h2', {}, `Versão de ${snapDate(snap.id)}`), h('p', { class: 'small muted' }, `Feita em ${Math.max(1, Math.round((Date.parse(snap.finishedAt) - Date.parse(snap.startedAt)) / 1000))} s · ${snap.previous ? `${snap.changes.added} novo(s), ${snap.changes.modified} alterado(s), ${snap.changes.removed} apagado(s) desde a anterior` : 'primeira versão'}`)), h('button', { type: 'button', class: 'btn btn--ghost', id: 'verify', onclick: () => verifySnapshot(jobId, snap.id) }, 'Conferir integridade')),
    snap.failed.length ? h('details', { class: 'warnbox' }, h('summary', {}, `${snap.failed.length} arquivo(s) com aviso nesta versão`), h('ul', {}, snap.failed.map((f) => h('li', {}, h('span', { class: 'mono' }, f.path), ` — ${f.reason}`)))) : '',
    h('nav', { class: 'crumbs', 'aria-label': 'Pasta' }, h('button', { type: 'button', class: 'link', onclick: () => go('') }, 'início'), crumbs.map((c, i) => [h('span', { 'aria-hidden': 'true' }, ' / '), i === crumbs.length - 1 ? h('b', {}, c) : h('button', { type: 'button', class: 'link', onclick: () => go(crumbs.slice(0, i + 1).join('/')) }, c)])),
    h(
      'table',
      { class: 'files', id: 'files' },
      h('thead', {}, h('tr', {}, h('th', { class: 'files__pick' }, h('span', { class: 'sr-only' }, 'Selecionar')), h('th', {}, 'Nome'), h('th', { class: 'n' }, 'Tamanho'), h('th', {}, 'Modificado'))),
      h(
        'tbody',
        {},
        data.folders.map((f) => h('tr', { class: 'is-folder' }, h('td', { class: 'files__pick' }, check(f.path)), h('td', {}, h('button', { type: 'button', class: 'link folder', onclick: () => go(f.path) }, h('span', { class: 'folder-icon', 'aria-hidden': 'true' }), f.name)), h('td', { class: 'n' }, size(f.size)), h('td', { class: 'small muted' }, `${f.files} arquivo(s)`))),
        data.files.map((f) => h('tr', {}, h('td', { class: 'files__pick' }, check(f.path)), h('td', {}, h('span', { class: 'mono' }, f.name), f.changed ? h('span', { class: `tag tag--${f.changed === 'novo' ? 'new' : 'mod'}` }, f.changed) : '', f.kept ? h('span', { class: 'tag tag--warn', title: 'Não deu para copiar a versão nova: ficou a anterior' }, 'anterior') : ''), h('td', { class: 'n' }, size(f.size)), h('td', { class: 'small muted' }, fullTime(f.mtime)))),
      ),
    ),
    h('div', { class: 'restore-bar' }, h('p', { class: 'small', id: 'selection' }), h('button', { type: 'button', class: 'btn', id: 'restore', onclick: () => restoreDialog(jobId, snap.id) })),
  );
  updateRestore();
}

function updateRestore() {
  const n = view.selected.size;
  $('#selection').textContent = n ? `${n} item(ns) selecionado(s)` : 'Nada selecionado: restaura a versão inteira.';
  $('#restore').textContent = n ? 'Restaurar selecionados…' : 'Restaurar tudo…';
}

async function verifySnapshot(jobId, snapId) {
  const btn = $('#verify');
  btn.disabled = true;
  btn.textContent = 'Conferindo…';
  try {
    const r = await post(`/api/jobs/${jobId}/snapshots/${snapId}/verify`);
    openDialog(
      h('h2', {}, r.ok ? 'Tudo íntegro' : 'Problemas encontrados'),
      h('p', { class: r.ok ? 'ok-text' : 'error' }, r.ok ? `Os ${r.checked.toLocaleString('pt-BR')} arquivos da versão batem com o SHA-256 gravado no backup.` : `${r.bad.length} de ${r.checked} arquivo(s) não batem com o original:`),
      r.bad.length ? h('ul', { class: 'bad-list', id: 'bad-list' }, r.bad.slice(0, 50).map((b) => h('li', {}, h('span', { class: 'mono' }, b.path), ` — ${b.reason}`))) : '',
      r.bad.length ? h('p', { class: 'small muted' }, 'Restaure esses arquivos de outra versão e confira o disco de destino (pode estar com defeito).') : '',
      h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn', onclick: closeDialog }, 'Fechar')),
    );
  } catch (error) {
    fail(error);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Conferir integridade';
  }
}

function restoreDialog(jobId, snapId) {
  const paths = [...view.selected];
  const input = h('input', { name: 'target', class: 'mono', spellcheck: 'false', placeholder: 'C:\\Users\\voce\\Desktop\\Restaurado' });
  const form = h(
    'form',
    {
      class: 'form',
      id: 'restore-form',
      onsubmit: async (e) => {
        e.preventDefault();
        const btn = $('button[type="submit"]', form);
        btn.disabled = true;
        try {
          const r = await post(`/api/jobs/${jobId}/snapshots/${snapId}/restore`, { paths, target: input.value });
          fill(
            $('#dialog'),
            h(
              'div',
              { class: 'dialog__body' },
              h('h2', {}, 'Restauração concluída'),
              h('p', { id: 'restore-result' }, `${r.restored.length} arquivo(s) restaurado(s) em `, h('span', { class: 'mono' }, r.target), '.'),
              r.skipped.length ? h('p', { class: 'small muted' }, `${r.skipped.length} já estavam iguais lá e foram pulados.`) : '',
              r.renamed.length ? h('div', {}, h('p', { class: 'small' }, `${r.renamed.length} já existiam com outro conteúdo e não foram sobrescritos; a versão do backup ficou ao lado:`), h('ul', { class: 'small mono' }, r.renamed.slice(0, 20).map((x) => h('li', {}, x.as)))) : '',
              r.failed.length ? h('ul', { class: 'error' }, r.failed.map((f) => h('li', {}, `${f.path}: ${f.reason}`))) : '',
              h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn', onclick: closeDialog }, 'Fechar')),
            ),
          );
        } catch (error) {
          btn.disabled = false;
          if (!showFieldErrors(form, error)) $('[data-error="form"]', form).textContent = errorText(error);
        }
      },
    },
    h('h2', {}, paths.length ? `Restaurar ${paths.length} item(ns)` : 'Restaurar a versão inteira'),
    h('p', { class: 'small muted' }, `Da versão de ${snapDate(snapId)}. Nada é sobrescrito: arquivo igual é pulado; diferente é salvo ao lado como "nome (restaurado ${snapId.slice(0, 10)})". Cada arquivo é conferido pelo SHA-256.`),
    paths.length ? h('ul', { class: 'small mono picked' }, paths.slice(0, 8).map((p) => h('li', {}, p)), paths.length > 8 ? h('li', {}, `…e mais ${paths.length - 8}`) : '') : '',
    h('label', { class: 'field' }, h('span', {}, 'Restaurar para'), h('div', { class: 'with-btn' }, input, h('button', { type: 'button', class: 'btn btn--ghost', onclick: async () => {
      const p = await pickFolder(input.value);
      if (p) input.value = p;
    } }, 'Escolher…')), h('small', { class: 'error', 'data-error': 'target' })),
    h('p', { class: 'error', 'data-error': 'form', role: 'alert' }),
    h('div', { class: 'dialog__actions' }, h('button', { type: 'button', class: 'btn btn--ghost', onclick: closeDialog }, 'Cancelar'), h('button', { type: 'submit', class: 'btn' }, 'Restaurar')),
  );
  openDialog(form);
  input.focus();
}

// ------------------------------------------------------------------ rotas
async function route() {
  clearTimeout(pollTimer);
  const hash = location.hash.slice(1) || '/';
  const main = $('#main');
  const m = /^\/trabalho\/([\w-]+)$/.exec(hash);
  document.body.dataset.state = 'loading';
  try {
    defaults ??= await get('/api/defaults');
    if (m) await showJob(main, m[1]);
    else await showList(main);
  } catch (error) {
    fill(main, h('div', { class: 'empty' }, h('p', { role: 'alert' }, errorText(error)), error instanceof ApiError && error.status === 404 ? h('a', { href: '#/' }, 'Voltar para a lista') : ''));
  }
  document.body.dataset.state = 'ready';
}
window.addEventListener('hashchange', () => {
  view.selected.clear();
  route();
});
route();
