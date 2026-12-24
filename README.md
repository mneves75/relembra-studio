# Relembra Studio (`v0.12.0`)

Hub local-first clean-room MIT de conhecimento e pesquisa multi-modal para agentes de IA, construído sobre [`relembra`](https://github.com/mneves75/relembra) (`relembra@1.0.0-beta.22`) sem outras dependências externas de runtime.

Interface web (`src/ui/`), manual (`/manual.html`) e guia público (`site/`) funcionam em **português (`pt-BR`) e inglês (`en-US`)**, com detecção automática do idioma do navegador/SO (`?lang=` → `localStorage` → `navigator.languages`) e seletor `PT`/`EN`. No console em inglês, os textos montados depois da carga, como avisos e linhas de tabela, continuam em português.

A visão geral mostra as seis capturas mais recentes e os totais da janela de até 100 registros. Os detalhes continuam disponíveis na aba Captura. Veja as [medições em rede lenta](docs/performance.md), os [modelos formais em TLA+/EveryState](docs/formal/README.md) e as [propriedades de regressão](docs/bug-properties.md).

## Arquitetura em 3 camadas

1. **Camada 1 — Fontes brutas, snapshots e evidências imutáveis (`src/db/schema.sql`):** artigos web, links, PDFs/arXiv, vídeos (`yt-dlp` + transcrição/keyframes), repositórios GitHub (`commit_sha`, árvore de símbolos/docs e classificação SPDX por revisão) e notas de agentes, com snapshots em cofre privado AES-256-GCM (`~/.relembra-studio/vault`).
2. **Camada 2 — Busca, dossiês e comparações.** O índice FTS5 guarda os termos dos trechos. O cálculo de relevância considera apenas fontes visíveis no escopo e na política de licença do leitor. Dossiês e matrizes indicam quando a evidência citada mudou.
3. **Camada 3 — Memória curada no `relembra`:** promoção explícita de fatos candidatos (`kb_promote_candidate`) reservada ao proprietário humano, coexistindo no mesmo arquivo SQLite (`PRAGMA foreign_keys = ON`, `recursive_triggers = ON`, `journal_mode = WAL`, `synchronous = FULL`, `secure_delete = ON`).

## Quickstart local

```sh
git clone https://github.com/mneves75/relembra-studio.git
cd relembra-studio
bun install
bun run build
node dist/cli/main.js --version
```

Use `--version` ou `-v` para conferir a versão instalada sem abrir o banco ou criar o cofre. Por exemplo, esta versão imprime `0.12.0`.

Conectar diretamente ao banco atual do `relembra` (`~/.relembra/relembra.db`) mantendo o cofre de snapshots separado em `~/.relembra-studio/vault`, e abrir o Google Chrome autenticado via código descartável de 60 s sem imprimir tokens em stdout:

```sh
env -u NODE_OPTIONS node dist/cli/main.js serve --use-relembra --port 4318 --open --browser chrome
```

> **Uso break-glass local:** passe `--print-token` apenas em terminal interativo pessoal para obter credenciais MCP/Bearer manualmente (nunca redirecione a saída para arquivos de log).

Ou inicializar/servir um banco dedicado isolado (`~/.relembra-studio/studio.db`):

```sh
env -u NODE_OPTIONS node dist/cli/main.js init
env -u NODE_OPTIONS node dist/cli/main.js serve --port 4318 --open
```

## Principais comandos CLI

Clientes MCP com suporte a prompts podem usar `kb_evaluate` para avaliar até cinco
fontes recentes às quais têm acesso. O modelo cria perguntas, compara os resultados
com os trechos de referência e informa onde faltou evidência. É uma autoavaliação
da amostra, sem inserir artigos de teste na biblioteca.

- `relembra-studio init [--db path | --use-relembra] [--vault dir]` — inicializa schema 4 e cofre privado (`0700`).
- `relembra-studio serve [--port 4318] [--use-relembra] [--open [--browser chrome]] [--token tok] [--agent-token tok]` — sobe UI Web + SSE + Streamable HTTP `/mcp` estritamente em `127.0.0.1` com separação entre `ownerToken` e `mcpAgentToken` e códigos one-shot em `GET /auth/launch`. O manual do usuário fica em `/manual.html`, com link na própria interface. A página pública estática explicando o fluxo de segundo cérebro fica em [`site/index.html`](./site/index.html) (`bun run build:site` / `bun run measure:site`).
- `relembra-studio mcp [--scope research/global] [--use-relembra | --owner]` — transporte MCP `2026-07-28` em `stdio` (16 ferramentas: `wake`, `find`, `brief`, `note`, `retract`, `supersede` + `kb_ingest`, `kb_status`, `kb_search`, `kb_brief`, `kb_zoom`, `kb_compare`, `kb_dossier`, `kb_refresh`, `kb_promote_candidate`, `kb_doc`).
- `relembra-studio add [--url u | --text t | --file f] [--path docPath] [--expected-rev n] [--draft] --why "<motivo >= 12 chars>"` — captura manual local (ou revisão/rascunho de documento vivo).
- `relembra-studio doc <list|put|history|diff|propose|drafts|publish|discard|rollback> ...` — documentos vivos versionados por caminho (`doc:<path>`), diff unificado, rascunhos revisáveis pelo dono e rollback para frente ([`docs/living-documents.md`](docs/living-documents.md)).
- `relembra-studio export --out <dir> [--scope nome]` — exportação portátil em Markdown puro + `manifest.json` (apenas CLI, sem symlinks, à prova de colisões, diretórios `0700` e arquivos `0600`, registrando auditoria `export` por escopo).
- `relembra-studio import-dir <dir> --scope nome --why "<motivo >= 12 chars>" [--prefix p] [--dry-run]` — importação idempotente de `.md`/`.txt` por SHA-256 pós-redação (apenas CLI).
- `relembra-studio supersede <memoryId> "<novoTexto>" [--pinned]` — substitui uma memória curta da Camada 3 no `relembra`.
- `relembra-studio search <consulta> [--scope nome | --git-scope]` — pesquisa no escopo escolhido. Sem uma dessas opções, pesquisa em todos os escopos do dono.
- `relembra-studio brief <tema> [--scope nome | --git-scope] [--budget 9500]` — aplica o mesmo filtro e reúne evidências com citações. Cada revisão de um repositório cita o commit da captura.
- `relembra-studio refresh <artifactId>` — verifica upstream por `ETag` ou `git ls-remote` via proxy anti-SSRF.
- `relembra-studio purge <artifactId> [--confirm TOKEN_16_HEX]` — apaga artefato nas 4 etapas (inclui redação no `relembra`, limpeza de dossiês derivados, shred pós-commit de envelopes AES-256-GCM, `VACUUM` e `wal_checkpoint(TRUNCATE)` após o ledger).
- `relembra-studio erasures export --out <arquivo>` e `erasures replay --file <arquivo> --vault <cofre> --confirm REPLAY` — preservam apagamentos ao restaurar um backup.
- `relembra-studio doctor [--use-relembra | --db ...]` — valida integridade SQLite, índices FTS5 e PRAGMAs obrigatórios.
- `relembra-studio mcp-config [--port 4318]` — gera snippets JSON para clientes MCP (`stdio` e HTTP usando `<COLE_SEU_MCP_AGENT_TOKEN>`).
- `relembra-studio org …` — Modo Empresa: pessoas, times, concessões por escopo e tokens individuais (abaixo).

Se a verificação de integridade falhar, `init` e `doctor` devolvem `ok: false` e código de saída 1.

### Repetir uma captura

Em `add`, use o mesmo `--op-id` e os mesmos dados para consultar uma operação após uma interrupção.
O Studio guarda uma impressão SHA-256 da solicitação em `ingest_job.request_hash`. Se mudar o escopo
ou o conteúdo, escolha outro identificador. A primeira abertura de um banco anterior acrescenta a coluna.
Operações antigas continuam disponíveis para consulta. Como não têm essa impressão, uma tentativa
de repeti-las retorna conflito. Confira se a captura já existe antes de iniciar outra.

## Continuidade entre agentes

Use `relembra handoff save` no início da tarefa e antes de etapas longas. Na mesma pasta e
branch, o próximo agente consulta `relembra handoff resume`, confere o Git e assume com
`relembra handoff take --rev <revisão> --agent codex`. Ao concluir, usa `relembra handoff done`
com a revisão mais recente. A CLI do Relembra oferece essas ações também via MCP local.
O Studio não precisa estar em execução. Os checkpoints ficam fora do índice de conhecimento.

Para guardar material de referência durável, `--git-scope` em `add`, `search`, `brief`, `mcp` e
`mcp-config` usa a identificação Git de `~/.local/bin/relembra mcp-config --json`. A CLI do Relembra é necessária apenas para essa opção. O servidor stdio recebe
somente o escopo desse projeto. Inicie-o dentro do repositório. A configuração gerada recalcula
o escopo a cada início. A opção recusa `--scope`, `--owner` e diretórios sem repositório.
Quando o Relembra usa um escopo manual, informe o mesmo nome com `--scope` no Studio.

## Modo Empresa

Um cérebro para a empresa inteira, com acesso por pessoa. Cada pessoa recebe um token próprio (`rsm_…`) e enxerga apenas os escopos concedidos a ela ou aos times dela; o dono administra pela CLI. Guia completo em [`docs/company-mode.md`](./docs/company-mode.md).

```sh
relembra-studio org member import --csv pessoas.csv            # email,name,teams
relembra-studio org grant --team unidade-poa --scope empresa/unidade-poa --access write
relembra-studio org token issue --member ana@empresa.com       # mostrado uma única vez
relembra-studio org member disable ana@empresa.com             # vale na próxima chamada
relembra-studio serve --port 4318 --public-origin https://brain.empresa.com
```

- Membros não são donos de escopo algum: políticas, purga, promoção para a Camada 3 continuam exclusivos do dono, e a auditoria mostra a cada membro só as próprias leituras.
- O token de membro é resolvido no banco a cada requisição. Desligar uma pessoa ou revogar uma concessão vale na chamada seguinte, encerra ou estreita os streams abertos, inclusive quando a CLI roda em outro processo.
- `--public-origin` atende membros atrás de um proxy TLS sem tirar o servidor de `127.0.0.1`; tokens de dono e de agente local e os códigos de `/auth/launch` só funcionam em loopback. A interface web e o manual também ficam só em loopback, a menos que o `serve` suba com `--public-ui` (opcional, exige `--public-origin`): aí membros usam a mesma interface, que se adapta ao papel de cada um.
- Verificado com 3.000 pessoas em 60 unidades por HTTP real: 0 vazamentos entre unidades em 3.000 buscas e 300 buscas MCP, e 300 desligamentos negados na chamada seguinte ([`docs/evidence/company-scale-3000.json`](./docs/evidence/company-scale-3000.json)).
- Fora desta versão: SSO/OIDC/SCIM, conectores que espelham permissões de Drive/Slack/Notion, administração delegada e alta disponibilidade.

## Modelo de segurança e backup

- **Anti-SSRF e DNS Rebinding:** `resolveAndPinFetch` e o proxy local `startSsrfPinningProxy` (usado por `git` e `yt-dlp`) bloqueiam loopback, RFC1918, Tailscale CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), IPv4-mapped/translated, NAT64 e redirecionamentos não-públicos.
- **CVE-2025-66414 & Auth:** `validateHostAndOrigin` exige `Host`/`Origin` com porta exata em `127.0.0.1`/`localhost`; `GET /auth/launch` aceita apenas código CSPRNG de uso único (TTL 60 s) e redireciona com `Referrer-Policy: no-referrer`; tokens de agente são bloqueados para aprovação no `relembra` e purga.
- **CaMeL, SPDX & SQLite PRAGMAs:** saídas MCP aplicam escape XML unificado (`escapeCaMeLValue`) em conteúdo estruturado e texto plano; `PERMISSIVE_SPDX_ALLOWLIST` valida toda a expressão SPDX antes do ranking `OR` e falha fechado em `"unknown"`; a conexão SQLite do Studio (`StudioDatabase.db`) impõe todos os 5 PRAGMAs (`foreign_keys`, `recursive_triggers`, `WAL`, `synchronous=FULL`, `secure_delete`), enquanto o handle auxiliar Layer 3 (`relembra@1.0.0-beta.22`) opera sobre tabelas sem triggers com `foreign_keys`, `WAL`, `synchronous=FULL` e `secure_delete`.
- **Modelo completo de segurança, privacidade e resposta a incidentes:** consulte [SECURITY.md](./SECURITY.md) (inventário de dependências/binários locais, retenção/backup cifrado em disco, rotação de tokens CSPRNG e contato de divulgação).
- **Backup e restauração do `relembra.db`:**

```sh
sqlite3 ~/.relembra/relembra.db ".backup '~/.relembra-studio/backups/relembra-pre-studio.db'" && chmod 0600 ~/.relembra-studio/backups/relembra-pre-studio.db
```

### Como manter os apagamentos depois de restaurar um backup

Ao migrar do esquema 3.1, o Studio guarda uma cópia privada ao lado do banco
com o sufixo `.schema-3.1.bak`. A primeira purga remove essa cópia.
Antes de substituir o banco, pare o servidor e os demais processos que gravam nele.
Exporte os apagamentos da biblioteca mais recente para um arquivo novo e privado.

```sh
relembra-studio erasures export --db atual.db --vault cofre-atual --out apagamentos.json
relembra-studio erasures replay --db restaurado.db --vault cofre-restaurado --file apagamentos.json --confirm REPLAY
relembra-studio doctor --db restaurado.db --vault cofre-restaurado
```

Use somente um arquivo confiável da mesma biblioteca. Ele contém identificadores e
chaves de fontes, e a CLI valida o formato sem autenticar a origem. Confira os caminhos
antes de confirmar. O comando apaga dados e retoma purgas pendentes. Se houver falha ou
`remainingPartial` for maior que zero, mantenha o servidor parado, corrija a causa e repita.
Uma segunda execução com o mesmo arquivo não deve adotar novos apagamentos.

Informe o cofre restaurado por `--vault` ou `RELEMBRA_STUDIO_VAULT`. A CLI exige
um diretório existente, mas não consegue provar que ele pertence ao banco. Confira
o par antes de prosseguir. `skippedAbsentScope` conta registros de escopos ausentes
do backup. Esses registros ficam de fora, inclusive seus arquivos de cofre.
Se o número for inesperado, verifique se o banco e o cofre vieram do mesmo backup.

## Desempenho e recuperação

O console carrega os dados da aba visível e dos contadores compartilhados. Usa
`/api/events?view=signals` para receber avisos de mudança. A rota sem esse parâmetro
continua enviando eventos completos. Se a conexão cair, a página reconecta sozinha e lê só o
que perdeu. Para o dono conectado, Visão geral, Captura e
Dossiês reabrem sem nova requisição quando nada mudou. O servidor entrega apenas a
interface de `dist/ui` e a mantém em memória: depois de editar `src/ui`, rode o build e
reinicie. `bun run dev` faz o build antes de iniciar.

Uma decisão concorrente ou já concluída devolve HTTP 409. Se uma promoção foi
interrompida, pare os demais processos que escrevem no banco antes de seguir o
[procedimento de recuperação](docs/formal/README.md#recover-an-interrupted-fact-review).
O endpoint de retomada também retoma apagamentos pendentes.

## Verificações

```sh
env -u NODE_OPTIONS bun run build
env -u NODE_OPTIONS bun run typecheck
env -u NODE_OPTIONS bun run lint
env -u NODE_OPTIONS bun run test
env -u NODE_OPTIONS bun run test:node
env -u NODE_OPTIONS bun run measure:ui 3
env -u NODE_OPTIONS bun run measure:site
gitleaks git --redact --log-opts=HEAD .
```

O teste de interface requer Google Chrome instalado. Usa dados sintéticos em um banco
temporário. Consulte as [medições de rede e estabilidade visual](docs/performance.md).
