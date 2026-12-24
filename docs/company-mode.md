# Modo Empresa

Um único cérebro para a empresa inteira: cada pessoa entra com o próprio token e enxerga só os escopos concedidos a ela ou aos times dela. O dono continua sendo um só e administra tudo pela CLI, na máquina onde o Studio roda.

## Conceitos

| Conceito | O que é |
|---|---|
| Pessoa | E-mail e nome. Está ativa ou desligada. |
| Time | Um `slug` (`unidade-poa`, `financeiro`) que agrupa pessoas. |
| Concessão | Liga um time ou uma pessoa a **um escopo exato** com acesso `read` ou `write`. `write` inclui `read`. Não há curingas. |
| Token | `rsm_…`, individual, revogável e com expiração automática (padrão: `90` dias absolutos via `--ttl-days` e `30` dias por inatividade via `--idle-days`, máx. `365`). Tipo `agent` (padrão, para Claude, ChatGPT, Codex e outros clientes MCP) ou `human`. O banco guarda só o hash SHA-256; o token aparece uma única vez, na emissão. |

## O que um membro pode fazer

| Ação | Regra |
|---|---|
| Buscar, pedir brief, abrir trecho, listar artefatos, dossiês e matrizes | Escopos com `read` ou `write` |
| Ingerir conteúdo, anotar, compilar dossiê ou matriz, propor fato candidato | Escopos com `write` |
| Ver a trilha de auditoria | Só as próprias leituras |
| Mudar política de escopo, purgar, aprovar ou rejeitar fato para a Camada 3, retratar memória da Camada 3, rodar `eval`, fixar nota | Nunca. Continuam exclusivos do dono |
| Importar arquivo do disco do servidor | Ninguém pelo `serve`: ele não habilita diretório de importação para requisições HTTP |

Um membro não é dono de escopo algum (`owned`, `promotable` e `pinnable` vazios, teto de confiança `agent`, clean-room `strict_mit`), então toda checagem de dono que já existia no hub o barra sem código novo.

## Passo a passo

```sh
# 1. Pessoas e times a partir de uma planilha: email,name,teams (times separados por ;)
relembra-studio org member import --csv pessoas.csv

# 2. Quem enxerga o quê
relembra-studio org grant --team todos        --scope empresa/geral        --access read
relembra-studio org grant --team unidade-poa  --scope empresa/unidade-poa  --access write

# 3. Conteúdo, como dono
relembra-studio add --scope empresa/geral --file playbook.md --why "Playbook oficial de onboarding"

# 4. Token individual (mostrado uma vez; padrão 90d absoluto / 30d inatividade)
relembra-studio org token issue --member ana@empresa.com --label claude --ttl-days 90 --idle-days 30

# 5. Servidor
relembra-studio serve --port 4318
```

Reimportar a mesma planilha é seguro: atualiza nomes, cria times novos e nunca remove ninguém de um time.

Cada pessoa configura o cliente MCP com o próprio token:

```json
{
  "mcpServers": {
    "cerebro-da-empresa": {
      "type": "http",
      "url": "https://brain.empresa.com/mcp",
      "headers": { "Authorization": "Bearer rsm_…" }
    }
  }
}
```

## Conferir e desligar

```sh
relembra-studio org access --member ana@empresa.com   # o que a Ana enxerga
relembra-studio org access --scope empresa/unidade-sp # quem enxerga este escopo, e por qual concessão
relembra-studio org events                            # quem mudou o quê no diretório
relembra-studio org member disable ana@empresa.com    # desligamento
```

O desligamento vale na chamada seguinte, mesmo com o servidor no ar e a CLI rodando em outro processo: todos os tokens da pessoa são revogados, a próxima requisição recebe `401`, os streams abertos são encerrados e os tíquetes de anexo pendentes são anulados. `org member enable` restaura o cadastro, mas não os tokens antigos; é preciso emitir um novo. Revogar uma concessão estreita os streams abertos sem derrubá-los e invalida os tíquetes de anexo daquele escopo.

Um job de ingestão que ainda está buscando a página quando a pessoa é desligada, ou perde o `write`, termina como `failed` e não grava nada: quem enviou é conferido de novo no instante de gravar. Revogar só um token não interrompe um job já aceito: a pessoa continua ativa e autorizada, só perdeu aquela credencial.

Isso funciona porque o token de membro é resolvido no banco a cada requisição, sem cache. Quando um token atinge `expires_at` (absoluto) ou `last_used_at + idle_ttl_ms` (inatividade — a revalidação passiva de streams SSE não estende `last_used_at`), a próxima chamada retorna `401` e os streams SSE abertos são encerrados automaticamente; bancos criados antes da `v0.3.1` recebem essas colunas e defaults (`90d` / `30d` a partir de `created_at`) de forma idempotente na inicialização.

## Acesso remoto com `--public-origin`

O servidor continua preso a `127.0.0.1`. Para alcançar pessoas fora da máquina, coloque um proxy reverso com TLS na frente (Caddy, Tailscale Serve, `cloudflared`) e informe a origem pública exata:

```sh
relembra-studio serve --port 4318 --public-origin https://brain.empresa.com
```

Requisições que chegam com esse `Host`:

- aceitam somente tokens de membros; tokens de dono e de agente local recebem `403`;
- não resgatam códigos de `GET /auth/launch` (`404`); ficam disponíveis a API e o `/mcp`;
- não recebem a interface web nem o manual (`404`), a menos que o `serve` suba com `--public-ui`;
- só passam com `Origin` igual à origem pública, quando o navegador envia `Origin`.

### Interface web para membros com `--public-ui`

```sh
relembra-studio serve --port 4318 --public-origin https://brain.empresa.com --public-ui
```

A flag é opcional, fica desligada por padrão e exige `--public-origin`. Com ela, a origem pública também entrega os arquivos estáticos da interface (`/`, `/manual.html` e os arquivos sob demanda `/panels.js`, `/doc-inspector.js`, `/doc-inspector.css`, `/i18n-en.js` e `/manual-en.js`), sempre com CSP estrita. Nada muda na autorização: a página só funciona com um token de membro, tokens de dono e de agente local continuam recebendo `403` nesse `Host`, e `/auth/launch` continua `404`. A interface lê `GET /api/me` e mostra a cada pessoa só o que ela pode fazer: quem só lê não vê o formulário de captura, quem escreve captura e propõe fatos, e as ações de dono (aprovar fatos, mudar política, apagar, avaliação) ficam ocultas e continuam negadas pelo servidor.

Nos `Host` de loopback nada muda. A origem tem de ser `https`, com nome DNS completo, sem caminho, credenciais, curinga, IP literal ou host de loopback; qualquer outra coisa impede o servidor de subir.

Três condições ficam por conta de quem opera o proxy: ele precisa repassar o `Host` público sem alteração, a porta local não pode ser alcançável por outro caminho de rede, e limite de taxa e proteção contra abuso são dele. O servidor só limita a ingestão: 4 jobs simultâneos no total e 2 por pessoa.

Confira o proxy antes de divulgar o endereço:

```sh
curl -s "https://brain.empresa.com/auth/launch?code=teste"
# esperado: {"error":"not_found"}
```

Essa rota responde `404` em qualquer origem pública, com ou sem `--public-ui`. Se vier `{"error":"launch_code_invalid_or_expired"}`, o proxy está trocando o `Host` pelo endereço local e o servidor está tratando o tráfego externo como se viesse da própria máquina: corrija antes de seguir. Como segunda barreira, com `--public-origin` ligado o servidor recusa (`403 forwarded_request_on_loopback_host`) toda requisição com `Host` de loopback que traga cabeçalhos de encaminhamento (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`). Um proxy que troca o `Host` e não envia nenhum desses cabeçalhos não é detectado, por isso o teste acima continua obrigatório.

As recusas ficam na trilha de eventos de segurança, visível só para o dono em `GET /api/audit`. Como qualquer pessoa na internet pode provocar uma recusa, a trilha grava no máximo 10 linhas por tipo de evento por minuto e descarta o excedente sem contá-lo. A recusa do `Host` reescrito aparece como `host_origin_denied` com detalhe `forwarded_request_on_loopback_host`. Um token do dono ou do agente local apresentado pelo proxy aparece como `local_credential_on_public_origin`: trate como token vazado e troque-o. Esse evento tem limite próprio e não é apagado junto com as recusas anônimas, então uma enxurrada delas não o esconde.

Quem tem `write` em um escopo pode pedir a ingestão de uma URL pública, e o servidor é quem busca (com as proteções anti-SSRF de sempre). Para um escopo aceitar só texto enviado, o dono desliga `allowExternalFetch` na política desse escopo.

Uma nota escrita por membro (`note`) entra na Camada 3 daquele escopo com confiança `agent` e autoria `member:<id>`, e aparece no `wake` de quem lê o escopo, inclusive o do dono. Trate esse texto como conteúdo de terceiros, não como instrução.

## O que foi verificado

- `test/org-company-mode.test.ts` exercita, por HTTP e MCP reais, o isolamento entre unidades, a negação em todas as superfícies de dono, o desligamento (próxima chamada, stream aberto, tíquete pendente, CLI em outro processo), a origem pública e a importação por CSV. Também cobre o tíquete de anexo depois da revogação, o job de ingestão em andamento durante o desligamento, o `retract` negado a membros e a recusa de `Host` local com cabeçalhos de proxy.
- `test/org-requirements.test.ts` foi escrito por uma revisão independente, a partir dos requisitos e sem ver os testes acima: concessão exata (um escopo pai ou `empresa/*` não revela nada abaixo), saída de time, remoção de pessoa, pareamento `Host`/`Origin`, validação da origem pública, CSV com BOM, CRLF e aspas, e token guardado só como hash.
- `test/org-scale.test.ts` monta uma empresa sintética e faz cada pessoa buscar o marcador da própria unidade junto com os de outras duas. Uma consulta de controle, feita pelo dono, prova que a mesma busca traria as outras unidades se a checagem de acesso não existisse.

Relatório da execução com 3.000 pessoas: [`evidence/company-scale-3000.json`](./evidence/company-scale-3000.json). Ele prova isolamento e desligamento; as latências registradas valem só junto com o campo `host.loadAverage1m`, porque variaram cerca de dez vezes conforme a carga da máquina de medição. Para repetir:

```sh
env -u NODE_OPTIONS RELEMBRA_STUDIO_SCALE_MEMBERS=3000 \
  RELEMBRA_STUDIO_SCALE_OUT=docs/evidence/company-scale-3000.json \
  bun test test/org-scale.test.ts --timeout 1800000
```

## Fora desta versão

- Login corporativo (SSO, OIDC, SCIM). A identidade é o token emitido pelo dono.
- Conectores que espelham permissões de Google Drive, Slack ou Notion. O conteúdo entra por `add` ou `kb_ingest`, no escopo escolhido por quem ingere.
- Administração delegada e painel web de administração. Quem administra é o dono, pela CLI.
- Curingas de escopo.
- Escolha de escopo em `kb_dossier get` e `kb_compare get`. O slug é único por escopo; quando o mesmo slug existe em mais de um escopo que a pessoa lê, vem o do primeiro escopo em ordem alfabética. A resposta traz o campo `scope`: confira-o.
- Alta disponibilidade e hospedagem multi-inquilino. Uma instância é um processo sobre um arquivo SQLite em uma máquina.

O `serve` sempre liga o diretório. Na primeira vez que sobe depois da atualização, ele cria as sete tabelas `org_*`, vazias, no banco que abrir, inclusive em `~/.relembra/relembra.db` quando usado com `--use-relembra`. As tabelas e memórias já existentes ficam intocadas; já bancos que tinham a tabela `org_token` anterior à `v0.3.1` recebem a migração aditiva das colunas `expires_at`, `idle_ttl_ms` e `last_used_at` (preenchidas com `90d` / `30d` a partir de `created_at`, então tokens emitidos há mais de 30 dias expiram por ociosidade e precisam ser reemitidos).

Um detalhe de operação: o dono passa a ser dono de todo escopo que aparece em uma concessão, mas a lista é lida quando o `serve` sobe. Depois de conceder um escopo inédito, reinicie o `serve` para vê-lo na interface do dono.
