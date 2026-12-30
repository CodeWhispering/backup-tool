/**
 * Painel do Arca em http://localhost:3023 (só nesta máquina) e agendador dos backups.
 * Variáveis: PORT, DATA_DIR (onde ficam os trabalhos e o estado; padrão ~/.arca).
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackupServer } from './app.js';
import { loadEnvFile } from './http.js';
import { createJobs } from './jobs.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await loadEnvFile(resolve(root, '.env'));
const port = Number(process.env.PORT || 3023);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error('PORT deve ser um número de 1 a 65535.');
  process.exit(1);
}
const jobs = createJobs(process.env.DATA_DIR ? { dataDir: resolve(process.env.DATA_DIR) } : {});
const dist = resolve(root, 'dist');
const server = createBackupServer({ jobs, staticDir: existsSync(dist) ? dist : null });

// Agendador: a cada minuto, roda os trabalhos cujo horário chegou. Se o computador estava
// desligado no horário, o backup sai assim que o painel abrir.
async function tick() {
  for (const job of await jobs.due()) {
    console.log(`Backup agendado: ${job.name}`);
    jobs.runNow(job.id, { wait: true }).then(
      (r) => console.log(`  ${job.name}: versão ${r.id} (${r.stats.files} arquivos, ${r.stats.added + r.stats.modified} novos/alterados${r.failed.length ? `, ${r.failed.length} com aviso` : ''})`),
      (e) => console.error(`  ${job.name}: ${e.message}`),
    );
  }
}
const timer = setInterval(() => tick().catch((e) => console.error(e)), 60_000);

// Sempre 127.0.0.1: o painel lê e restaura os seus arquivos e não deve ficar acessível pela rede.
server.listen(port, '127.0.0.1', () => {
  console.log(`Arca em http://localhost:${port}${existsSync(dist) ? '' : ' (rode npm run build para o painel; a API já responde)'}`);
  tick().catch((e) => console.error(e));
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    clearInterval(timer);
    server.close(() => process.exit(0));
  });
}
