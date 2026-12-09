# Propriedades Baseadas em Bugs & Mutantes Verificados (`relembra-studio`)

As propriedades em `test/properties/` cobrem exclusivamente caminhos críticos com complexidade cognitiva (`cccc`) `> 5` ou expressões regulares (`ssrf.ts`, `canonicalize.ts`, `secrets.ts`, `database.ts`, `policy.ts`, `state/*`, `hub.ts`). Cada propriedade é reproduzível via:

```sh
STUDIO_PROPERTY_SEED=<seed> STUDIO_PROPERTY_RUNS=1 bun test test/properties/<arquivo>
```

## Prova por Mutação Deliberada (16/16 detectados)

| Bug / Classe de Risco | Arquivo (`src/`) | Teste de Propriedade | Mutação Plantada | Detectado sem fix |
| --- | --- | --- | --- | --- |
| SSRF RFC1918 `10.0.0.0/8` | `src/security/ssrf.ts` | `security-and-canon › ssrf-reserved-ips` | Remover `"10.0.0.0/8"` de `FORBIDDEN_IPV4_CIDRS` | sim (exit 1) |
| SSRF Tailscale CGNAT `100.64.0.0/10` | `src/security/ssrf.ts` | `security-and-canon › ssrf-reserved-ips` | Remover `"100.64.0.0/10"` de `FORBIDDEN_IPV4_CIDRS` | sim (exit 1) |
| SSRF IP obscuro hex/octal/int | `src/security/ssrf.ts` | `security-and-canon › ssrf-obscure-url` | `rejectObscureIpv4Host` rodava após `normalizeIdnaHost` (`domainToASCII` normalizava `0x01010101`/`16843009`/`0001.1.1.1` antes do bloqueio) | sim (bug real encontrado e corrigido + testado) |
| Vazamento de segredo em URL/query/fragment | `src/security/canonicalize.ts` | `security-and-canon › canon-idempotent` | Bypass da filtragem `SENSITIVE_QUERY_EXACT` | sim (exit 1) |
| Vazamento de token em ingestão/L2 | `src/security/secrets.ts` | `security-and-canon › secret-redactor` | Pular `redacted.replace(regex, ...)` | sim (exit 1) |
| Injeção XML/CaMeL `</evidence><system>` | `src/db/database.ts` | `security-and-canon › camel-xml-fts` | Remover `.replace(/</g, "&lt;")` | sim (exit 1) |
| Operador FTS5 cru na consulta | `src/db/database.ts` | `security-and-canon › camel-xml-fts` | Não filtrar operadores `AND/OR/NOT/NEAR` | sim (exit 1) |
| Expressão SPDX dupla `MIT OR AGPL` tratada errada | `src/security/policy.ts` | `security-and-canon › cleanroom-and-origin` | Escolher pior tier no operador `OR` | sim (exit 1) |
| Bypass de `Origin` (CVE-2025-66414) | `src/security/policy.ts` | `security-and-canon › cleanroom-and-origin` | Pular check de `allowedOrigins.has(...)` | sim (exit 1) |
| Race condition `cancelJob` -> `completed` | `src/state/ingest-job.ts` | `state-and-foraging › state-machines-fuzz` | Permitir `Complete` quando `cancelled` | sim (exit 1) |
| Marcar `wal_purged` sem WAL zerado | `src/state/crypto-purge.ts` | `state-and-foraging › state-machines-fuzz` | Remover `!current.walZero` em `WalPurge` | sim (exit 1) |
| Replay de ticket de uso único | `src/state/attachment-ticket.ts` | `state-and-foraging › state-machines-fuzz` | Pular guarda `status !== "issued"` | sim (exit 1) |
| Dossiê fresco após mutação de fonte | `src/state/dossier-freshness.ts` | `state-and-foraging › state-machines-fuzz` | Ignorar `pendingStale` em `SourceMutate` | sim (exit 1) |
| Vazamento cross-scope no SSE | `src/state/sse-parity.ts` | `state-and-foraging › state-machines-fuzz` | Pular check `if (!allowed)` no `PublishEvent` | sim (exit 1) |
| Contaminação de IDF BM25 cross-scope | `src/db/hub.ts` | `state-and-foraging › bm25-scope-isolation` | Remover `s.scope IN (...)` de `filterSql` | sim (exit 1) |
| Vazamento cross-scope em busca L2 | `src/db/hub.ts` | `state-and-foraging › l2-session-idempotence` | Substituir `t.scope IN (...)` por `1=1` | sim (exit 1) |
