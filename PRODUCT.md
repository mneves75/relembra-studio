# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Dono (owner).** Uma pessoa que roda o Studio na própria máquina e cura conhecimento com agentes de IA (Claude, Codex, ChatGPT via MCP). Captura referências e notas, pesquisa com evidência citada, compila dossiês e matrizes, decide o que vira memória curada (relembra, Camada 3), governa políticas por escopo, audita e apaga de forma verificável. Também administra o Modo Empresa pela CLI.
- **Membros da empresa (Modo Empresa).** Pessoas de uma empresa (pensado para 3.000+) que recebem um token individual `rsm_…` e só enxergam os escopos concedidos a elas ou aos times delas. Chegam pela origem pública HTTPS atrás de um proxy reverso. Usam principalmente clientes MCP; com a flag opt-in de interface pública, também a interface web, que mostra só o que um membro pode fazer (buscar, abrir trechos, capturar em escopos com `write`, ler dossiês e matrizes, propor fatos).
- **Leitor do manual.** Os dois públicos acima: o dono para operar e administrar, o membro para conectar o próprio cliente e usar a interface.

## Product Purpose

Segundo cérebro local-first e clean-room: um hub de pesquisa que guarda o que importa com o motivo de ter sido salvo, recupera com citação verificável e isolamento de escopo, e só promove a memória curada o que o dono aprova. Sucesso é achar a evidência certa, com origem e licença conhecidas, sem vazar entre escopos, e poder provar o que foi apagado.

## Positioning

- Roda na máquina do dono (SQLite local, servidor preso ao loopback); nada vai para nuvem de terceiros.
- Firewall de licença clean-room (SPDX, camadas `strict_mit`/`standard`) gravado por revisão.
- Isolamento de escopo em toda leitura e escrita; membros nunca são donos de nada.
- Apagamento verificável em 4 estados (VACUUM, redação na Camada 3, destruição do cofre, truncamento do WAL).
- Suíte de avaliação própria (40 perguntas × 13 categorias) contra um baseline grep.

## Operating Context

- Sessões de pesquisa no Mac do dono, com agentes conectados por MCP (stdio ou HTTP) e a interface web aberta por `relembra-studio serve --open` (código de uso único em `/auth/launch`) ou colando um token.
- No Modo Empresa: planilha CSV de pessoas e times, concessões por escopo exato, tokens com expiração absoluta e por inatividade, desligamento que vale na chamada seguinte, trilha de eventos do diretório.
- Vocabulário do produto: escopo, artefato, documento vivo (`doc:*`), rascunho (`draft`), revisão, trecho (span), evidência, frescor, clean-room, dossiê, matriz comparativa, fato candidato, Camada 3 (relembra), `supersede`, wake, purga, cemitério de links, tarefa (job), token Bearer.

## Capabilities and Constraints

- Áreas: captura (URL, nota, vídeo, repositório, documento e documentos vivos por caminho com rascunhos revisáveis), fila de tarefas, artefatos (com inspetor sob demanda de diff, histórico e restauração), pesquisa (lexical BM25, híbrida RRF, semântica) com memórias da Camada 3, dossiês e matrizes, promoção de fatos, governança (políticas e auditoria), avaliação e cemitério de links.
- Portabilidade local (somente CLI): `export` e `import-dir` em Markdown puro com `manifest.json` e proteção contra symlinks e colisões.
- Zero dependências npm de runtime; a interface é HTML, CSS e JS estáticos servidos pelo próprio Studio sob CSP estrita (só `'self'` e o CSS e JS embutidos na página, liberados um a um por hash SHA-256). Todo arquivo estático novo precisa entrar na lista branca do servidor.
- O console do dono, `/auth/launch` e tokens de dono ou agente ficam só no loopback. A interface na origem pública é opt-in, desligada por padrão, e só aceita tokens de membro.
- Ações exclusivas do dono: publicar rascunhos, restaurar revisões anteriores de documentos vivos (`rollback`), políticas, purga, aprovar ou rejeitar fatos, retratar ou substituir (`supersede`) memória, rodar a avaliação, fixar nota.
- Texto da interface em pt-BR.

## Brand Commitments

- Nome: Relembra Studio.
- Referência visual fixada pelo dono: o painel do projeto `rito` (prévia `painel/previas/01-radar.jpg`, repositório `mneves75/rito`).

## Evidence on Hand

- `docs/evidence/company-scale-3000.json`: prova de escala por HTTP com 3.000 pessoas, 0 vazamentos entre unidades.
- `docs/company-mode.md`: operação do Modo Empresa.
- Não há depoimentos, clientes, preços nem métricas de uso real; não inventar.

## Product Principles

1. Evidência antes de afirmação: todo resultado mostra de onde veio, com que frescor e sob que licença.
2. O dono decide o que vira memória; agentes e membros só propõem.
3. O que uma pessoa não pode fazer não aparece para ela; o servidor continua barrando de qualquer forma.
4. Local e verificável: nada sai da máquina sem política explícita, e apagar deixa recibo.

## Accessibility & Inclusion

WCAG 2.2 AA: navegação completa por teclado, foco visível, regiões `aria-live` para status, contraste mínimo 4.5:1, tema claro e escuro, layout utilizável em 375 px.
