#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { IngestJobRunner } from "../connectors/runner.js";
import { openStudioDatabase } from "../db/database.js";
import { StudioHub } from "../db/hub.js";
import { listEvalRuns, runStudioEvalSuite } from "../eval/suite.js";
import { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import { startMcpStdioTransport } from "../mcp/stdio.js";
import { OrgDirectory } from "../org/directory.js";
import { formatTokenHint, generateCsprngToken, TokenPolicyStore } from "../security/policy.js";
import { startStudioHttpServer } from "../server/http.js";
import type { Modality, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";
import { ORG_HELP, runOrgCommand } from "./org.js";

function getFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return undefined;
}

/**
 * Options that take a value (read with `getFlag` here or `flag` in `org.ts`): the argument after
 * each one is its value, never a flag. `test/ui-console.test.ts` keeps this list complete.
 */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--access",
  "--agent-token",
  "--browser",
  "--budget",
  "--confirm",
  "--csv",
  "--db",
  "--email",
  "--file",
  "--idle-days",
  "--kind",
  "--label",
  "--limit",
  "--member",
  "--modality",
  "--name",
  "--offset",
  "--op-id",
  "--port",
  "--public-origin",
  "--scope",
  "--slug",
  "--status",
  "--team",
  "--teams",
  "--text",
  "--title",
  "--token",
  "--ttl-days",
  "--url",
  "--vault",
  "--why",
  "--why-saved",
]);

function hasFlag(argv: readonly string[], name: string): boolean {
  // `--token --public-ui` passes the token "--public-ui"; it must not also switch the UI on. Walk
  // left to right so a value that merely looks like an option (`--token --text`) is skipped once.
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) return true;
    if (arg !== undefined && VALUE_FLAGS.has(arg)) i += 1;
  }
  return false;
}

function resolvePaths(argv: readonly string[]): {
  readonly dbPath: string;
  readonly vaultDir: string;
} {
  const studioHome = join(homedir(), ".relembra-studio");
  const useRelembra = hasFlag(argv, "use-relembra");
  const relembraHome = process.env["RELEMBRA_HOME"] ?? join(homedir(), ".relembra");
  const explicitDb = getFlag(argv, "db");
  const dbPath = resolve(
    explicitDb ??
      (useRelembra
        ? join(relembraHome, "relembra.db")
        : (process.env["RELEMBRA_STUDIO_DB"] ?? join(studioHome, "studio.db"))),
  );
  const vaultDir = resolve(
    getFlag(argv, "vault") ??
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
  init [--db path | --use-relembra] [--vault dir]  Inicializa SQLite v3.1 e cofre privado
  serve [--port 4318] [--use-relembra] [--open [--browser chrome]] [--token tok]
        [--public-origin https://brain.empresa.com [--public-ui]]
                                               Inicia servidor HTTP/SSE/MCP/UI (127.0.0.1)
  mcp [--scope research/global] [--use-relembra | --db ...]
                                               Executa transporte MCP 2026-07-28 via stdio
  add [--url u | --text t | --file f] --why .. Captura artefato ou nota com why_saved obrigatório
  search <query> [--scope s] [--limit 10]      Busca lexical isolada com citações exatas
  brief <topic> [--budget 9500]                Compila bloco <knowledge_brief> XML CaMeL
  refresh <artifactId>                         Verifica upstream (ETag / git ls-remote)
  purge <artifactId> [--confirm TOKEN]         Planeja ou executa apagamento em 4 estados
  eval [--json]                                Executa suíte de 40 perguntas × 13 categorias
  doctor [--use-relembra | --db ...]           Verifica integridade SQLite/FTS5/PRAGMAs
  mcp-config [--port 4318]                     Imprime snippets copiáveis (Claude/Codex/mncode)

Modo Empresa (diretório de pessoas, times, concessões por escopo e tokens individuais):
${ORG_HELP}
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  const { dbPath, vaultDir } = resolvePaths(argv);
  const scope = getFlag(argv, "scope") ?? "research/global";
  const agentScopes = [...new Set(["research/global", scope])];

  if (cmd === "mcp-config") {
    const port = getFlag(argv, "port") ?? "4318";
    const snippet = {
      mcpServers: {
        "relembra-studio-stdio": {
          command: "relembra-studio",
          args: ["mcp", "--db", dbPath, "--scope", scope],
        },
        "relembra-studio-http": {
          type: "http",
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { Authorization: "Bearer <COLE_SEU_MCP_AGENT_TOKEN>" },
        },
      },
    };
    console.log(JSON.stringify(snippet, null, 2));
    return;
  }

  const studioDb = openStudioDatabase({ dbPath, vaultDir });
  const hub = new StudioHub({ studioDb });
  const owner = buildOwnerPrincipal(discoverOwnerScopes(studioDb.db, scope));

  try {
    switch (cmd) {
      case "init": {
        const integrity = studioDb.checkIntegrity();
        console.log(
          JSON.stringify(
            { ok: true, dbPath, vaultDir, integrity },
            null,
            hasFlag(argv, "json") ? 0 : 2,
          ),
        );
        return;
      }

      case "doctor": {
        const integrity = studioDb.checkIntegrity();
        const cemetery = hub.getCemeteryStats(owner);
        console.log(
          JSON.stringify(
            {
              ok:
                integrity.dbOk &&
                integrity.ftsOk &&
                integrity.foreignKeys === 1 &&
                integrity.secureDelete === 1,
              dbPath,
              vaultDir,
              integrity,
              cemeteryRows: cemetery.length,
            },
            null,
            2,
          ),
        );
        return;
      }

      case "add": {
        const url = getFlag(argv, "url");
        const filePath = getFlag(argv, "file");
        const text = getFlag(argv, "text");
        const title = getFlag(argv, "title");
        const whySaved = getFlag(argv, "why") ?? getFlag(argv, "why-saved");
        const modality = getFlag(argv, "modality") as Modality | undefined;
        if (!whySaved) {
          throw new Error("--why <motivo >= 12 chars> is required");
        }
        const allowedImportDirs = filePath ? [realpathSync(dirname(resolve(filePath)))] : undefined;
        const runner = new IngestJobRunner({
          hub,
          defaultRuntime: {
            ...(hasFlag(argv, "allow-loopback") ? { allowLoopbackForTests: true } : {}),
            ...(allowedImportDirs ? { allowedImportDirs } : {}),
          },
        });
        const res = await runner.submitAndWait(owner, {
          scope,
          opId: getFlag(argv, "op-id") ?? `cli_${Date.now()}`,
          modality,
          url,
          filePath,
          title,
          text,
          whySaved,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      case "search": {
        const query = argv.slice(1).find((a) => !a.startsWith("--"));
        if (!query) throw new Error("search <query> requires query string");
        const limit = Number.parseInt(getFlag(argv, "limit") ?? "10", 10);
        const res = await hub.search(owner, {
          query,
          scopes: owner.readable,
          limit: Number.isFinite(limit) ? limit : 10,
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      case "brief": {
        const topic = argv.slice(1).find((a) => !a.startsWith("--"));
        if (!topic) throw new Error("brief <topic> requires topic string");
        const budget = Number.parseInt(getFlag(argv, "budget") ?? "9500", 10);
        const searchRes = await hub.search(owner, {
          query: topic,
          scopes: owner.readable,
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
        if (!artifactId) throw new Error("refresh <artifactId> requires artifactId");
        const runner = new IngestJobRunner({ hub });
        const out = await runner.refreshArtifact(owner, artifactId);
        console.log(JSON.stringify(out, null, 2));
        return;
      }

      case "purge": {
        const artifactId = argv[1];
        if (!artifactId)
          throw new Error("purge <artifactId> [--confirm TOKEN] requires artifactId");
        const plan = hub.planPurge(owner, artifactId);
        const confirm = getFlag(argv, "confirm");
        if (!confirm) {
          console.log(JSON.stringify({ mode: "dry_run_plan", plan }, null, 2));
          return;
        }
        const receipt = await hub.executePurge(owner, artifactId, confirm);
        console.log(JSON.stringify({ mode: "purged", receipt }, null, 2));
        return;
      }

      case "eval": {
        const report = await runStudioEvalSuite(hub, owner);
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      case "mcp": {
        const runner = new IngestJobRunner({ hub });
        const dispatcher = new StudioMcpDispatcher({ hub, runner });
        const principal = hasFlag(argv, "owner") ? owner : buildAgentPrincipal(agentScopes);
        await new Promise<void>((resolveDone) => {
          startMcpStdioTransport({
            dispatcher,
            principal,
            onClose: () => resolveDone(),
          });
        });
        return;
      }

      case "org": {
        const org = new OrgDirectory(studioDb.db, { actor: `cli:${owner.id}` });
        console.log(
          JSON.stringify(
            runOrgCommand(org, argv, (name) => getFlag(argv, name)),
            null,
            2,
          ),
        );
        return;
      }

      case "serve": {
        const port = Number.parseInt(getFlag(argv, "port") ?? "4318", 10);
        const publicOrigin = getFlag(argv, "public-origin");
        const publicUi = hasFlag(argv, "public-ui");
        if (publicUi && publicOrigin === undefined) {
          throw new Error("--public-ui requires --public-origin");
        }
        const rawOwner = getFlag(argv, "token") ?? process.env["RELEMBRA_STUDIO_TOKEN"];
        let ownerToken: string;
        if (rawOwner !== undefined) {
          ownerToken = rawOwner.trim();
          if (ownerToken === "") {
            throw new Error("owner token must be non-empty");
          }
        } else {
          ownerToken = generateCsprngToken();
        }
        const rawAgent = getFlag(argv, "agent-token") ?? process.env["RELEMBRA_STUDIO_AGENT_TOKEN"];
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
        const launchedBrowser = hasFlag(argv, "open");
        if (launchedBrowser) {
          const code = handle.issueLaunchCode(ownerToken, 60_000);
          const browserUrl = `${handle.url}/auth/launch?code=${encodeURIComponent(code)}`;
          const browserChoice = (getFlag(argv, "browser") ?? "").toLowerCase();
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
        if (hasFlag(argv, "print-token")) {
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
    await studioDb.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
