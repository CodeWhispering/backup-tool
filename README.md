![Arca — backups com versões](.github/banner.png)

# Arca — backups com versões

[![Testes](https://github.com/CodeWhispering/backup-tool/actions/workflows/testes.yml/badge.svg)](https://github.com/CodeWhispering/backup-tool/actions/workflows/testes.yml)

Copia pastas importantes (os documentos da empresa, as fotos da família) para outro disco e **guarda as versões anteriores**. Cada versão é uma pasta comum, com a data no nome, que dá para abrir no Explorer. Mesmo assim, o Arca só copia o que mudou: o resto vira *hard link* e não ocupa espaço de novo.

Ele confere cada arquivo pelo SHA-256, restaura sem sobrescrever nada, apaga as versões velhas por uma política de dia/semana/mês e roda no horário marcado.

Funciona pela linha de comando (bom para o Agendador de Tarefas do Windows) e por um painel no navegador, que roda só no seu computador. É feito em Node.js, sem dependências de produção.

![Arca — versões de um backup, navegando por uma delas para restaurar arquivos](screenshots/desktop.png)

## Como as cópias ficam no disco

```
E:\Backups\escritorio-silva\
├── 2026-12-08_19-30-00\
│   ├── dados\            ← os arquivos, do jeito que estavam (abre no Explorer)
│   └── arca.json         ← a lista: tamanho, data e SHA-256 de cada arquivo
├── 2026-12-09_19-30-00\
│   ├── dados\
│   └── arca.json
└── .arca-trava           ← só enquanto um backup roda
```

Mesmo sem o Arca instalado, dá para recuperar um arquivo copiando de `dados\`. Uma versão que não mudou quase nada ocupa quase nada.

## O que ele garante

| Regra | Como funciona |
|---|---|
| **Só copia o que mudou** | Compara tamanho e data com a versão anterior. O que não mudou vira *hard link* para o mesmo arquivo: cada versão está completa, mas o espaço é compartilhado, e apagar uma versão não estraga as outras |
| **Pendrive FAT32/exFAT** | Se o destino não aceita *hard link*, o Arca percebe, copia tudo e avisa que aquela versão ocupa o espaço inteiro |
| **Backup interrompido não parece completo** | A versão é montada em `….em-andamento` e só ganha o nome final no fim. Versões interrompidas há mais de um dia são apagadas na limpeza |
| **Arquivo aberto no Excel** | Se o arquivo não pode ser lido, a versão nova fica com a **cópia anterior** dele e avisa. O backup não para e o arquivo não some da versão |
| **Arquivo mudou durante a cópia** | Ele é conferido antes e depois de copiar; se mudou, fica a cópia anterior e sai um aviso |
| **Disco cheio** | A versão incompleta é descartada e a mensagem diz o que fazer |
| **Um backup por vez** | Uma trava no destino impede que o painel e a linha de comando rodem o mesmo trabalho juntos. Trava abandonada (processo morto ou mais de 12 h) é retirada |
| **Conferir integridade** | Recalcula o SHA-256 de cada arquivo da versão e compara com a lista. Acha arquivo corrompido (disco com defeito) ou apagado |
| **Restaurar sem sobrescrever** | Arquivo igual é pulado. Diferente é salvo ao lado como `nome (restaurado 2026-12-09).ext`. Cada arquivo restaurado é conferido pelo SHA-256 |
| **Origem e destino** | O destino não pode ficar dentro da pasta copiada (o backup copiaria a si mesmo), nem o contrário |
| **Retenção avô-pai-filho** | Guarda as N mais recentes, mais uma por dia, por semana e por mês durante o tempo escolhido. O painel mostra o motivo de cada versão ficar ("recente", "do dia", "da semana", "do mês") |
| **Horário perdido** | Se o computador estava desligado na hora do backup diário, ele roda assim que o painel abrir |

Por padrão ficam de fora: `~$*` (o arquivo de trava do Office), `*.tmp`, downloads pela metade, `Thumbs.db`, `desktop.ini`, `node_modules`, a Lixeira e atalhos (*links*). A lista é editável.

## Painel

> **No Windows:** dois cliques em `iniciar.bat` instalam as dependências (só na primeira vez) e abrem o projeto.

```bash
npm install
npm run build
npm start        # http://localhost:3023
```

- **Trabalhos**: cada um tem origem, destino, padrões para pular, quantas versões guardar e quando rodar (todo dia às HH:MM, a cada N horas ou só manual). As pastas são escolhidas por um navegador de pastas com atalhos para os discos (`D:`, `E:` no Windows; `/media` e `/Volumes` no Linux e macOS).
- **Fazer backup agora**, com barra de progresso (arquivos e bytes) e o resumo no fim.
- **Versões**: data, arquivos, tamanho, o que mudou desde a anterior (`+novos ~alterados −apagados`), avisos e motivo da retenção.
- **Navegar** por uma versão (pastas, arquivos novos ou alterados marcados), **selecionar** e **restaurar** para qualquer pasta.
- **Conferir integridade** de uma versão.

O painel **escuta só em 127.0.0.1**. A API recusa pedidos sem o cabeçalho `X-Arca` e com `Host` que não seja local, para que um site aberto no navegador não consiga ler nem restaurar seus arquivos.

Para desenvolver: `npm run dev` (API em :3023 e Vite em :5173).

## Linha de comando

```bash
npm run arca -- criar "Documentos" "C:\Users\voce\Documents" "E:\Backups" --pular "node_modules"
npm run arca -- rodar "Documentos"
npm run arca -- rodar --todos
npm run arca -- versoes "Documentos"
npm run arca -- conferir "Documentos"                 # a versão mais nova
npm run arca -- restaurar "Documentos" ultima "C:\Users\voce\Desktop\Recuperado" "Financeiro/Caixa.xlsx"
```

| Comando | O que faz |
|---|---|
| `trabalhos` | Lista os trabalhos com o resultado do último backup e o próximo horário |
| `criar <nome> <origem> <destino>` | Cria um trabalho (`--pular`, `--diario 19:30`, `--a-cada 6`) |
| `rodar <trabalho> \| --todos` | Faz o backup e limpa as versões que a política não guarda |
| `versoes <trabalho>` | Versões guardadas |
| `conferir <trabalho> [versão]` | Confere o SHA-256 de cada arquivo |
| `restaurar <trabalho> <versão\|ultima> <pasta> [caminho…]` | Restaura tudo ou só os caminhos dados |
| `painel` | Abre o painel |

Códigos de saída: 0 (ok), 3 (versão com avisos), 1 (erro), 2 (uso errado). `NO_COLOR=1` desliga as cores.

**Agendar no Windows sem deixar o painel aberto:** no Agendador de Tarefas, crie uma tarefa básica com o programa `node` e os argumentos `"C:\caminho\backup-tool\bin\arca.js" rodar --todos`.

## Configuração

Os trabalhos e o resultado da última execução ficam em `~/.arca` (dá para mudar com `DATA_DIR`). As cópias ficam só no destino de cada trabalho. Tirar um trabalho da lista **não apaga** as cópias. Veja `.env.example`.

## Tecnologias

- **Node.js 20+**: `node:fs` (`link`, `copyFile` por stream com SHA-256, `rename` atômico), `node:crypto`, `node:http`. Não há dependências de produção.
- Regras puras e testadas à parte: `server/shared/retention.js` (política avô-pai-filho e semana ISO) e `server/shared/patterns.js` (o que pular).
- Painel em JavaScript sem framework, com **Vite**. Fontes Figtree e Spline Sans Mono (Fontsource).
- **Vitest** + **jsdom** nos testes.

## Estrutura

```
backup-tool/
├── bin/arca.js            # Linha de comando
├── server/
│   ├── engine.js          # Backup incremental, versões, conferir, restaurar, limpar, trava
│   ├── jobs.js            # Trabalhos, agendamento, progresso, estado
│   ├── shared/            # retention.js · patterns.js (puros)
│   ├── app.js             # API local protegida (Host e X-Arca), navegador de pastas
│   └── index.js · http.js
├── src/                   # Painel: main.js, style.css, lib/
└── tests/
```

## Testes

```bash
npm test
```

29 testes:

- **Regras**:
  - nome das versões e semana ISO;
  - **retenção avô-pai-filho** com 140 versões (incompletas não contam e não são apagadas);
  - padrões por nome e por caminho.
- **Disco de verdade** (pastas temporárias):
  - origem e destino um dentro do outro;
  - **primeira versão e a segunda só com o que mudou (o arquivo igual é o mesmo inode)**, com a versão antiga intacta;
  - comparar e navegar;
  - **destino sem hard link**;
  - **arquivo em uso: fica a cópia anterior**;
  - **conferir acha arquivo corrompido e apagado**;
  - restaurar sem sobrescrever e recusar cópia corrompida;
  - **limpar versões sem estragar as que ficam**;
  - versões interrompidas;
  - **trava contra dois backups ao mesmo tempo**;
  - atalhos.
- **Agendamento**: diário, horário perdido, intervalo, manual.
- **API e linha de comando**:
  - **proteção contra outros sites e DNS rebinding**;
  - validação por campo;
  - backup pelo painel com progresso;
  - versões, navegar, conferir e restaurar;
  - nome bloqueado quando já há versões;
  - CLI completa;
  - o comando de verdade em processo separado.
- **Painel (jsdom)** contra o servidor real:
  - formulário com erros;
  - **escolher pasta num segundo diálogo sem perder o formulário**;
  - backup com aviso de conclusão;
  - versão nova só com o que mudou;
  - conferir;
  - **restaurar de uma versão antiga sem sobrescrever**;
  - remover mantendo as cópias.
- **Infraestrutura HTTP** compartilhada.

## Capturas de tela

As capturas usam um escritório fictício numa pasta temporária. O histórico foi feito com backups **de verdade**, um por dia na última semana (relógio adiantado), mudando arquivos entre um e outro. No último, a planilha do caixa "está aberta no Excel" e a versão sai com aviso.

| Trabalhos | Restauração | Formulário com erro | Celular |
|---|---|---|---|
| ![Lista de backups](screenshots/list.png) | ![Restaurado](screenshots/restore.png) | ![Destino dentro da origem](screenshots/form.png) | ![Lista no celular](screenshots/mobile.png) |

## Licença

MIT
