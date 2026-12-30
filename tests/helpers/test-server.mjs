/**
 * Sobe o Arca real para os testes de interface: uma casa temporária com a pasta "Documentos"
 * (alguns arquivos) e um "HD externo" vazio. Imprime HOME= e PORT=.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackupServer } from '../../server/app.js';
import { createJobs } from '../../server/jobs.js';

const home = mkdtempSync(join(tmpdir(), 'arca-ui-'));
const docs = join(home, 'Documentos');
mkdirSync(join(docs, 'Contratos'), { recursive: true });
mkdirSync(join(home, 'HD externo'));
writeFileSync(join(docs, 'Contratos', 'Locação.pdf'), 'contrato de locação');
writeFileSync(join(docs, 'Contratos', 'Serviços.pdf'), 'contrato de serviços');
writeFileSync(join(docs, 'Caixa.xlsx'), 'caixa v1');
writeFileSync(join(docs, '~$Caixa.xlsx'), 'trava do excel');

const jobs = createJobs({ dataDir: join(home, '.arca') });
const server = createBackupServer({ jobs, home });
server.listen(0, '127.0.0.1', () => console.log(`HOME=${home}\nPORT=${server.address().port}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
