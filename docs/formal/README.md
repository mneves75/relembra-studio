# Modelos Formais TLA+ do `relembra-studio`

Todos os 5 fluxos de estado críticos do `relembra-studio` são modelados em `docs/formal/`, verificados via `everystate` contra controles positivos (mutantes deliberados que devem falhar com código `12`/`13`) e validados contra rastros reais emitidos pelas máquinas em `src/state/` usando `everystate conform`.

| Máquina | Código TS | Especificação TLA+ | Invariante Principal | Mutante (Controle Positivo) | Status |
| --- | --- | --- | --- | --- | --- |
| Ingest Job | `src/state/ingest-job.ts` + `src/connectors/runner.ts` | `IngestJob.tla` | `CancelledNeverCompletes`, `TerminalAbsorbing` | `IngestJob-buggy-cancel-race.cfg` | Nominal=0, Mutante=12, Conform=0 |
| Crypto Purge (4 estágios) | `src/state/crypto-purge.ts` + `src/db/hub.ts` | `CryptoPurge.tla` | `WalPurgedImpliesZeroWal` (`walZero /\ integrityOk /\ envFailed = 0 /\ tokenVerified`) | `CryptoPurge-buggy-skip-wal.cfg` | Nominal=0, Mutante=12, Conform=0 |
| Attachment Ticket | `src/state/attachment-ticket.ts` + `src/db/hub.ts` | `AttachmentTicket.tla` | `SingleUseAndBound` (`uses <= 1 /\ ownerMatches /\ ~expired`) | `AttachmentTicket-buggy-replay.cfg` | Nominal=0, Mutante=12, Conform=0 |
| Dossier Freshness | `src/state/dossier-freshness.ts` + `src/db/hub.ts` | `DossierFreshness.tla` | `FreshImpliesUpToDate` (`builtVersion = sourceVersion /\ ~pendingStale`) | `DossierFreshness-buggy-ignore-delete.cfg` | Nominal=0, Mutante=12, Conform=0 |
| SSE Scope Parity | `src/state/sse-parity.ts` + `src/server/sse.ts` | `SseParity.tla` | `NoCrossScopeLeak` (`actorAllowed /\ (streaming => snapshotSent)`) | `SseParity-buggy-cross-scope.cfg` | Nominal=0, Mutante=12, Conform=0 |

## Executando localmente

```sh
bun run check:formal
```
