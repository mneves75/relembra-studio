#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  formatStudioAuditMarkdown,
  runStudioAudit,
  writeAuditMarkdownFile,
} from "../audit/audit.js";
import { IngestJobRunner } from "../connectors/runner.js";
import { openStudioDatabase, type StudioDatabase } from "../db/database.js";
import { assertValidWhySaved, StudioHub } from "../db/hub.js";
import { parseStrictIsoDateToMs } from "../docs/date.js";
import { normalizeDocPath } from "../docs/path.js";
import { exportWorkspaceMarkdown, importDirectoryToStudio } from "../docs/sync.js";
import { runMeetingsRecallEval } from "../eval/meetings-recall.js";
import { listEvalRuns, runStudioEvalSuite } from "../eval/suite.js";
import { type ExternalDbFormat, importExternalMemoryDb } from "../import/sqlite-importers.js";
import { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import { startMcpStdioTransport } from "../mcp/stdio.js";
import { OrgDirectory } from "../org/directory.js";
import { formatTokenHint, generateCsprngToken, TokenPolicyStore } from "../security/policy.js";
import { startSsrfPinningProxy } from "../security/ssrf.js";
import { startStudioHttpServer } from "../server/http.js";
import type { Modality, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";
import { parseArgs } from "./args.js";
import { STUDIO_AGENT_INSTRUCTIONS_TEXT } from "./instructions.js";
import { ORG_HELP, runOrgCommand } from "./org.js";

function resolvePaths({ flag, hasFlag }: ReturnType<typeof parseArgs>): {
  readonly dbPath: string;
  readonly vaultDir: string;
} {
  const studioHome = join(homedir(), ".relembra-studio");
  const useRelembra = hasFlag("use-relembra");
  const relembraHome = process.env["RELEMBRA_HOME"] ?? join(homedir(), ".relembra");
  const explicitDb = flag("db");
  const dbPath = resolve(
    explicitDb ??
      (useRelembra
        ? join(relembraHome, "relembra.db")
        : (process.env["RELEMBRA_STUDIO_DB"] ?? join(studioHome, "studio.db"))),
  );
  const vaultDir = resolve(
    flag("vault") ??
      process.env["RELEMBRA_STUDIO_VAULT"] ??
      join(useRelembra ? studioHome : dirname(dbPath), "vault"),
  );
  return { dbPath, vaultDir };
}

function buildOwnerPrincipal(scopes: readonly string[]): StudioPrincipal {
  return {
    id: process.env["USER"] || "owner",
    readable: [...scopes],
    writable: [...scopes],
    promotable: [...scopes],
    owned: [...scopes],
    pinnable: [...scopes],
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "cli", harness: "relembra-studio", model: "local", host: "localhost" },
  };
}

function buildAgentPrincipal(scopes: readonly string[]): StudioPrincipal {
  return {
    id: "mcp-agent",
    readable: [...scopes],
    writable: [...scopes],
    promotable: [],
    owned: [],
    pinnable: [],
    trustCeiling: "agent",
    cleanRoomMode: "strict_mit",
    actorKind: "agent",
    provenance: { agent: "mcp-client", harness: "stdio", model: "external", host: "localhost" },
  };
}

function discoverOwnerScopes(db: DatabaseSync, requestedScope: string): string[] {
  const scopes = new Set<string>([
    "research/global",
    requestedScope,
    process.env["RELEMBRA_GLOBAL_SCOPE"]?.trim() || "global",
  ]);
  const memRows = db.prepare("SELECT DISTINCT scope FROM memories ORDER BY scope ASC").all() as {
    scope: string;
  }[];
  for (const row of memRows) {
    if (row.scope) scopes.add(row.scope);
  }
  const artRows = db
    .prepare("SELECT DISTINCT scope FROM artifact WHERE deleted_at IS NULL ORDER BY scope ASC")
    .all() as { scope: string }[];
  for (const row of artRows) {
    if (row.scope) scopes.add(row.scope);
  }
  // The owner also owns every scope granted to a member or team, before anything is filed there.
  const hasDirectory = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'org_grant'")
    .get();
  if (hasDirectory) {
    const grantRows = db
      .prepare("SELECT DISTINCT scope FROM org_grant ORDER BY scope ASC")
      .all() as {
      scope: string;
    }[];
    for (const row of grantRows) scopes.add(row.scope);
  }
  return [...scopes];
}

function printHelp(): void {
  console.log(`Relembra Studio v${STUDIO_VERSION} — Segundo cérebro local-first & Hub de pesquisa

Uso:
  relembra-studio <comando> [opções]

Comandos:
  --version, -v                               Mostra a versão sem abrir o banco
  instructions [--json]                       Mostra instruções curtas para agentes sem abrir o banco
  init [--db path | --use-relembra] [--vault dir]  Inicializa SQLite v3.1 e cofre privado
  serve [--port 4318] [--use-relembra] [--open [--browser chrome]] [--token tok]
        [--public-origin https://brain.empresa.com [--public-ui]]
                                               Inicia servidor HTTP/SSE/MCP/UI (127.0.0.1)
  mcp [--scope research/global] [--use-relembra | --db ...]
                                               Executa transporte MCP 2026-07-28 via stdio
  add [--url u | --text t | --file f] --why .. [--path p] [--expected-rev n] [--date ISO] [--draft]
                                               Captura artefato, documento vivo ou rascunho
  doc list [--scope s] [--prefix p]            Lista documentos vivos
  doc put --path p (--file f | --text t) --why .. [--expected-rev n]
                                               Cria ou atualiza documento vivo (nova revisão)
  doc history (<artifactId> | --path p)        Mostra histórico de revisões e rascunhos
  doc diff (<artifactId> | --path p) [--from-rev n] [--to-rev m] [--draft-id id]
                                               Mostra diff unificado linha a linha
  doc propose --path p (--file f | --text t) --why .. [--expected-rev n]
                                               Propõe rascunho invisível na busca até aprovação
  doc drafts [--scope s]                       Lista rascunhos abertos para revisão
  doc publish <draftItemId> [--expected-rev n] [--force] [--why ..]
                                               Aprova e publica rascunho como nova revisão
  doc discard <draftItemId>                    Descarta rascunho aberto
  doc rollback (<artifactId> | --path p) --to-rev n --why ..
                                               Restaura revisão anterior como nova revisão
  doc decision --slug s --title t --decision d --why .. [--context c] [--alternatives a] [--consequences k]
                                               Salva ADR Markdown em decisions/<slug>.md
  export --out <dir> [--scope s]               Exporta documentos, dossiês e memórias em Markdown
  import-dir <dir> --why .. [--scope s] [--prefix p] [--dry-run]
                                               Importa pasta .md/.txt de forma idempotente
  import-db --from etch|engram|claude-mem|specmem --file <db> --why .. [--scope s] [--dry-run]
                                               Importa SQLite externo (somente leitura) para a Camada 1
  audit [--scope s] [--scan-docs <repo>] [--md <path>]
                                               Audita Camada 3, refs em docs e âncoras de arquivo
  supersede <memoryId> <texto> [--pinned]      Substitui memória curada ativa na Camada 3
  search <query> [--scope s] [--limit 10]      Busca lexical isolada com citações exatas
  recall <query> [--alt q ...] [--scope s] [--budget 9500] [--explain] [--json]
                                               Busca unificada nas 3 camadas em passe único
  explain <query> [--alt q ...] [--scope s] [--json]
                                               Diagnostica recall apenas nos escopos autorizados
  brief <topic> [--scope s] [--budget 9500]    Compila bloco <knowledge_brief> XML CaMeL
  refresh <artifactId>                         Verifica upstream (ETag / git ls-remote)
  purge <artifactId> [--confirm TOKEN]         Planeja ou executa apagamento em 4 estados
  eval [--suite default|meetings|all] [--json] Executa suíte de avaliação determinística
  doctor [--use-relembra | --db ...]           Verifica integridade SQLite/FTS5/PRAGMAs
  mcp-config [--port 4318]                     Imprime snippets copiáveis (Claude/Codex/mncode)

Escopo local:
  --git-scope em add, search, brief, mcp ou mcp-config deriva o escopo do repositório atual.
  Use sem --scope. O servidor stdio fica restrito ao projeto.

Modo Empresa (diretório de pessoas, times, concessões por escopo e tokens individuais):
${ORG_HELP}
`);
}

// Ask the installed CLI for the same identity used by its hooks. mcp-config
// needs no memory store. Pass no scope overrides and never search the project PATH for a binary.
async function gitProjectScope(): Promise<string> {
  const binary = join(
    homedir(),
    ".local",
    "bin",
    process.platform === "win32" ? "relembra.exe" : "relembra",
  );
  if (!existsSync(binary)) throw new Error("--git-scope exige a CLI relembra em ~/.local/bin");
  const proxy = await startSsrfPinningProxy();
  try {
    const { PATH, HOME, XDG_CONFIG_HOME, SystemRoot } = process.env;
    const { stdout } = await promisify(execFile)(binary, ["mcp-config", "--json"], {
      env: {
        PATH,
        HOME,
        XDG_CONFIG_HOME,
        SystemRoot,
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
      },
      timeout: 10000,
      maxBuffer: 65536,
    });
    const response = JSON.parse(stdout);
    const scope = response?.data?.scope;
    if (response?.ok !== true || typeof scope !== "string" || !scope.trim()) {
      throw new Error("--git-scope exige um repositório Git");
    }
    return scope;
  } finally {
    await proxy.close();
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2];

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "--version" || cmd === "-v") {
    console.log(STUDIO_VERSION);
    return;
  }

  if (cmd === "instructions") {
    const options = parseArgs(process.argv.slice(2));
    if (options.hasFlag("json")) {
      console.log(
        JSON.stringify({
          instructions: STUDIO_AGENT_INSTRUCTIONS_TEXT,
          estimatedTokens: Math.ceil(STUDIO_AGENT_INSTRUCTIONS_TEXT.length / 4),
        }),
      );
    } else {
      console.log(STUDIO_AGENT_INSTRUCTIONS_TEXT);
    }
    return;
  }

  const options = parseArgs(process.argv.slice(2));
  const { argv, flag, hasFlag } = options;
  const { dbPath, vaultDir } = resolvePaths(options);
  const gitScope = hasFlag("git-scope");
  const manualScope = flag("scope");
  if (manualScope?.trim() === "") throw new Error("--scope exige um nome");
  if (gitScope && (manualScope !== undefined || hasFlag("owner"))) {
    throw new Error("--git-scope não aceita --scope ou --owner");
  }
  if (
    gitScope &&
    ![
      "add",
      "search",
      "recall",
      "explain",
      "brief",
      "mcp",
      "mcp-config",
      "doc",
      "export",
      "import-dir",
      "import-db",
      "audit",
    ].includes(cmd)
  ) {
    throw new Error("Este comando não aceita --git-scope");
  }
  const scope = gitScope ? await gitProjectScope() : (manualScope ?? "research/global");
  const agentScopes = gitScope ? [scope] : [...new Set(["research/global", scope])];

  if (cmd === "mcp-config") {
    const port = flag("port") ?? "4318";
    const snippet = {
      mcpServers: {
        "relembra-studio-stdio": {
          command: "relembra-studio",
          args: [
            "mcp",
            "--db",
            dbPath,
            "--vault",
            vaultDir,
            ...(gitScope ? ["--git-scope"] : ["--scope", scope]),
          ],
        },
        ...(!gitScope && {
          "relembra-studio-http": {
            type: "http",
            url: `http://127.0.0.1:${port}/mcp`,
            headers: { Authorization: "Bearer <COLE_SEU_MCP_AGENT_TOKEN>" },
          },
        }),
      },
    };
    console.log(JSON.stringify(snippet, null, 2));
    return;
  }

  let opened: StudioDatabase | undefined;
  function openStore() {
    opened ??= openStudioDatabase({ dbPath, vaultDir });
    const studioDb = opened;
    const hub = new StudioHub({ studioDb });
    const owner = buildOwnerPrincipal(gitScope ? [scope] : discoverOwnerScopes(studioDb.db, scope));
    const searchScopes = gitScope || manualScope !== undefined ? [scope] : owner.readable;
    return { studioDb, hub, owner, searchScopes };
  }

  try {
    switch (cmd) {
      case "init":
      case "doctor": {
        const { studioDb, hub, owner } = openStore();
        const integrity = studioDb.checkIntegrity();
        const ok =
          integrity.dbOk &&
          integrity.ftsOk &&
          integrity.foreignKeys === 1 &&
          integrity.recursiveTriggers === 1 &&
          integrity.secureDelete === 1;
        const warnings = integrity.fts5SecureDeleteSafe
          ? []
          : [
              "SQLite < 3.54.0: FTS5 CVE-2026-119374 secure_delete persistence risk; rely on 4-state purge VACUUM",
            ];
        const result = {
          ok,
          dbPath,
          vaultDir,
          integrity,
          ...(cmd === "doctor" && {
            cemeteryRows: hub.getCemeteryStats(owner).length,
            warnings,
          }),
        };
        console.log(JSON.stringify(result, null, hasFlag("json") ? 0 : 2));
        if (!ok) process.exitCode = 1;
        return;
      }

      case "add": {
        const url = flag("url");
        const filePath = flag("file");
        const text = flag("text");
        const title = flag("title");
        const docPathRaw = flag("path");
        const expectedRevRaw = flag("expected-rev");
        const occurredAtRaw = flag("date");
        const asDraft = hasFlag("draft");
        const whySaved = flag("why") ?? flag("why-saved");
        const modality = flag("modality") as Modality | undefined;
        if (!whySaved?.trim()) {
          throw new Error("--why <motivo >= 12 chars> is required");
        }
        assertValidWhySaved(whySaved);
        if (occurredAtRaw !== undefined) {
          parseStrictIsoDateToMs(occurredAtRaw);
        }
        const docPath = docPathRaw !== undefined ? normalizeDocPath(docPathRaw) : undefined;
        if (docPath !== undefined && url?.trim()) {
          throw new RangeError("docPath cannot be combined with url");
        }
        if (expectedRevRaw !== undefined && !/^\d+$/.test(expectedRevRaw)) {
          throw new Error("--expected-rev must be a non-negative integer");
        }
        const expectedRevision =
          expectedRevRaw !== undefined ? Number.parseInt(expectedRevRaw, 10) : undefined;
        if (asDraft && !docPath) {
          throw new Error("--draft requires --path <docPath>");
        }
        if (asDraft && occurredAtRaw !== undefined) {
          throw new RangeError("--date cannot be combined with --draft");
        }
        if (!url?.trim() && !filePath?.trim() && !text?.trim()) {
          throw new Error("add requires --url, --file or --text");
        }
        if (asDraft) {
          let draftText: string | undefined;
          if (text !== undefined) {
            draftText = text;
          } else if (filePath !== undefined) {
            const buf = readFileSync(resolve(filePath));
            if (buf.includes(0)) throw new Error("binary file rejected for living document");
            draftText = buf.toString("utf8");
          }
          if (!draftText?.trim()) throw new Error("--draft requires --text or --file");
          const { hub, owner } = openStore();
          const out = hub.proposeDocumentDraft(owner, {
            scope,
            docPath: docPath as string,
            title,
            text: draftText,
            whySaved,
            expectedRevision,
            opId: flag("op-id") ?? `cli_draft_${Date.now()}`,
          });
          console.log(JSON.stringify(out, null, 2));
          return;
        }
        const allowedImportDirs = filePath ? [realpathSync(dirname(resolve(filePath)))] : undefined;
        const { hub, owner } = openStore();
        const runner = new IngestJobRunner({
          hub,
          defaultRuntime: {
            ...(hasFlag("allow-loopback") ? { allowLoopbackForTests: true } : {}),
            ...(allowedImportDirs ? { allowedImportDirs } : {}),
          },
        });
        const res = await runner.submitAndWait(owner, {
          scope,
          opId: flag("op-id") ?? `cli_${Date.now()}`,
          modality,
          docPath,
          expectedRevision,
          url,
          filePath,
          title,
          text,
          ...(occurredAtRaw !== undefined ? { occurredAt: occurredAtRaw } : {}),
          whySaved,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      case "doc": {
        const sub = argv[1];
        const parseNonNegInt = (raw: string | undefined, name: string): number | undefined => {
          if (raw === undefined) return undefined;
          if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer`);
          return Number.parseInt(raw, 10);
        };
        const parsePosInt = (raw: string | undefined, name: string): number | undefined => {
          if (raw === undefined) return undefined;
          if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) < 1) {
            throw new Error(`${name} must be a positive integer`);
          }
          return Number.parseInt(raw, 10);
        };
        const readDocText = (): string => {
          const inline = flag("text");
          const fpath = flag("file");
          let raw: string;
          if (inline !== undefined) {
            raw = inline;
          } else if (fpath !== undefined) {
            const buf = readFileSync(resolve(fpath));
            if (buf.includes(0)) throw new Error("binary file rejected for living document");
            raw = buf.toString("utf8");
          } else {
            throw new Error("requires --text or --file");
          }
          if (raw.trim() === "") throw new Error("document text cannot be empty");
          return raw;
        };
        const resolveDocTarget = () => {
          const artifactId = argv[2];
          const pathArg = flag("path");
          if (!artifactId && !pathArg) {
            throw new Error("requires <artifactId> or --path <docPath>");
          }
          return {
            artifactId: artifactId || undefined,
            scope: gitScope || manualScope !== undefined ? scope : undefined,
            docPath: pathArg ? normalizeDocPath(pathArg) : undefined,
          };
        };

        switch (sub) {
          case "list": {
            const prefix = flag("prefix");
            if (prefix) normalizeDocPath(prefix.replace(/\/+$/, ""));
            const { hub, owner, searchScopes } = openStore();
            const docs = hub.listLivingDocuments(owner, { scopes: searchScopes, prefix });
            console.log(JSON.stringify({ documents: docs }, null, 2));
            return;
          }
          case "put":
          case "propose": {
            const pathRaw = flag("path");
            if (!pathRaw) throw new Error(`doc ${sub} requires --path <docPath>`);
            const docPath = normalizeDocPath(pathRaw);
            const whySaved = flag("why") ?? flag("why-saved");
            if (!whySaved?.trim())
              throw new Error(`doc ${sub} requires --why <motivo >= 12 chars>`);
            assertValidWhySaved(whySaved);
            const expectedRevision = parseNonNegInt(flag("expected-rev"), "--expected-rev");
            const text = readDocText();
            const { hub, owner } = openStore();
            if (sub === "propose") {
              const out = hub.proposeDocumentDraft(owner, {
                scope,
                docPath,
                title: flag("title"),
                text,
                whySaved,
                expectedRevision,
                opId: flag("op-id") ?? `cli_draft_${Date.now()}`,
              });
              console.log(JSON.stringify(out, null, 2));
              return;
            }
            const runner = new IngestJobRunner({ hub });
            const out = await runner.submitAndWait(owner, {
              scope,
              opId: flag("op-id") ?? `cli_doc_${Date.now()}`,
              modality: "local_doc",
              docPath,
              title: flag("title") ?? docPath,
              text,
              whySaved,
              expectedRevision,
            });
            console.log(JSON.stringify(out, null, 2));
            return;
          }
          case "history": {
            const target = resolveDocTarget();
            const { hub, owner } = openStore();
            console.log(JSON.stringify(hub.listArtifactRevisions(owner, target), null, 2));
            return;
          }
          case "diff": {
            const target = resolveDocTarget();
            const fromRevision = parseNonNegInt(flag("from-rev"), "--from-rev");
            const toRevision = parsePosInt(flag("to-rev"), "--to-rev");
            const draftItemId = flag("draft-id");
            const { hub, owner } = openStore();
            const diff = hub.diffArtifactRevisions(owner, target, {
              fromRevision,
              toRevision,
              draftItemId,
            });
            console.log(JSON.stringify({ diff }, null, 2));
            return;
          }
          case "drafts": {
            const { hub, owner, searchScopes } = openStore();
            console.log(
              JSON.stringify(
                { drafts: hub.listDocumentDrafts(owner, { scopes: searchScopes }) },
                null,
                2,
              ),
            );
            return;
          }
          case "publish": {
            const draftItemId = argv[2] ?? flag("draft-id");
            if (!draftItemId) throw new Error("doc publish requires <draftItemId>");
            const expectedRevision = parseNonNegInt(flag("expected-rev"), "--expected-rev");
            const whyOpt = flag("why") ?? flag("why-saved");
            if (whyOpt !== undefined) assertValidWhySaved(whyOpt);
            const { hub, owner } = openStore();
            const out = hub.publishDocumentDraft(owner, {
              draftItemId,
              expectedRevision,
              force: hasFlag("force"),
              whySaved: whyOpt,
              opId: flag("op-id"),
            });
            console.log(JSON.stringify(out, null, 2));
            return;
          }
          case "discard": {
            const draftItemId = argv[2] ?? flag("draft-id");
            if (!draftItemId) throw new Error("doc discard requires <draftItemId>");
            const { hub, owner } = openStore();
            console.log(JSON.stringify(hub.discardDocumentDraft(owner, draftItemId), null, 2));
            return;
          }
          case "rollback": {
            const target = resolveDocTarget();
            const toRevision = parsePosInt(flag("to-rev"), "--to-rev");
            if (toRevision === undefined) throw new Error("doc rollback requires --to-rev <n>");
            const whySaved = flag("why") ?? flag("why-saved");
            if (!whySaved?.trim())
              throw new Error("doc rollback requires --why <motivo >= 12 chars>");
            assertValidWhySaved(whySaved);
            const expectedRevision = parseNonNegInt(flag("expected-rev"), "--expected-rev");
            const { hub, owner } = openStore();
            const out = hub.rollbackArtifactRevision(owner, {
              ...target,
              toRevision,
              whySaved,
              expectedRevision,
              opId: flag("op-id"),
            });
            console.log(JSON.stringify(out, null, 2));
            return;
          }
          case "decision": {
            const slug = flag("slug")?.trim();
            const title = flag("title")?.trim();
            const decisionText =
              flag("decision") ??
              flag("text") ??
              (flag("file") ? readFileSync(resolve(flag("file") as string), "utf8") : undefined);
            const whySaved = flag("why") ?? flag("why-saved");
            if (!slug || !/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) {
              throw new Error("doc decision requires --slug <lowercase-kebab>");
            }
            if (!title) throw new Error("doc decision requires --title <title>");
            if (!decisionText?.trim()) {
              throw new Error("doc decision requires --decision, --text, or --file");
            }
            if (!whySaved?.trim()) {
              throw new Error("doc decision requires --why <motivo >= 12 chars>");
            }
            assertValidWhySaved(whySaved);
            const expectedRevision = parseNonNegInt(flag("expected-rev"), "--expected-rev");
            const sections = [
              `# ${title}`,
              "",
              "## Context",
              (flag("context") ?? "(not specified)").trim(),
              "",
              "## Decision",
              decisionText.trim(),
              "",
              "## Alternatives",
              (flag("alternatives") ?? "(not specified)").trim(),
              "",
              "## Consequences",
              (flag("consequences") ?? "(not specified)").trim(),
              "",
            ];
            const docPath = normalizeDocPath(`decisions/${slug}.md`);
            const { hub, owner } = openStore();
            const runner = new IngestJobRunner({ hub });
            const out = await runner.submitAndWait(owner, {
              scope,
              opId: flag("op-id") ?? `cli_adr_${slug}_${Date.now()}`,
              modality: "local_doc",
              docPath,
              title,
              text: sections.join("\n"),
              whySaved,
              expectedRevision,
            });
            console.log(JSON.stringify({ docPath, ...out }, null, 2));
            return;
          }
          default:
            throw new Error(
              `Unknown doc subcommand "${sub ?? ""}". Use list|put|history|diff|propose|drafts|publish|discard|rollback|decision.`,
            );
        }
      }

      case "export": {
        const outDir = flag("out") ?? argv[1];
        if (!outDir?.trim()) throw new Error("export requires --out <dir>");
        const resolvedOut = resolve(outDir);
        const st = lstatSync(resolvedOut, { throwIfNoEntry: false });
        if (st) {
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new RangeError("export output path must be a real directory");
          }
        }
        const { hub, owner, searchScopes } = openStore();
        const result = exportWorkspaceMarkdown(hub, owner, {
          outDir: resolvedOut,
          scopes: searchScopes,
        });
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      case "import-dir": {
        const dir = argv[1] ?? flag("dir");
        if (!dir?.trim()) throw new Error("import-dir requires <dir>");
        const whySaved = flag("why") ?? flag("why-saved");
        if (!whySaved?.trim()) throw new Error("import-dir requires --why <motivo >= 12 chars>");
        assertValidWhySaved(whySaved);
        const prefix = flag("prefix");
        if (prefix) normalizeDocPath(prefix.replace(/\/+$/, ""));
        const resolvedDir = resolve(dir);
        const dirStat = lstatSync(resolvedDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw new RangeError("import source must be a real directory");
        }
        const { hub, owner } = openStore();
        const runner = new IngestJobRunner({ hub });
        const result = await importDirectoryToStudio(hub, runner, owner, {
          dir: resolvedDir,
          scope,
          whySaved,
          prefix,
          dryRun: hasFlag("dry-run"),
        });
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      case "import-db": {
        const format = flag("from") as ExternalDbFormat | undefined;
        if (
          format !== "etch" &&
          format !== "engram" &&
          format !== "claude-mem" &&
          format !== "specmem"
        ) {
          throw new Error("import-db requires --from etch|engram|claude-mem|specmem");
        }
        const sourceFile = flag("file") ?? argv[1];
        if (!sourceFile?.trim()) throw new Error("import-db requires --file <sqlite-db>");
        const whySaved = flag("why") ?? flag("why-saved");
        if (!whySaved?.trim()) throw new Error("import-db requires --why <motivo >= 12 chars>");
        assertValidWhySaved(whySaved);
        const resolvedSource = resolve(sourceFile);
        const st = lstatSync(resolvedSource);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new RangeError("import-db source must be a regular SQLite file");
        }
        const { hub, owner } = openStore();
        const runner = new IngestJobRunner({ hub });
        const result = await importExternalMemoryDb(runner, owner, {
          format,
          sourceDbPath: resolvedSource,
          scope,
          whySaved,
          dryRun: hasFlag("dry-run"),
          replayLedgerPath: flag("out") ? resolve(flag("out") as string) : undefined,
        });
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      case "audit": {
        const scanDocs = flag("scan-docs");
        const mdOut = flag("md");
        const { studioDb, owner, searchScopes } = openStore();
        const report = runStudioAudit(studioDb, owner, {
          scopes: searchScopes,
          scanDocsDir: scanDocs ? resolve(scanDocs) : undefined,
        });
        const md = formatStudioAuditMarkdown(report);
        if (mdOut) {
          writeAuditMarkdownFile(resolve(mdOut), md);
        }
        if (hasFlag("json") || !mdOut) {
          console.log(JSON.stringify(report, null, hasFlag("json") ? 0 : 2));
        } else {
          console.log(md);
        }
        if (!report.ok) process.exitCode = 1;
        return;
      }

      case "supersede": {
        const memoryId = argv[1] ?? flag("memory-id");
        const text = argv[2] ?? flag("text");
        if (!memoryId?.trim() || !text?.trim()) {
          throw new Error("supersede requires <memoryId> <newText>");
        }
        const { hub, owner } = openStore();
        const mem = await hub.relembra.supersede(owner, {
          memoryId: memoryId.trim(),
          text,
          opId: flag("op-id") ?? `cli_sup_${Date.now()}`,
          ...(hasFlag("pinned") ? { pinned: true } : {}),
          provenance: {
            ...owner.provenance,
            trust: "owner",
          },
        });
        console.log(JSON.stringify({ superseded: memoryId.trim(), memory: mem }, null, 2));
        return;
      }

      case "search": {
        const query = argv[1];
        if (!query?.trim()) throw new Error("search <query> requires query string");
        const { hub, owner, searchScopes } = openStore();
        const limit = Number.parseInt(flag("limit") ?? "10", 10);
        const res = await hub.search(owner, {
          query,
          scopes: searchScopes,
          limit: Number.isFinite(limit) ? limit : 10,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      case "recall":
      case "explain": {
        const query = argv[1];
        if (!query?.trim()) throw new Error(`${cmd} <query> requires query string`);
        if (query.length > 1000) throw new RangeError("query must be at most 1000 characters");
        const altQueries = options.flags("alt");
        if (altQueries.length > 3) {
          throw new RangeError("at most 3 --alt query variants are allowed");
        }
        for (const alt of altQueries) {
          if (alt.trim() === "" || alt.length > 1000) {
            throw new RangeError("each --alt query must be a non-empty string <= 1000 chars");
          }
        }
        const budgetRaw = flag("budget");
        const budgetBytes = budgetRaw === undefined ? 9500 : Number(budgetRaw);
        if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 256 || budgetBytes > 1_000_000) {
          throw new RangeError("--budget must be an integer between 256 and 1000000");
        }
        const limitRaw = flag("limit");
        const limit = limitRaw === undefined ? 10 : Number(limitRaw);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
          throw new RangeError("--limit must be an integer between 1 and 50");
        }
        const wantExplain = cmd === "explain" || hasFlag("explain");
        const { hub, owner, searchScopes } = openStore();
        const res = await hub.recall(owner, {
          query,
          ...(altQueries.length > 0 ? { altQueries } : {}),
          scopes: searchScopes,
          limit,
          budgetBytes,
          explain: wantExplain,
        });
        if (cmd === "explain" || hasFlag("json")) {
          console.log(JSON.stringify(res, null, 2));
        } else if (wantExplain) {
          console.log(`${res.renderedXml}\n\n${JSON.stringify(res.explain, null, 2)}`);
        } else {
          console.log(res.renderedXml);
        }
        return;
      }

      case "brief": {
        const topic = argv[1];
        if (!topic?.trim()) throw new Error("brief <topic> requires topic string");
        const { hub, owner, searchScopes } = openStore();
        const budget = Number.parseInt(flag("budget") ?? "9500", 10);
        const searchRes = await hub.search(owner, {
          query: topic,
          scopes: searchScopes,
          limit: 10,
        });
        const rendered = await hub.renderEvidence(
          owner,
          searchRes.hits,
          Number.isFinite(budget) ? budget : 9500,
        );
        console.log(rendered.text);
        return;
      }

      case "refresh": {
        const artifactId = argv[1];
        if (!artifactId?.trim()) throw new Error("refresh <artifactId> requires artifactId");
        const { hub, owner } = openStore();
        const runner = new IngestJobRunner({ hub });
        const out = await runner.refreshArtifact(owner, artifactId);
        console.log(JSON.stringify(out, null, 2));
        return;
      }

      case "purge": {
        const artifactId = argv[1];
        if (!artifactId?.trim())
          throw new Error("purge <artifactId> [--confirm TOKEN] requires artifactId");
        const { hub, owner } = openStore();
        const plan = hub.planPurge(owner, artifactId);
        const confirm = flag("confirm");
        if (!confirm) {
          console.log(JSON.stringify({ mode: "dry_run_plan", plan }, null, 2));
          return;
        }
        const receipt = await hub.executePurge(owner, artifactId, confirm);
        const purged = receipt.stateReached === "wal_purged";
        console.log(JSON.stringify({ mode: purged ? "purged" : "partial", receipt }, null, 2));
        if (!purged) process.exitCode = 1;
        return;
      }

      case "eval": {
        const suite = flag("suite") ?? "default";
        if (suite !== "default" && suite !== "meetings" && suite !== "all") {
          throw new RangeError("--suite must be one of: default, meetings, all");
        }
        if (suite === "meetings") {
          const meetings = await runMeetingsRecallEval();
          console.log(JSON.stringify(meetings, null, 2));
          if (!meetings.passed) process.exitCode = 1;
          return;
        }
        const { hub, owner } = openStore();
        if (suite === "default") {
          const report = await runStudioEvalSuite(hub, owner);
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        const defaultReport = await runStudioEvalSuite(hub, owner);
        const meetingsReport = await runMeetingsRecallEval();
        console.log(JSON.stringify({ default: defaultReport, meetings: meetingsReport }, null, 2));
        if (!meetingsReport.passed) process.exitCode = 1;
        return;
      }

      case "mcp": {
        const { hub, owner } = openStore();
        const runner = new IngestJobRunner({ hub });
        const dispatcher = new StudioMcpDispatcher({ hub, runner });
        const principal = hasFlag("owner") ? owner : buildAgentPrincipal(agentScopes);
        await new Promise<void>((resolveDone) => {
          startMcpStdioTransport({
            dispatcher,
            principal,
            onClose: () => resolveDone(),
          });
        });
        await runner.drain();
        return;
      }

      case "org": {
        const openDirectory = () => {
          const { studioDb, owner } = openStore();
          return new OrgDirectory(studioDb.db, { actor: `cli:${owner.id}` });
        };
        console.log(JSON.stringify(runOrgCommand(openDirectory, argv, flag), null, 2));
        return;
      }

      case "serve": {
        const port = Number.parseInt(flag("port") ?? "4318", 10);
        const publicOrigin = flag("public-origin");
        const publicUi = hasFlag("public-ui");
        if (publicUi && publicOrigin === undefined) {
          throw new Error("--public-ui requires --public-origin");
        }
        const rawOwner = flag("token") ?? process.env["RELEMBRA_STUDIO_TOKEN"];
        let ownerToken: string;
        if (rawOwner !== undefined) {
          ownerToken = rawOwner.trim();
          if (ownerToken === "") {
            throw new Error("owner token must be non-empty");
          }
        } else {
          ownerToken = generateCsprngToken();
        }
        const rawAgent = flag("agent-token") ?? process.env["RELEMBRA_STUDIO_AGENT_TOKEN"];
        let mcpAgentToken: string;
        if (rawAgent !== undefined) {
          mcpAgentToken = rawAgent.trim();
          if (mcpAgentToken === "") {
            throw new Error("agent token must be non-empty");
          }
          if (mcpAgentToken === ownerToken) {
            throw new Error("agent token must differ from owner token");
          }
        } else {
          mcpAgentToken = generateCsprngToken();
          while (mcpAgentToken === ownerToken) {
            mcpAgentToken = generateCsprngToken();
          }
        }
        const { studioDb, hub, owner } = openStore();
        const tokenStore = new TokenPolicyStore();
        tokenStore.register(ownerToken, owner);
        tokenStore.register(mcpAgentToken, buildAgentPrincipal(agentScopes));
        const handle = await startStudioHttpServer({
          hub,
          tokenStore,
          host: "127.0.0.1",
          port: Number.isFinite(port) ? port : 4318,
          evalHandlers: {
            runEvalSuite: runStudioEvalSuite,
            listEvalRuns,
          },
          orgDirectory: new OrgDirectory(studioDb.db, { actor: `cli:${owner.id}` }),
          publicOrigin,
          publicUi,
        });
        const launchedBrowser = hasFlag("open");
        if (launchedBrowser) {
          const code = handle.issueLaunchCode(ownerToken, 60_000);
          const browserUrl = `${handle.url}/auth/launch?code=${encodeURIComponent(code)}`;
          const browserChoice = (flag("browser") ?? "").toLowerCase();
          const chromeApp = "/Applications/Google Chrome.app";
          const openArgs =
            browserChoice === "chrome" && existsSync(chromeApp)
              ? ["-a", "Google Chrome", browserUrl]
              : [browserUrl];
          const opener = spawn("open", openArgs, { detached: true, stdio: "ignore" });
          opener.unref();
        }
        console.log(
          JSON.stringify({
            status: "listening",
            url: handle.url,
            ...(publicOrigin !== undefined ? { publicOrigin, publicUi } : {}),
            dbPath,
            vaultDir,
            tokenHint: formatTokenHint(ownerToken),
            ownerTokenHint: formatTokenHint(ownerToken),
            agentTokenHint: formatTokenHint(mcpAgentToken),
            hasUi: existsSync(
              join(dirname(import.meta.url.replace("file://", "")), "..", "ui", "index.html"),
            ),
            launchedBrowser,
          }),
        );
        // Never print raw CSPRNG secret tokens in logs unless --print-token is explicitly passed by local caller!
        if (hasFlag("print-token")) {
          const printPayload: Record<string, unknown> = {
            bearerToken: ownerToken,
            ownerBearerToken: ownerToken,
            mcpAgentToken,
          };
          if (!launchedBrowser) {
            const code = handle.issueLaunchCode(ownerToken, 60_000);
            printPayload["launchUrl"] =
              `${handle.url}/auth/launch?code=${encodeURIComponent(code)}`;
          }
          console.log(JSON.stringify(printPayload));
        }
        await new Promise<void>((resolveStop) => {
          const shutdown = () => {
            void handle.close().then(() => resolveStop());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return;
      }

      default:
        throw new Error(`Unknown command "${cmd}". Run "relembra-studio --help".`);
    }
  } finally {
    await opened?.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
