// @vitest-environment jsdom
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnTestServer } from './helpers/spawn-server.js';

const nodeFetch = globalThis.fetch;
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
let server;
let home;

async function waitFor(check, { timeout = 6000, message = 'condição' } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const value = check();
      if (value) return value;
    } catch {
      // ainda não
    }
    if (Date.now() - start > timeout) throw new Error(`tempo esgotado esperando ${message}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
function text(s, root) {
  const el = typeof s === 'string' ? $(s, root) : s;
  if (!el) return undefined;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const out = [];
  while (walker.nextNode()) out.push(walker.currentNode.nodeValue);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}
const submit = (form) => form.dispatchEvent(new Event('submit', { cancelable: true }));
const ready = () => waitFor(() => document.body.dataset.state === 'ready', { message: 'página pronta' });
const button = (label, root = document) => $$('button', root).find((b) => b.textContent.trim() === label);
const hideToast = () => ($('#toast').hidden = true);
const toastText = (re) => waitFor(() => !$('#toast').hidden && (!re || re.test($('#toast').textContent)) && $('#toast').textContent, { message: 'aviso' });

beforeAll(async () => {
  server = await spawnTestServer(path.resolve(__dirname, 'helpers/test-server.mjs'));
  home = /HOME=(.+)/.exec(server.output)[1].trim();
  globalThis.fetch = (p, init) => nodeFetch(server.base + p, init);
  for (const proto of [HTMLDialogElement.prototype]) {
    proto.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    proto.close = function close() {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    };
  }
  window.confirm = vi.fn(() => true);
  document.documentElement.innerHTML = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  await import('../src/main.js');
  await ready();
});
afterAll(() => server?.stop());

describe('painel', () => {
  it('lista vazia com convite; formulário com erros por campo e escolha de pasta pelo navegador', async () => {
    expect(text('.empty h2')).toBe('Nenhum backup configurado');
    $('#new-job').click();
    const form = await waitFor(() => $('#job-form'), { message: 'formulário' });
    expect(form.elements.exclude.value.split('\n')).toContain('~$*');
    form.elements.name.value = 'Documentos';
    form.elements.source.value = path.join(home, 'Documentos');
    form.elements.dest.value = path.join(home, 'Documentos', 'Contratos');
    form.elements['policy.last'].value = '0';
    submit(form);
    await waitFor(() => text('[data-error="dest"]', form), { message: 'erro do destino' });
    expect(text('[data-error="dest"]', form)).toMatch(/não pode ficar dentro da pasta copiada/);
    expect(text('[data-error="policy.last"]', form)).toBe('Últimas versões: um número inteiro de 1 a 1.000.');
    // escolher o destino pelo navegador de pastas (diálogo próprio, por cima do formulário)
    button('Escolher…', $('[data-error="dest"]', form).parentElement).click();
    await waitFor(() => $('#picker[open] #browser'), { message: 'navegador de pastas' });
    expect($('#dialog').open).toBe(true); // o formulário continua aberto embaixo
    const start = text('#picker .path');
    expect(start).toBe(path.join(home, 'Documentos', 'Contratos'));
    button('↑ pasta de cima', $('#picker')).click();
    await waitFor(() => text('#picker .path') === path.join(home, 'Documentos'), { message: 'subiu' });
    button('↑ pasta de cima', $('#picker')).click();
    await waitFor(() => text('#picker .path') === home, { message: 'casa' });
    $$('#picker .browser__item').find((b) => b.textContent === 'HD externo').click();
    await waitFor(() => text('#picker .path') === path.join(home, 'HD externo'), { message: 'HD' });
    $('#use-folder').click();
    await waitFor(() => form.elements.dest.value === path.join(home, 'HD externo'), { message: 'destino escolhido' });
    form.elements['policy.last'].value = '5';
    form.elements.mode.value = 'manual';
    $$('input[name="mode"]', form).find((r) => r.value === 'manual').checked = true;
    hideToast();
    submit(form);
    expect(await toastText()).toBe('"Documentos" criado. Faça o primeiro backup quando quiser.');
    await waitFor(() => text('#job-name') === 'Documentos', { message: 'detalhe' });
    await ready();
    expect(text('main')).toContain('só manual');
    expect(text('#versions-title')).toBe('Versões (0)');
  });

  it('faz o backup com progresso e mostra a versão com as pastas e arquivos', async () => {
    hideToast();
    $('#run').click();
    expect(await toastText(/^"Documentos": versão pronta/)).toBe('"Documentos": versão pronta, 3 arquivo(s) novo(s) ou alterado(s).');
    await waitFor(() => $('#files'), { message: 'conteúdo da versão' });
    await ready();
    expect(text('#versions-title')).toBe('Versões (1)');
    expect(text('#versions .version')).toMatch(/3 arquivos .* primeira recente do dia da semana do mês/);
    expect($$('#files tbody tr').map((tr) => text(tr.cells[1]))).toEqual(['Contratos', 'Caixa.xlsx novo']); // o ~$ do Excel ficou de fora
    button('Contratos', $('#files')).click();
    await waitFor(() => text('.crumbs b') === 'Contratos', { message: 'entrou na pasta' });
    expect($$('#files tbody tr').map((tr) => text(tr.cells[1]))).toEqual(['Locação.pdf novo', 'Serviços.pdf novo']);
  });

  it('segunda versão só com o que mudou; conferir integridade', async () => {
    writeFileSync(path.join(home, 'Documentos', 'Caixa.xlsx'), 'caixa v2 com o fechamento');
    await new Promise((r) => setTimeout(r, 1100)); // versões têm o segundo no nome
    hideToast();
    $('#run').click();
    expect(await toastText(/^"Documentos": versão pronta/)).toBe('"Documentos": versão pronta, 1 arquivo(s) novo(s) ou alterado(s).');
    await waitFor(() => text('#versions-title') === 'Versões (2)', { message: 'segunda versão' });
    await ready();
    expect(text('#versions li:first-child')).toContain('+0 ~1 −0');
    $('#verify').click();
    await waitFor(() => $('#dialog[open] h2')?.textContent === 'Tudo íntegro', { message: 'conferência' });
    expect(text('#dialog p')).toBe('Os 3 arquivos da versão batem com o SHA-256 gravado no backup.');
    button('Fechar').click();
  });

  it('restaura selecionados de uma versão antiga sem sobrescrever o que existe', async () => {
    // abre a primeira versão (a mais antiga) e seleciona a planilha
    const oldest = text('.version__date', $$('#versions .version').at(-1));
    $$('#versions .version').at(-1).click();
    // a versão abre na pasta inicial (a tela anterior estava dentro de Contratos)
    const row = await waitFor(() => $$('#versions .version').at(-1).classList.contains('is-current') && text('#snapshot h2') === `Versão de ${oldest}` && !$('.crumbs b') && $$('#files tbody tr').find((tr) => text(tr.cells[1]).startsWith('Caixa.xlsx')), { message: 'versão antiga na pasta inicial' });
    $('input', row).click();
    expect(text('#selection')).toBe('1 item(ns) selecionado(s)');
    $('#restore').click();
    const form = await waitFor(() => $('#restore-form'), { message: 'restaurar' });
    form.elements.target.value = path.join(home, 'Documentos');
    submit(form);
    await waitFor(() => $('#restore-result'), { message: 'restaurado' });
    expect(text('#dialog')).toContain('1 já existiam com outro conteúdo e não foram sobrescritos');
    expect(readFileSync(path.join(home, 'Documentos', 'Caixa.xlsx'), 'utf8')).toBe('caixa v2 com o fechamento');
    expect(text('#dialog')).toMatch(/Caixa \(restaurado \d{4}-\d{2}-\d{2}\)\.xlsx/);
    button('Fechar').click();
  });

  it('lista com o resultado; remover o trabalho mantém as cópias', async () => {
    location.hash = '#/';
    await waitFor(() => $('#jobs'), { message: 'lista' });
    expect(text('#jobs .job')).toMatch(/Documentos .* Concluído último /);
    location.hash = `#/trabalho/${$('#jobs .job').dataset.id}`;
    await waitFor(() => $('#remove'), { message: 'detalhe' });
    await ready();
    hideToast();
    $('#remove').click();
    expect(await toastText()).toBe('Trabalho removido (as cópias continuam no destino).');
    expect((await import('node:fs')).readdirSync(path.join(home, 'HD externo', 'documentos'))).toHaveLength(2);
  });
});
