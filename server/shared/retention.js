/**
 * Quais versões (cópias) guardar, no esquema "avô-pai-filho": as N mais recentes, mais uma por
 * dia, por semana e por mês durante um tempo. Código puro: recebe a lista e devolve o que fica
 * e o que pode ser apagado, com o motivo de cada versão ficar.
 */

export const DEFAULT_POLICY = { last: 7, daily: 14, weekly: 8, monthly: 12 };

const pad = (n) => String(n).padStart(2, '0');

/** Nome da versão a partir da data local: "2026-12-09_19-30-05" (ordena certo como texto). */
export function snapshotId(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/** O contrário: "2026-12-09_19-30-05" → Date local (ou null se não for um nome de versão). */
export function parseSnapshotId(id) {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})$/.exec(id);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  return date.getMonth() === mo - 1 ? date : null;
}

/** Semana ISO ("2026-S50"), para guardar uma versão por semana. */
export function isoWeek(date) {
  const t = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-S${pad(Math.ceil(((t - start) / 86_400_000 + 1) / 7))}`;
}

export function normalizePolicy(input = {}) {
  const errors = {};
  const out = {};
  const limits = { last: [1, 1000, 'Últimas versões'], daily: [0, 3650, 'Uma por dia'], weekly: [0, 520, 'Uma por semana'], monthly: [0, 240, 'Uma por mês'] };
  for (const [k, [min, max, label]] of Object.entries(limits)) {
    const v = input[k] ?? DEFAULT_POLICY[k];
    const n = Number(v);
    if (v === '' || !Number.isInteger(n) || n < min || n > max) errors[k] = `${label}: um número inteiro de ${min} a ${max.toLocaleString('pt-BR')}.`;
    else out[k] = n;
  }
  return { policy: out, errors };
}

/**
 * @param {Array<{ id: string, complete: boolean }>} snapshots versões existentes
 * @param {{ last: number, daily: number, weekly: number, monthly: number }} policy
 * @returns {{ keep: Map<string, string[]>, remove: string[] }} motivos de cada versão que fica
 */
export function plan(snapshots, policy = DEFAULT_POLICY) {
  const complete = snapshots
    .filter((s) => s.complete && parseSnapshotId(s.id))
    .map((s) => ({ ...s, date: parseSnapshotId(s.id) }))
    .sort((a, b) => b.id.localeCompare(a.id));
  const keep = new Map();
  const mark = (id, why) => {
    if (!keep.has(id)) keep.set(id, []);
    keep.get(id).push(why);
  };
  complete.slice(0, policy.last).forEach((s) => mark(s.id, 'recente'));
  const buckets = [
    ['daily', 'do dia', (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`],
    ['weekly', 'da semana', isoWeek],
    ['monthly', 'do mês', (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`],
  ];
  for (const [key, why, bucketOf] of buckets) {
    const seen = new Set();
    for (const s of complete) {
      if (seen.size >= policy[key]) break;
      const b = bucketOf(s.date);
      if (seen.has(b)) continue;
      seen.add(b); // a mais nova de cada dia/semana/mês
      mark(s.id, why);
    }
  }
  // versões incompletas (backup interrompido) nunca são contadas, mas também não são apagadas aqui
  const remove = complete.filter((s) => !keep.has(s.id)).map((s) => s.id);
  return { keep, remove };
}
