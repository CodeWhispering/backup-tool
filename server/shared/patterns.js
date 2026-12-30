/**
 * O que não entra no backup. Padrão sem "/" vale para o nome de qualquer arquivo ou pasta
 * ("node_modules", "*.tmp", "~$*"); com "/" vale para o caminho a partir da pasta de origem
 * ("Fotos/rascunhos", "Projetos/**\/dist"). Sem diferenciar maiúsculas (como o Windows).
 */

export const DEFAULT_EXCLUDE = ['~$*', '*.tmp', '*.crdownload', '*.part', 'Thumbs.db', 'desktop.ini', '.DS_Store', 'node_modules', '$RECYCLE.BIN', 'System Volume Information'];

function toRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i += 1;
      if (pattern[i + 1] === '/') i += 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** Confere a lista: padrões vazios saem, caminhos absolutos e ".." são recusados. */
export function normalizePatterns(list) {
  const out = [];
  const errors = [];
  for (const raw of Array.isArray(list) ? list : String(list ?? '').split(/\r?\n/)) {
    const p = String(raw).trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!p) continue;
    if (/^([a-z]:)?\//i.test(p) || p.split('/').includes('..')) errors.push(`"${raw}": use um nome ou um caminho a partir da pasta de origem (sem C:\\ e sem "..").`);
    else if (p.length > 200) errors.push(`"${p.slice(0, 30)}…": padrão longo demais.`);
    else out.push(p);
  }
  return { patterns: [...new Set(out)].slice(0, 200), errors };
}

/** Função que diz se o caminho relativo ("Projetos/site/node_modules") fica de fora. */
export function compileExclude(patterns = []) {
  const byName = [];
  const byPath = [];
  for (const p of patterns) (p.includes('/') ? byPath : byName).push(toRegExp(p));
  return (relPath) => {
    const name = relPath.slice(relPath.lastIndexOf('/') + 1);
    return byName.some((re) => re.test(name)) || byPath.some((re) => re.test(relPath));
  };
}
