#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { IngestJobRunner } from "../connectors/runner.js";
import { openStudioDatabase, type StudioDatabase } from "../db/database.js";
import { assertValidWhySaved, StudioHub } from "../db/hub.js";
import { listEvalRuns, runStudioEvalSuite } from "../eval/suite.js";
import { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import { startMcpStdioTransport } from "../mcp/stdio.js";
import { OrgDirectory } from "../org/directory.js";
import { formatTokenHint, generateCsprngToken, TokenPolicyStore } from "../security/policy.js";
import { startSsrfPinningProxy } from "../security/ssrf.js";
import { startStudioHttpServer } from "../server/http.js";
import type { Modality, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";
import { parseArgs } from "./args.js";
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
  init [--db path | --use-relembra] [--vault dir]  Inicializa SQLite v3.1 e cofre privado
  serve [--port 4318] [--use-relembra] [--open [--browser chrome]] [--token tok]
        [--public-origin https://brain.empresa.com [--public-ui]]
                                               Inicia servidor HTTP/SSE/MCP/UI (127.0.0.1)
  mcp [--scope research/global] [--use-relembra | --db ...]
                                               Executa transporte MCP 2026-07-28 via stdio
  add [--url u | --text t | --file f] --why .. Captura artefato ou nota com why_saved obrigatório
  search <query> [--scope s] [--limit 10]      Busca lexical isolada com citações exatas
  brief <topic> [--scope s] [--budget 9500]    Compila bloco <knowledge_brief> XML CaMeL
  refresh <artifactId>                         Verifica upstream (ETag / git ls-remote)
  purge <artifactId> [--confirm TOKEN]         Planeja ou executa apagamento em 4 estados
  eval [--json]                                Executa suíte de 40 perguntas × 13 categorias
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

  const options = parseArgs(process.argv.slice(2));
  const { argv, flag, hasFlag } = options;
  const { dbPath, vaultDir } = resolvePaths(options);
  const gitScope = hasFlag("git-scope");
  const manualScope = flag("scope");
  if (manualScope?.trim() === "") throw new Error("--scope exige um nome");
  if (gitScope && (manualScope !== undefined || hasFlag("owner"))) {
    throw new Error("--git-scope não aceita --scope ou --owner");
  }
  if (gitScope && !["add", "search", "brief", "mcp", "mcp-config"].includes(cmd)) {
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
        const result = {
          ok,
          dbPath,
          vaultDir,
          integrity,
          ...(cmd === "doctor" && { cemeteryRows: hub.getCemeteryStats(owner).length }),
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
        const whySaved = flag("why") ?? flag("why-saved");
        const modality = flag("modality") as Modality | undefined;
        if (!whySaved?.trim()) {
          throw new Error("--why <motivo >= 12 chars> is required");
        }
        assertValidWhySaved(whySaved);
        if (!url?.trim() && !filePath?.trim() && !text?.trim()) {
          throw new Error("add requires --url, --file or --text");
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
        console.log(JSON.stringify({ mode: "purged", receipt }, null, 2));
        return;
      }

      case "eval": {
        const { hub, owner } = openStore();
        const report = await runStudioEvalSuite(hub, owner);
        console.log(JSON.stringify(report, null, 2));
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
