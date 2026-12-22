import { describe, expect, setSystemTime, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { MemoryNotFoundError } from "relembra";
import { buildLocalNotePayload } from "../src/connectors/note.js";
import type { ConnectorRuntimeOptions } from "../src/connectors/types.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { STUDIO_TOOL_MANIFEST } from "../src/mcp/manifest.js";
import {
  DAY_MS,
  DEFAULT_ORG_TOKEN_IDLE_DAYS,
  DEFAULT_ORG_TOKEN_TTL_DAYS,
  OrgDirectory,
  OrgDirectoryError,
} from "../src/org/directory.js";
import { generateCsprngToken, hashBearerToken, TokenPolicyStore } from "../src/security/policy.js";
import { type StudioHttpServerHandle, startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = join(root, "src", "cli", "main.ts");
const TEST_TIMEOUT_MS = 240_000;

const CANARY_POA = "CANARIO_POA_7391";
const CANARY_SP = "CANARIO_SP_5512";
const CANARY_OWNER = "SEGREDO_PESSOAL_DONO_9040";
const CANARY_ALL = "PLAYBOOK_GERAL_1010";
/**
 * Search terms for the canaries, written with spaces. Responses echo the query back, so a query
 * holding the literal canary would make "the response does not contain it" unprovable; the
 * spaced form matches the same indexed tokens and only stored content can carry the literal.
 */
const asQuery = (...canaries: string[]): string =>
  canaries.map((canary) => canary.replaceAll("_", " ")).join(" ");
const SCOPE_ALL = "empresa/geral";
const SCOPE_POA = "empresa/unidade-poa";
const SCOPE_SP = "empresa/unidade-sp";
const OWNER_SCOPES = ["research/global", "global", SCOPE_ALL, SCOPE_POA, SCOPE_SP];

function ownerPrincipal(): StudioPrincipal {
  return {
    id: "dona",
    readable: [...OWNER_SCOPES],
    writable: [...OWNER_SCOPES],
    promotable: [...OWNER_SCOPES],
    owned: [...OWNER_SCOPES],
    pinnable: [...OWNER_SCOPES],
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "cli", harness: "test", model: "local", host: "localhost" },
  };
}

function seedDoc(
  hub: StudioHub,
  owner: StudioPrincipal,
  scope: string,
  slug: string,
  title: string,
  text: string,
) {
  const payload = buildLocalNotePayload({
    modality: "local_doc",
    title,
    text,
    canonicalKey: `doc:${slug}`,
  });
  if (payload.kind !== "ok") throw new Error("expected ok payload");
  return hub.ingestExtractedArtifact(owner, {
    ...payload.data,
    opId: `seed-${slug}`,
    scope,
    rawSubmittedRef: `file:///acervo/${slug}.md`,
    whySaved: "Documento semente do acervo corporativo de teste",
    extractorUsed: payload.extractorUsed,
    ssrfPolicyOk: true,
  });
}

interface Fixture {
  readonly dir: string;
  readonly dbPath: string;
  readonly vaultDir: string;
  readonly hub: StudioHub;
  readonly owner: StudioPrincipal;
  readonly ownerToken: string;
  readonly org: OrgDirectory;
  readonly srv: StudioHttpServerHandle;
  readonly db: ReturnType<typeof openStudioDatabase>;
}

async function withCompany(
  fn: (fx: Fixture) => Promise<void>,
  serverOptions: {
    readonly publicOrigin?: string;
    readonly connectorRuntime?: ConnectorRuntimeOptions;
  } = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rst-org-"));
  const dbPath = join(dir, "studio.db");
  const vaultDir = join(dir, "vault");
  const db = openStudioDatabase({ dbPath, vaultDir });
  try {
    const hub = new StudioHub({ studioDb: db });
    const owner = ownerPrincipal();
    const ownerToken = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(ownerToken, owner);
    const org = new OrgDirectory(db.db, { actor: "test-owner" });
    const srv = await startStudioHttpServer({
      hub,
      tokenStore,
      host: "127.0.0.1",
      port: 0,
      orgDirectory: org,
      orgRevalidateMs: 25,
      ...serverOptions,
    });
    try {
      await fn({ dir, dbPath, vaultDir, hub, owner, ownerToken, org, srv, db });
    } finally {
      await srv.close();
    }
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function api(
  srv: StudioHttpServerHandle,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly text: string; readonly json: unknown }> {
  const resp = await fetch(`${srv.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await resp.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: resp.status, text, json };
}

let rpcSeq = 0;
async function mcpTool(
  srv: StudioHttpServerHandle,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }> {
  rpcSeq += 1;
  const out = await api(srv, token, "POST", "/mcp", {
    jsonrpc: "2.0",
    id: rpcSeq,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = (out.json as { result?: { isError?: boolean }; error?: unknown } | null) ?? {};
  return {
    status: out.status,
    text: out.text,
    isError: result.error !== undefined || result.result?.isError === true,
  };
}

function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Opens an SSE stream and flips `ended` when the server closes it. */
async function openSse(srv: StudioHttpServerHandle, token: string) {
  const ac = new AbortController();
  const resp = await fetch(`${srv.url}/api/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  const reader = resp.body?.getReader();
  if (resp.status !== 200 || !reader) throw new Error(`SSE open failed: ${resp.status}`);
  const decoder = new TextDecoder();
  const state = { text: "", ended: false };
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        state.text += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      // aborted by the test
    }
    state.ended = true;
  })();
  return { state, abort: () => ac.abort() };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function runCli(args: readonly string[]): Promise<{ readonly code: number; readonly out: string }> {
  const env = { ...process.env };
  delete env["NODE_OPTIONS"];
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      ["run", cliEntry, ...args],
      { cwd: root, env, encoding: "utf8", timeout: 180_000 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolveRun({ code, out: `${stdout}${code === 0 ? "" : stderr}` });
      },
    );
  });
}

function seedCompany(fx: Fixture) {
  const { hub, owner, org } = fx;
  seedDoc(
    hub,
    owner,
    SCOPE_ALL,
    "playbook-onboarding",
    "Playbook de onboarding",
    `Todo cliente novo passa pelo kickoff em até cinco dias úteis. Marcador ${CANARY_ALL}.`,
  );
  const poaDoc = seedDoc(
    hub,
    owner,
    SCOPE_POA,
    "contrato-poa",
    "Contrato da unidade POA",
    `Reajuste anual pelo IPCA com teto de seis por cento. Marcador ${CANARY_POA}.`,
  );
  const spDoc = seedDoc(
    hub,
    owner,
    SCOPE_SP,
    "contrato-sp",
    "Contrato da unidade SP",
    `Cláusula de exclusividade regional por doze meses. Marcador ${CANARY_SP}.`,
  );

  const ana = org.addMember({ email: "ana@empresa.test", displayName: "Ana Souza" });
  const bruno = org.addMember({ email: "bruno@empresa.test", displayName: "Bruno Lima" });
  const carla = org.addMember({ email: "carla@empresa.test", displayName: "Carla Dias" });
  org.createTeam({ slug: "todos", name: "Empresa inteira" });
  org.createTeam({ slug: "poa", name: "Unidade POA" });
  org.createTeam({ slug: "sp", name: "Unidade SP" });
  for (const m of [ana, bruno]) org.addTeamMember("todos", m.id);
  org.addTeamMember("poa", ana.id);
  org.addTeamMember("sp", bruno.id);
  org.grant({ team: "todos", scope: SCOPE_ALL, access: "read" });
  org.grant({ team: "poa", scope: SCOPE_POA, access: "write" });
  org.grant({ team: "sp", scope: SCOPE_SP, access: "read" });

  return {
    ana,
    bruno,
    carla,
    poaDoc,
    spDoc,
    anaToken: org.issueToken(ana.id, { kind: "agent", label: "claude" }).token,
    brunoToken: org.issueToken(bruno.id, { kind: "human", label: "navegador" }).token,
    carlaToken: org.issueToken(carla.id).token,
  };
}

describe("Relembra Studio company mode: member directory, per-person access and offboarding", () => {
  test(
    "member tokens see only granted scopes and are denied on every owner surface over HTTP and MCP",
    async () => {
      await withCompany(async (fx) => {
        const { srv, hub, owner, ownerToken } = fx;
        const c = seedCompany(fx);
        await hub.relembra.note(owner, {
          scope: "global",
          text: `Nota pessoal do dono: ${CANARY_OWNER}`,
          opId: "owner-private-note",
          provenance: { ...owner.provenance, trust: "owner" },
        });

        // Effective principal: write implies read, nothing owned, agent trust ceiling.
        const me = await api(srv, c.anaToken, "GET", "/api/me");
        expect(me.status).toBe(200);
        expect(me.json).toEqual({
          id: `member:${c.ana.id}`,
          actorKind: "agent",
          trustCeiling: "agent",
          cleanRoomMode: "strict_mit",
          readable: [SCOPE_ALL, SCOPE_POA],
          writable: [SCOPE_POA],
          owned: [],
          displayName: "Ana Souza",
        });
        const brunoMe = await api(srv, c.brunoToken, "GET", "/api/me");
        expect((brunoMe.json as { actorKind: string }).actorKind).toBe("human");
        expect((brunoMe.json as { writable: string[] }).writable).toEqual([]);
        const carlaMe = await api(srv, c.carlaToken, "GET", "/api/me");
        expect((carlaMe.json as { readable: string[] }).readable).toEqual([]);

        // Search isolation between two units that share a company-wide scope.
        const anaSearch = await api(srv, c.anaToken, "POST", "/api/search", {
          query: asQuery(CANARY_POA, CANARY_SP, CANARY_ALL),
        });
        expect(anaSearch.status).toBe(200);
        expect(anaSearch.text).toContain(CANARY_POA);
        expect(anaSearch.text).toContain(CANARY_ALL);
        expect(anaSearch.text).not.toContain(CANARY_SP);

        const brunoSearch = await api(srv, c.brunoToken, "POST", "/api/search", {
          query: asQuery(CANARY_POA, CANARY_SP),
        });
        expect(brunoSearch.text).toContain(CANARY_SP);
        expect(brunoSearch.text).not.toContain(CANARY_POA);

        const carlaSearch = await api(srv, c.carlaToken, "POST", "/api/search", {
          query: asQuery(CANARY_POA, CANARY_SP, CANARY_ALL),
        });
        expect(carlaSearch.text).not.toContain(CANARY_POA);
        expect(carlaSearch.text).not.toContain(CANARY_SP);
        expect(carlaSearch.text).not.toContain(CANARY_ALL);

        const foreignScope = await api(srv, c.anaToken, "POST", "/api/search", {
          query: asQuery(CANARY_SP),
          scopes: [SCOPE_SP],
        });
        expect(foreignScope.status).toBe(403);

        // Write grants: Ana writes to her unit, Bruno (read-only) cannot write anywhere.
        const anaIngest = await api(srv, c.anaToken, "POST", "/api/ingest", {
          scope: SCOPE_POA,
          title: "Ata da reunião POA",
          text: "Decisão: renovar o contrato em março. Marcador ATA_POA_2020.",
          whySaved: "Registrar a decisão da reunião semanal da unidade",
        });
        expect(anaIngest.status).toBe(201);
        for (const scope of [SCOPE_SP, SCOPE_ALL, "global", "research/global"]) {
          const denied = await api(srv, c.anaToken, "POST", "/api/ingest", {
            scope,
            title: "Tentativa fora do escopo",
            text: "Conteúdo que não deve ser gravado fora do escopo concedido.",
            whySaved: "Tentativa de escrita fora do escopo concedido",
          });
          expect(denied.status).toBe(403);
        }
        const brunoIngest = await api(srv, c.brunoToken, "POST", "/api/ingest", {
          scope: SCOPE_SP,
          title: "Tentativa somente leitura",
          text: "Bruno tem apenas leitura e não pode gravar.",
          whySaved: "Tentativa de escrita com concessão somente leitura",
        });
        expect(brunoIngest.status).toBe(403);
        const fileImport = await api(srv, c.anaToken, "POST", "/api/ingest", {
          scope: SCOPE_POA,
          filePath: "/etc/hosts",
          whySaved: "Tentativa de importar arquivo local do servidor",
        });
        expect(fileImport.status).toBeGreaterThanOrEqual(400);

        // Owner-only surfaces are closed to members, human token included.
        for (const token of [c.anaToken, c.brunoToken]) {
          const scope = token === c.anaToken ? SCOPE_POA : SCOPE_SP;
          const artifactId = token === c.anaToken ? c.poaDoc.artifact.id : c.spDoc.artifact.id;
          const denials = [
            await api(srv, token, "PUT", `/api/policies/${encodeURIComponent(scope)}`, {
              allowExternalApis: true,
            }),
            await api(srv, token, "POST", "/api/purge/plan", { artifactId }),
            await api(srv, token, "POST", "/api/purge/execute", {
              artifactId,
              confirmToken: "0".repeat(16),
            }),
            await api(srv, token, "GET", "/api/eval/runs"),
            await api(srv, token, "POST", "/api/eval/run", {}),
            await api(srv, token, "GET", "/api/relembra/wake?scope=global"),
            await api(srv, token, "POST", "/api/relembra/find", {
              query: asQuery(CANARY_OWNER),
              scope: "global",
            }),
          ];
          for (const d of denials) expect(d.status).toBe(403);
        }

        // A member can propose a fact in a writable scope, but only the owner promotes it.
        const hit = (
          (await api(srv, c.anaToken, "POST", "/api/search", { query: asQuery(CANARY_POA) }))
            .json as {
            hits: { itemId: string; spanId: string }[];
          }
        ).hits[0];
        if (!hit) throw new Error("expected a POA hit");
        const proposed = await api(srv, c.anaToken, "POST", "/api/facts", {
          scope: SCOPE_POA,
          itemId: hit.itemId,
          spanId: hit.spanId,
          proposedText: "Reajuste anual pelo IPCA com teto de 6%.",
        });
        expect(proposed.status).toBe(201);
        const factId = (proposed.json as { fact: { id: string } }).fact.id;
        const memberApprove = await api(
          srv,
          c.anaToken,
          "POST",
          `/api/facts/${encodeURIComponent(factId)}/approve`,
          {},
        );
        expect(memberApprove.status).toBe(403);
        const ownerApprove = await api(
          srv,
          ownerToken,
          "POST",
          `/api/facts/${encodeURIComponent(factId)}/approve`,
          {},
        );
        expect(ownerApprove.status).toBe(200);

        // The promoted memory sits in a scope Ana can write to, and it is still not hers to retract.
        const promotedMemoryId = (ownerApprove.json as { promoted: { memoryId: string } }).promoted
          .memoryId;
        const memberRetract = await mcpTool(srv, c.anaToken, "retract", {
          memoryId: promotedMemoryId,
        });
        expect(memberRetract.isError).toBe(true);
        const stillLive = await hub.relembra.zoom(owner, { memoryId: promotedMemoryId });
        expect(stillLive.status).toBe("live");

        // Audit: a member reads only their own trail, even inside a shared scope.
        await api(srv, c.brunoToken, "POST", "/api/search", { query: asQuery(CANARY_ALL) });
        const anaAudit = (await api(srv, c.anaToken, "GET", "/api/audit")).json as {
          audit: { actor: string }[];
        };
        expect(anaAudit.audit.length).toBeGreaterThan(0);
        expect(new Set(anaAudit.audit.map((a) => a.actor))).toEqual(
          new Set([`member:${c.ana.id}`]),
        );
        const ownerAudit = (await api(srv, ownerToken, "GET", "/api/audit")).json as {
          audit: { actor: string }[];
        };
        const ownerActors = new Set(ownerAudit.audit.map((a) => a.actor));
        expect(ownerActors.has(`member:${c.ana.id}`)).toBe(true);
        expect(ownerActors.has(`member:${c.bruno.id}`)).toBe(true);

        // MCP: the per-person endpoint is confined to the same grants.
        const discover = await api(srv, c.anaToken, "POST", "/mcp", {
          jsonrpc: "2.0",
          id: 9001,
          method: "server/discover",
        });
        expect(
          (discover.json as { result: { principal: { readable: string[] } } }).result.principal
            .readable,
        ).toEqual([SCOPE_ALL, SCOPE_POA]);
        const mcpSearch = await mcpTool(srv, c.anaToken, "kb_search", {
          query: asQuery(CANARY_POA, CANARY_SP),
        });
        expect(mcpSearch.isError).toBe(false);
        expect(mcpSearch.text).toContain(CANARY_POA);
        expect(mcpSearch.text).not.toContain(CANARY_SP);
        const mcpDenied = [
          await mcpTool(srv, c.anaToken, "kb_search", {
            query: asQuery(CANARY_SP),
            scopes: [SCOPE_SP],
          }),
          await mcpTool(srv, c.anaToken, "kb_zoom", { artifactId: c.spDoc.artifact.id }),
          await mcpTool(srv, c.anaToken, "kb_refresh", { artifactId: c.spDoc.artifact.id }),
          await mcpTool(srv, c.anaToken, "wake", { scope: "global" }),
          await mcpTool(srv, c.anaToken, "find", {
            query: asQuery(CANARY_OWNER),
            scope: "global",
          }),
          await mcpTool(srv, c.anaToken, "note", { scope: "global", text: "nota indevida" }),
          await mcpTool(srv, c.anaToken, "note", { scope: SCOPE_ALL, text: "nota indevida" }),
          await mcpTool(srv, c.anaToken, "note", {
            scope: SCOPE_POA,
            text: "nota fixada indevida",
            pinned: true,
          }),
          await mcpTool(srv, c.anaToken, "kb_ingest", {
            scope: SCOPE_SP,
            opId: "mcp-foreign-ingest",
            whySaved: "Tentativa de ingestão em escopo alheio",
            text: "conteúdo indevido",
          }),
        ];
        for (const d of mcpDenied) expect(d.isError).toBe(true);

        // A dossier or matrix slug in a foreign scope answers exactly like a missing one, and it
        // cannot shadow the member's own slug of the same name.
        const spHit = (
          (await api(srv, ownerToken, "POST", "/api/search", { query: asQuery(CANARY_SP) }))
            .json as { hits: { itemId: string; spanId: string }[] }
        ).hits[0];
        if (!spHit) throw new Error("expected an SP hit");
        const matrixArgs = (scope: string, artifactId: string, src: typeof spHit) => ({
          action: "upsert",
          scope,
          slug: "plano-2027",
          title: "Plano 2027",
          criteria: ["reajuste"],
          cells: [
            {
              artifactId,
              criterionKey: "reajuste",
              valueText: "Conforme contrato",
              verdictStatus: "verified",
              itemId: src.itemId,
              spanId: src.spanId,
            },
          ],
        });
        const dossierArgs = (scope: string, src: typeof spHit) => ({
          action: "compile",
          scope,
          slug: "plano-2027",
          title: "Plano 2027",
          bodyMarkdown: "Resumo do plano.",
          claims: [
            {
              claimText: "O contrato define o reajuste.",
              status: "supported",
              sources: [{ itemId: src.itemId, spanId: src.spanId }],
            },
          ],
        });
        for (const seeded of [
          await mcpTool(
            srv,
            ownerToken,
            "kb_compare",
            matrixArgs(SCOPE_SP, c.spDoc.artifact.id, spHit),
          ),
          await mcpTool(srv, ownerToken, "kb_dossier", dossierArgs(SCOPE_SP, spHit)),
        ]) {
          expect(seeded.isError).toBe(false);
        }
        const normalize = (text: string) => text.replace(/"id":\d+/, '"id":0');
        for (const tool of ["kb_compare", "kb_dossier"]) {
          const foreign = await mcpTool(srv, c.anaToken, tool, {
            action: "get",
            slug: "plano-2027",
          });
          const missing = await mcpTool(srv, c.anaToken, tool, {
            action: "get",
            slug: "slug-que-nao-existe",
          });
          expect(foreign.isError).toBe(true);
          expect(normalize(foreign.text)).toBe(normalize(missing.text));
        }
        for (const own of [
          await mcpTool(
            srv,
            c.anaToken,
            "kb_compare",
            matrixArgs(SCOPE_POA, c.poaDoc.artifact.id, hit),
          ),
          await mcpTool(srv, c.anaToken, "kb_dossier", dossierArgs(SCOPE_POA, hit)),
        ]) {
          expect(own.isError).toBe(false);
        }
        for (const tool of ["kb_compare", "kb_dossier"]) {
          const mine = await mcpTool(srv, c.anaToken, tool, { action: "get", slug: "plano-2027" });
          expect(mine.isError).toBe(false);
          expect(mine.text).toContain(SCOPE_POA);
          expect(mine.text).not.toContain(SCOPE_SP);
        }

        // Sweep: no member-reachable read surface leaks another unit's or the owner's content.
        const forbidden = [CANARY_SP, CANARY_OWNER, c.spDoc.artifact.id];
        const sweep: string[] = [];
        for (const path of [
          "/api/me",
          "/api/artifacts",
          "/api/jobs",
          "/api/dossiers",
          "/api/matrices",
          "/api/facts",
          "/api/policies",
          "/api/audit",
          "/api/cemetery",
          "/api/relembra/stats",
          "/api/relembra/wake",
        ]) {
          sweep.push((await api(srv, c.anaToken, "GET", path)).text);
        }
        const probe = `${asQuery(CANARY_SP, CANARY_OWNER)} exclusividade regional nota pessoal`;
        sweep.push((await api(srv, c.anaToken, "POST", "/api/search", { query: probe })).text);
        sweep.push((await api(srv, c.anaToken, "POST", "/api/brief", { topic: probe })).text);
        sweep.push(
          (await api(srv, c.anaToken, "POST", "/api/relembra/find", { query: probe })).text,
        );
        expect(STUDIO_TOOL_MANIFEST.length).toBe(16);
        for (const tool of STUDIO_TOOL_MANIFEST) {
          const res = await mcpTool(srv, c.anaToken, tool.name, { query: probe, topic: probe });
          sweep.push(res.text);
        }
        for (const body of sweep) {
          for (const needle of forbidden) expect(body).not.toContain(needle);
        }
        const foreignZoom = await api(
          srv,
          c.anaToken,
          "GET",
          `/api/zoom?artifactId=${encodeURIComponent(c.spDoc.artifact.id)}`,
        );
        expect(foreignZoom.status).toBeGreaterThanOrEqual(400);
        expect(foreignZoom.text).not.toContain(CANARY_SP);

        // Unknown and malformed bearer tokens stay unauthorized.
        for (const bad of ["rsm_invalido", "", `${c.anaToken}x`]) {
          expect((await api(srv, bad, "GET", "/api/me")).status).toBe(401);
        }

        // Control for the retract denial above: the same call succeeds for the scope owner.
        const ownerRetract = await mcpTool(srv, ownerToken, "retract", {
          memoryId: promotedMemoryId,
        });
        expect(ownerRetract.isError).toBe(false);
        expect((await hub.relembra.zoom(owner, { memoryId: promotedMemoryId })).status).toBe(
          "retracted",
        );
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "offboarding denies the next call, ends live streams, voids tickets, and revocations apply across processes",
    async () => {
      await withCompany(async (fx) => {
        const { srv, hub, owner, org, db, dbPath, vaultDir } = fx;
        const c = seedCompany(fx);

        // Attachment ticket issued to Ana before she is offboarded.
        const withAttachment = hub.ingestExtractedArtifact(owner, {
          opId: "seed-poa-attachment",
          scope: SCOPE_POA,
          modality: "video",
          canonicalKey: "yt:orgTicketTest",
          rawSubmittedRef: "https://youtu.be/orgTicketTest",
          whySaved: "Anexo para provar que tíquetes morrem no desligamento",
          title: "Treinamento POA",
          items: [
            {
              itemKind: "video_keyframe",
              text: "Slide de treinamento da unidade",
              spans: [
                {
                  ordinal: 0,
                  startOffset: 0,
                  endOffset: 31,
                  text: "Slide de treinamento da unidade",
                  contextHeader: "Treinamento POA | @00:10:slide=1",
                  textHash: "orgkfhash",
                  sectionPath: "@00:10:slide=1",
                  timeStartMs: 10_000,
                  timeEndMs: 12_000,
                  pageNumber: null,
                  filePath: null,
                  symbolName: null,
                  keyframeAttachmentId: "att_org_1",
                },
              ],
              attachments: [
                {
                  id: "att_org_1",
                  sha256: "deadbeef",
                  mime: "image/png",
                  bytes: 14,
                  filename: "slide.png",
                  kind: "image",
                  extractor: "macos_vision",
                  rawData: Buffer.from("PNG_ORG_TICKET"),
                },
              ],
            },
          ],
          extractorUsed: "yt_dlp",
          ssrfPolicyOk: true,
        });
        const zoom = await api(
          srv,
          c.anaToken,
          "GET",
          `/api/zoom?artifactId=${encodeURIComponent(withAttachment.artifact.id)}&requestTicket=1`,
        );
        expect(zoom.status).toBe(200);
        const ticketId = (zoom.json as { tickets: { ticketId: string }[] }).tickets[0]?.ticketId;
        if (!ticketId) throw new Error("expected ticketId");

        // A ticket dies with the grant behind it, even when its holder still reads other scopes.
        org.grant({ member: c.carla.id, scope: SCOPE_POA, access: "read" });
        org.grant({ member: c.carla.id, scope: SCOPE_ALL, access: "read" });
        const carlaTicket = async (): Promise<string> => {
          const out = await api(
            srv,
            c.carlaToken,
            "GET",
            `/api/zoom?artifactId=${encodeURIComponent(withAttachment.artifact.id)}&requestTicket=1`,
          );
          const id = (out.json as { tickets: { ticketId: string }[] }).tickets[0]?.ticketId;
          if (!id) throw new Error("expected a ticket for Carla");
          return id;
        };
        const usedWhileGranted = await carlaTicket();
        const heldAcrossRevocation = await carlaTicket();
        expect((await api(srv, c.carlaToken, "GET", `/tickets/${usedWhileGranted}`)).status).toBe(
          200,
        );
        expect(org.revokeGrant({ member: c.carla.id, scope: SCOPE_POA })).toBe(true);
        expect((await api(srv, c.carlaToken, "GET", "/api/me")).json).toMatchObject({
          readable: [SCOPE_ALL],
        });
        expect(
          (await api(srv, c.carlaToken, "GET", `/tickets/${heldAcrossRevocation}`)).status,
        ).toBe(404);

        const anaStream = await openSse(srv, c.anaToken);
        await waitFor(() => anaStream.state.text.includes("event: snapshot"), "Ana snapshot");

        // Same-process offboarding.
        const disabled = org.disableMember("ana@empresa.test");
        expect(disabled.status).toBe("disabled");
        expect((await api(srv, c.anaToken, "GET", "/api/me")).status).toBe(401);
        expect((await api(srv, c.anaToken, "GET", `/tickets/${ticketId}`)).status).toBe(401);
        expect(
          (
            db.db
              .prepare("SELECT count(*) AS n FROM attachment_ticket WHERE principal_id = ?")
              .get(`member:${c.ana.id}`) as { n: number }
          ).n,
        ).toBe(0);
        await waitFor(() => anaStream.state.ended, "Ana stream closed after offboarding");
        const anaMcp = await api(srv, c.anaToken, "POST", "/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        });
        expect(anaMcp.status).toBe(401);

        // Re-enabling never resurrects old credentials.
        org.enableMember("ana@empresa.test");
        expect((await api(srv, c.anaToken, "GET", "/api/me")).status).toBe(401);
        const anaNewToken = org.issueToken(c.ana.id).token;
        expect((await api(srv, anaNewToken, "GET", "/api/me")).status).toBe(200);

        // Revoking a grant narrows a live stream instead of leaving it on stale scopes.
        const brunoStream = await openSse(srv, c.brunoToken);
        await waitFor(() => brunoStream.state.text.includes("event: snapshot"), "Bruno snapshot");
        srv.sse.publish({
          event: "upsert",
          scope: SCOPE_SP,
          entityKind: "probe",
          data: { id: "antes-da-revogacao" },
        });
        await waitFor(
          () => brunoStream.state.text.includes("antes-da-revogacao"),
          "Bruno receives SP event while granted",
        );
        expect(org.revokeGrant({ team: "sp", scope: SCOPE_SP })).toBe(true);
        const brunoAfter = await api(srv, c.brunoToken, "POST", "/api/search", {
          query: asQuery(CANARY_SP),
        });
        expect(brunoAfter.text).not.toContain(CANARY_SP);
        srv.sse.publish({
          event: "upsert",
          scope: SCOPE_SP,
          entityKind: "probe",
          data: { id: "depois-da-revogacao" },
        });
        srv.sse.publish({
          event: "upsert",
          scope: SCOPE_ALL,
          entityKind: "probe",
          data: { id: "evento-geral" },
        });
        await waitFor(
          () => brunoStream.state.text.includes("evento-geral"),
          "Bruno still receives company-wide events",
        );
        expect(brunoStream.state.text).not.toContain("depois-da-revogacao");

        // Cross-process: the CLI disables Bruno while the server keeps running.
        const cli = await runCli([
          "org",
          "member",
          "disable",
          "bruno@empresa.test",
          "--db",
          dbPath,
          "--vault",
          vaultDir,
        ]);
        expect(cli.code).toBe(0);
        expect((await api(srv, c.brunoToken, "GET", "/api/me")).status).toBe(401);
        await waitFor(() => brunoStream.state.ended, "Bruno stream closed by CLI offboarding");

        // Token revocation is per credential.
        const second = org.issueToken(c.ana.id, { label: "segundo dispositivo" });
        const revoked = org.listTokens(c.ana.id).find((t) => t.label === "segundo dispositivo");
        if (!revoked) throw new Error("expected second token");
        expect(org.revokeToken(revoked.id)).toBe(true);
        expect((await api(srv, second.token, "GET", "/api/me")).status).toBe(401);
        expect((await api(srv, anaNewToken, "GET", "/api/me")).status).toBe(200);

        // Every directory change leaves an authored trail.
        const actions = new Set(org.listEvents(200).map((e) => e.action));
        for (const action of [
          "member.add",
          "member.disable",
          "member.enable",
          "team.add",
          "team.join",
          "grant.set",
          "grant.revoke",
          "token.issue",
          "token.revoke",
        ]) {
          expect(actions.has(action)).toBe(true);
        }
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "adds the directory to an existing studio database in place and rejects invalid input",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "rst-org-upgrade-"));
      const dbPath = join(dir, "studio.db");
      const vaultDir = join(dir, "vault");
      try {
        const first = openStudioDatabase({ dbPath, vaultDir });
        const hub = new StudioHub({ studioDb: first });
        seedDoc(hub, ownerPrincipal(), SCOPE_ALL, "pre-existente", "Documento anterior", "Linha.");
        const orgTablesBefore = first.db
          .prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'org_%'")
          .get() as { n: number };
        expect(orgTablesBefore.n).toBe(0);
        await first.close();

        const reopened = openStudioDatabase({ dbPath, vaultDir });
        try {
          const org = new OrgDirectory(reopened.db, { actor: "upgrade-test" });
          new OrgDirectory(reopened.db, { actor: "upgrade-test" });
          const tables = (
            reopened.db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'org_%'")
              .all() as { name: string }[]
          )
            .map((r) => r.name)
            .sort();
          expect(tables).toEqual([
            "org_event",
            "org_grant",
            "org_member",
            "org_state",
            "org_team",
            "org_team_member",
            "org_token",
          ]);
          expect(
            (reopened.db.prepare("SELECT count(*) AS n FROM artifact").get() as { n: number }).n,
          ).toBe(1);
          const integrity = reopened.checkIntegrity();
          expect(integrity.dbOk && integrity.ftsOk).toBe(true);
          expect(integrity.foreignKeys).toBe(1);

          const ana = org.addMember({ email: "Ana@Empresa.Test", displayName: "Ana" });
          expect(ana.email).toBe("ana@empresa.test");
          expect(() => org.addMember({ email: "ana@empresa.test", displayName: "Dup" })).toThrow();
          const longEmail = `${"x".repeat(260)}@e.test`;
          for (const email of ["", "sem-arroba", "a@b", longEmail, "a b@e.test"]) {
            expect(() => org.addMember({ email, displayName: "Inválido" })).toThrow();
          }
          expect(() => org.addMember({ email: "ok@e.test", displayName: "" })).toThrow();
          expect(() => org.createTeam({ slug: "Com Espaço", name: "x" })).toThrow();
          org.createTeam({ slug: "time", name: "Time" });
          expect(() => org.createTeam({ slug: "time", name: "Duplicado" })).toThrow();
          for (const scope of ["", " ", "com espaço", "a\nb", "x".repeat(300)]) {
            expect(() => org.grant({ member: ana.id, scope, access: "read" })).toThrow();
          }
          expect(() =>
            org.grant({ member: ana.id, scope: "empresa/x", access: "admin" as never }),
          ).toThrow();
          expect(() =>
            org.grant({ team: "inexistente", scope: "empresa/x", access: "read" }),
          ).toThrow();
          expect(() => org.issueToken("ninguem@e.test")).toThrow();

          // Re-granting replaces the access level instead of stacking rows.
          org.grant({ member: ana.id, scope: "empresa/x", access: "write" });
          org.grant({ member: ana.id, scope: "empresa/x", access: "read" });
          expect(org.effectiveAccess(ana.id)).toEqual({ readable: ["empresa/x"], writable: [] });
          expect(org.listGrants({ member: ana.id }).length).toBe(1);

          // Tokens are stored hashed: the raw secret never reaches the database files.
          const issued = org.issueToken(ana.id, { label: "claude" });
          expect(issued.token.startsWith("rsm_")).toBe(true);
          reopened.walCheckpointTruncate();
          for (const file of readdirSync(dir)) {
            if (!file.startsWith("studio.db")) continue;
            expect(readFileSync(join(dir, file)).includes(Buffer.from(issued.token))).toBe(false);
          }
          expect(JSON.stringify(org.listTokens(ana.id))).not.toContain(issued.token);
        } finally {
          await reopened.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an ingest job in flight does not commit once its submitter is offboarded or loses the grant",
    async () => {
      // Every outbound fetch parks here until the test releases it, so the job stays in flight.
      const parked: (() => void)[] = [];
      const release = () => {
        for (const go of parked.splice(0)) go();
      };
      const page = (slug: string) =>
        `Ata da reunião ${slug}. O comitê aprovou o plano trimestral e registrou os responsáveis por cada entrega.`;
      await withCompany(
        async (fx) => {
          const { srv, org, ownerToken } = fx;
          const c = seedCompany(fx);
          const dora = org.addMember({ email: "dora@empresa.test", displayName: "Dora Reis" });
          org.grant({ member: dora.id, scope: SCOPE_POA, access: "write" });
          const doraToken = org.issueToken(dora.id).token;

          const submit = async (token: string, slug: string): Promise<string> => {
            rpcSeq += 1;
            const out = await api(srv, token, "POST", "/mcp", {
              jsonrpc: "2.0",
              id: rpcSeq,
              method: "tools/call",
              params: {
                name: "kb_ingest",
                arguments: {
                  async: true,
                  scope: SCOPE_POA,
                  opId: `job-${slug}`,
                  modality: "web_article",
                  url: `http://127.0.0.1:4444/${slug}`,
                  whySaved: "Página lenta para provar o desligamento durante a ingestão",
                },
              },
            });
            const taskId = (
              out.json as { result?: { structuredContent?: { taskId?: string } } } | null
            )?.result?.structuredContent?.taskId;
            if (!taskId) throw new Error(`job ${slug} was not queued: ${out.text}`);
            await waitFor(() => parked.length > 0, `fetch of ${slug} parked`);
            return taskId;
          };
          const settle = async (taskId: string) => {
            const deadline = Date.now() + 60_000;
            for (;;) {
              release();
              const jobs = (
                (await api(srv, ownerToken, "GET", "/api/jobs")).json as {
                  jobs: {
                    taskId: string;
                    state: string;
                    artifactId: string | null;
                    errorCode: string | null;
                  }[];
                }
              ).jobs;
              const job = jobs.find((j) => j.taskId === taskId);
              if (job && ["completed", "failed", "cancelled"].includes(job.state)) return job;
              if (Date.now() > deadline) throw new Error(`job ${taskId} never settled`);
              await new Promise((r) => setTimeout(r, 25));
            }
          };
          // Stored text only: the response echoes the query, so the raw body proves nothing.
          const ownerSees = async (slug: string) =>
            (
              (await api(srv, ownerToken, "POST", "/api/search", { query: `ata reunião ${slug}` }))
                .json as { hits: { text: string }[] }
            ).hits
              .map((h) => h.text)
              .join("\n");

          // Control: with nothing revoked, the same path commits.
          const kept = await settle(await submit(c.anaToken, "mantida"));
          expect(kept.state).toBe("completed");
          expect(kept.artifactId).not.toBeNull();
          expect(await ownerSees("mantida")).toContain("reunião mantida");

          // Offboarded while the fetch is still running: nothing is written.
          const offboardedTask = await submit(c.anaToken, "desligada");
          org.disableMember(c.ana.id);
          const offboarded = await settle(offboardedTask);
          expect(offboarded.state).toBe("failed");
          expect(offboarded.artifactId).toBeNull();
          expect(await ownerSees("desligada")).not.toContain("reunião desligada");

          // Grant revoked while the fetch is still running: nothing is written either.
          const revokedTask = await submit(doraToken, "revogada");
          expect(org.revokeGrant({ member: dora.id, scope: SCOPE_POA })).toBe(true);
          const revoked = await settle(revokedTask);
          expect(revoked.state).toBe("failed");
          expect(revoked.artifactId).toBeNull();
          expect(await ownerSees("revogada")).not.toContain("reunião revogada");
        },
        {
          connectorRuntime: {
            allowLoopbackForTests: true,
            allowedPortsForTests: [4444],
            customFetcher: async (target) => {
              await new Promise<void>((go) => parked.push(go));
              return {
                status: 200,
                headers: { "content-type": "text/plain; charset=utf-8" },
                body: Buffer.from(page(decodeURIComponent(target.pathAndQuery.slice(1)))),
              };
            },
          },
        },
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "public origin mode admits members through the proxy host and keeps owner credentials on loopback",
    async () => {
      await withCompany(
        async (fx) => {
          const { srv, ownerToken } = fx;
          const c = seedCompany(fx);
          const publicHost = "brain.empresa.test";

          const member = await rawGet(srv.port, "/api/me", {
            Host: publicHost,
            Origin: `https://${publicHost}`,
            Authorization: `Bearer ${c.anaToken}`,
          });
          expect(member.status).toBe(200);

          const ownerViaProxy = await rawGet(srv.port, "/api/me", {
            Host: publicHost,
            Authorization: `Bearer ${ownerToken}`,
          });
          expect(ownerViaProxy.status).toBe(403);
          const ownerLoopback = await rawGet(srv.port, "/api/me", {
            Host: `127.0.0.1:${srv.port}`,
            Authorization: `Bearer ${ownerToken}`,
          });
          expect(ownerLoopback.status).toBe(200);

          const launchCode = srv.issueLaunchCode(ownerToken);
          const launchViaProxy = await rawGet(srv.port, `/auth/launch?code=${launchCode}`, {
            Host: publicHost,
          });
          expect(launchViaProxy.status).toBe(404);
          const launchLoopback = await rawGet(srv.port, `/auth/launch?code=${launchCode}`, {
            Host: `127.0.0.1:${srv.port}`,
          });
          expect(launchLoopback.status).toBe(302);

          // The owner console is served on loopback only; the proxy host gets the API and MCP.
          for (const path of ["/", "/index.html", "/panels.js"]) {
            expect((await rawGet(srv.port, path, { Host: publicHost })).status).toBe(404);
          }
          expect((await rawGet(srv.port, "/", { Host: `127.0.0.1:${srv.port}` })).status).toBe(200);

          for (const headers of [
            { Host: "outro.empresa.test" },
            { Host: `${publicHost}:8443` },
            { Host: publicHost, Origin: "https://evil.example" },
            { Host: publicHost, Origin: `http://${publicHost}` },
          ]) {
            const res = await rawGet(srv.port, "/api/health", headers);
            expect(res.status).toBe(403);
          }

          // A proxy that rewrites Host to the upstream address must not make remote traffic look
          // local: a loopback Host that arrives with forwarding headers is refused outright.
          for (const forwarded of [
            { "X-Forwarded-For": "203.0.113.9" },
            { "X-Forwarded-Host": publicHost },
            { "X-Forwarded-Proto": "https" },
            { "X-Real-IP": "203.0.113.9" },
            { Forwarded: "for=203.0.113.9;proto=https" },
            { Via: "1.1 proxy" },
          ]) {
            for (const path of ["/", "/api/me", `/auth/launch?code=${"x".repeat(43)}`]) {
              const res = await rawGet(srv.port, path, {
                Host: `127.0.0.1:${srv.port}`,
                Authorization: `Bearer ${ownerToken}`,
                ...forwarded,
              });
              expect(res.status).toBe(403);
              expect(res.body).toContain("forwarded_request_on_loopback_host");
            }
          }
          // The same headers on the public Host are what a well-behaved proxy sends.
          const proxied = await rawGet(srv.port, "/api/me", {
            Host: publicHost,
            Authorization: `Bearer ${c.anaToken}`,
            "X-Forwarded-For": "203.0.113.9",
            "X-Forwarded-Proto": "https",
          });
          expect(proxied.status).toBe(200);

          // Refusals are on the owner's security trail, and members see none of it.
          const trail = (await api(srv, ownerToken, "GET", "/api/audit")).json as {
            securityEvents: { eventType: string; detail: string | null }[];
          };
          expect(
            trail.securityEvents.some((e) => e.eventType === "local_credential_on_public_origin"),
          ).toBe(true);
          expect(
            trail.securityEvents.some(
              (e) =>
                e.eventType === "host_origin_denied" &&
                e.detail === "forwarded_request_on_loopback_host",
            ),
          ).toBe(true);
          const memberTrail = await rawGet(srv.port, "/api/audit", {
            Host: publicHost,
            Authorization: `Bearer ${c.anaToken}`,
          });
          expect(JSON.parse(memberTrail.body).securityEvents).toEqual([]);

          // Anyone on the internet can be refused, so refusals must not cost one row each, and a
          // flood of anonymous refusals must not hide a local credential showing up at the proxy.
          const rows = (eventType: string) =>
            (
              fx.db.db
                .prepare("SELECT count(*) AS n FROM security_audit_event WHERE event_type = ?")
                .get(eventType) as { n: number }
            ).n;
          const ownerAtProxy = () =>
            rawGet(srv.port, "/api/me", {
              Host: publicHost,
              Authorization: `Bearer ${ownerToken}`,
            });
          // Jump to a fresh minute so every event type starts with a full allowance.
          setSystemTime(new Date(Date.now() + 120_000));
          try {
            const anonymousBefore = rows("auth_denied");
            for (let i = 0; i < 200; i += 1) {
              const res = await rawGet(srv.port, "/api/me", { Host: publicHost });
              expect(res.status).toBe(401);
            }
            expect(rows("auth_denied") - anonymousBefore).toBeLessThanOrEqual(10);

            const localBefore = rows("local_credential_on_public_origin");
            expect((await ownerAtProxy()).status).toBe(403);
            expect(rows("local_credential_on_public_origin") - localBefore).toBe(1);
            // A leaked owner token replayed at the proxy is refused every time and logged sparsely.
            for (let i = 0; i < 50; i += 1) {
              expect((await ownerAtProxy()).status).toBe(403);
            }
            expect(rows("local_credential_on_public_origin") - localBefore).toBeLessThanOrEqual(10);
          } finally {
            setSystemTime();
          }
        },
        { publicOrigin: "https://brain.empresa.test" },
      );

      // Without a public origin nothing changes for loopback clients that send such headers.
      await withCompany(async ({ srv, ownerToken }) => {
        const plain = await rawGet(srv.port, "/api/me", {
          Host: `127.0.0.1:${srv.port}`,
          Authorization: `Bearer ${ownerToken}`,
          "X-Forwarded-For": "203.0.113.9",
        });
        expect(plain.status).toBe(200);
      });

      // Only an exact https origin is accepted.
      const dir = mkdtempSync(join(tmpdir(), "rst-org-origin-"));
      const db = openStudioDatabase({ dbPath: join(dir, "s.db"), vaultDir: join(dir, "vault") });
      try {
        const hub = new StudioHub({ studioDb: db });
        for (const bad of [
          "http://brain.empresa.test",
          "https://brain.empresa.test/caminho",
          "https://user:pw@brain.empresa.test",
          "https://*.empresa.test",
          "https://brain.empresa.test?x=1",
          "https://127.0.0.1",
          "https://localhost:4318",
          "brain.empresa.test",
          "",
        ]) {
          await expect(
            startStudioHttpServer({
              hub,
              tokenStore: new TokenPolicyStore(),
              port: 0,
              publicOrigin: bad,
            }),
          ).rejects.toThrow();
        }
      } finally {
        await db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "CLI onboards a team from CSV, issues a token once, and the server honors it",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "rst-org-cli-"));
      const dbPath = join(dir, "studio.db");
      const vaultDir = join(dir, "vault");
      const paths = ["--db", dbPath, "--vault", vaultDir];
      try {
        const csv = join(dir, "membros.csv");
        writeFileSync(
          csv,
          [
            "email,name,teams",
            'ana@empresa.test,"Souza, Ana",todos;poa',
            "bruno@empresa.test,Bruno Lima,todos;sp",
            "carla@empresa.test,Carla Dias,",
            "",
          ].join("\n"),
        );
        const imported = await runCli(["org", "member", "import", "--csv", csv, ...paths]);
        expect(imported.code).toBe(0);
        expect(JSON.parse(imported.out)).toEqual({
          created: 3,
          updated: 0,
          teamsCreated: 3,
          memberships: 4,
        });
        // Importing the same file again is idempotent.
        const again = await runCli(["org", "member", "import", "--csv", csv, ...paths]);
        expect(JSON.parse(again.out)).toEqual({
          created: 0,
          updated: 3,
          teamsCreated: 0,
          memberships: 0,
        });

        for (const args of [
          ["org", "grant", "--team", "todos", "--scope", SCOPE_ALL, "--access", "read"],
          ["org", "grant", "--team", "poa", "--scope", SCOPE_POA, "--access", "write"],
          [
            "org",
            "grant",
            "--member",
            "carla@empresa.test",
            "--scope",
            SCOPE_SP,
            "--access",
            "read",
          ],
        ]) {
          expect((await runCli([...args, ...paths])).code).toBe(0);
        }
        const bad = await runCli([
          "org",
          "grant",
          "--team",
          "nao-existe",
          "--scope",
          SCOPE_ALL,
          "--access",
          "read",
          ...paths,
        ]);
        expect(bad.code).not.toBe(0);

        const access = JSON.parse(
          (await runCli(["org", "access", "--member", "ana@empresa.test", ...paths])).out,
        ) as { readable: string[]; writable: string[] };
        expect(access).toMatchObject({ readable: [SCOPE_ALL, SCOPE_POA], writable: [SCOPE_POA] });
        const whoSees = JSON.parse(
          (await runCli(["org", "access", "--scope", SCOPE_SP, ...paths])).out,
        ) as { members: { email: string; access: string; via: string }[] };
        expect(whoSees.members).toEqual([
          { email: "carla@empresa.test", access: "read", via: "direct" },
        ]);

        const issued = JSON.parse(
          (
            await runCli([
              "org",
              "token",
              "issue",
              "--member",
              "ana@empresa.test",
              "--label",
              "claude",
              ...paths,
            ])
          ).out,
        ) as { token: string; tokenId: string };
        expect(issued.token.startsWith("rsm_")).toBe(true);
        const listed = (
          await runCli(["org", "token", "list", "--member", "ana@empresa.test", ...paths])
        ).out;
        expect(listed).toContain(issued.tokenId);
        expect(listed).not.toContain(issued.token);

        const stats = JSON.parse((await runCli(["org", "stats", ...paths])).out) as Record<
          string,
          number
        >;
        expect(stats).toMatchObject({ members: 3, activeMembers: 3, teams: 3, activeTokens: 1 });

        // The server, started later on the same database, honors the CLI-issued credential.
        const db = openStudioDatabase({ dbPath, vaultDir });
        try {
          const hub = new StudioHub({ studioDb: db });
          const srv = await startStudioHttpServer({
            hub,
            tokenStore: new TokenPolicyStore(),
            port: 0,
            orgDirectory: new OrgDirectory(db.db),
          });
          try {
            const me = await api(srv, issued.token, "GET", "/api/me");
            expect(me.status).toBe(200);
            expect((me.json as { readable: string[] }).readable).toEqual([SCOPE_ALL, SCOPE_POA]);

            // Leaving a team takes its scopes away on the next call; the credential itself lives on.
            const left = await runCli([
              "org",
              "team",
              "leave",
              "--team",
              "poa",
              "--member",
              "ana@empresa.test",
              ...paths,
            ]);
            expect(JSON.parse(left.out)).toEqual({ left: true });
            const afterLeave = await api(srv, issued.token, "GET", "/api/me");
            expect(afterLeave.status).toBe(200);
            expect(afterLeave.json as { readable: string[]; writable: string[] }).toMatchObject({
              readable: [SCOPE_ALL],
              writable: [],
            });

            // Removing a member deletes the person and kills every credential they held.
            const removed = await runCli([
              "org",
              "member",
              "remove",
              "--member",
              "ana@empresa.test",
              ...paths,
            ]);
            expect(JSON.parse(removed.out)).toEqual({ removed: true });
            expect((await api(srv, issued.token, "GET", "/api/me")).status).toBe(401);
            const roster = (await runCli(["org", "member", "list", ...paths])).out;
            expect(roster).not.toContain("ana@empresa.test");
            expect(roster).toContain("bruno@empresa.test");
            const gone = await runCli([
              "org",
              "member",
              "remove",
              "--member",
              "ana@empresa.test",
              ...paths,
            ]);
            expect(JSON.parse(gone.out)).toEqual({ removed: false });
            const trail = (await runCli(["org", "events", ...paths])).out;
            expect(trail).toContain("team.leave");
            expect(trail).toContain("member.remove");
          } finally {
            await srv.close();
          }
        } finally {
          await db.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "SEC-03 & HN-01: enforces member token absolute/idle TTLs, SSE closure, legacy backfill, CLI flags, and non-oracle owner gates",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "rst-org-ttl-"));
      const dbPath = join(dir, "studio.db");
      const vaultDir = join(dir, "vault");
      let nowMs = 1_760_000_000_000;
      const clock = { now: () => nowMs };
      try {
        // 1. Pre-v0.3.1 legacy 8-column org_token backfill verification
        const legacyDbPath = join(dir, "legacy.db");
        const legacyRaw = new DatabaseSync(legacyDbPath);
        legacyRaw.exec(`
          CREATE TABLE org_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
          CREATE TABLE org_member (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            created_at INTEGER NOT NULL,
            disabled_at INTEGER
          );
          CREATE TABLE org_team (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE org_team_member (team_id TEXT NOT NULL, member_id TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY (team_id, member_id)) WITHOUT ROWID;
          CREATE TABLE org_grant (id TEXT PRIMARY KEY, member_id TEXT, team_id TEXT, scope TEXT NOT NULL, access TEXT NOT NULL, created_at INTEGER NOT NULL);
          CREATE TABLE org_token (
            id TEXT PRIMARY KEY,
            member_id TEXT NOT NULL REFERENCES org_member(id) ON DELETE CASCADE,
            token_hash TEXT NOT NULL UNIQUE,
            hint TEXT NOT NULL,
            kind TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            revoked_at INTEGER
          );
          CREATE TABLE org_event (id TEXT PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT);
        `);
        const legacyTok = generateCsprngToken("rsm");
        legacyRaw
          .prepare(
            "INSERT INTO org_member(id, email, display_name, status, created_at) VALUES (?,?,?,?,?)",
          )
          .run("mem_legacy", "legacy@empresa.test", "Legacy", "active", nowMs);
        legacyRaw
          .prepare(
            "INSERT INTO org_token(id, member_id, token_hash, hint, kind, label, created_at) VALUES (?,?,?,?,?,?,?)",
          )
          .run(
            "tok_legacy",
            "mem_legacy",
            hashBearerToken(legacyTok),
            "rsm_leg...",
            "agent",
            "old",
            nowMs,
          );
        const migratedOrg = new OrgDirectory(legacyRaw, { actor: "migrate", clock });
        migratedOrg.grant({ member: "legacy@empresa.test", scope: SCOPE_ALL, access: "read" });
        const listedLegacy = migratedOrg.listTokens("mem_legacy")[0];
        expect(listedLegacy?.expiresAt).toBe(nowMs + DEFAULT_ORG_TOKEN_TTL_DAYS * DAY_MS);
        expect(listedLegacy?.idleTtlMs).toBe(DEFAULT_ORG_TOKEN_IDLE_DAYS * DAY_MS);
        expect(listedLegacy?.lastUsedAt).toBe(nowMs);
        expect(migratedOrg.authenticate(`Bearer ${legacyTok}`)?.id).toBe("member:mem_legacy");
        nowMs += (DEFAULT_ORG_TOKEN_IDLE_DAYS + 1) * DAY_MS;
        expect(migratedOrg.authenticate(`Bearer ${legacyTok}`)).toBeUndefined();
        legacyRaw.close();

        // 2. Live HTTP + SSE absolute/idle TTLs + HN-01 non-oracle owner checks
        nowMs = 1_760_000_000_000;
        const db = openStudioDatabase({ dbPath, vaultDir });
        try {
          const hub = new StudioHub({ studioDb: db, clock });
          const owner = ownerPrincipal();
          const ownerToken = generateCsprngToken();
          const tokenStore = new TokenPolicyStore();
          tokenStore.register(ownerToken, owner);
          const org = new OrgDirectory(db.db, { actor: "ttl-owner", clock });
          const spDoc = seedDoc(
            hub,
            owner,
            SCOPE_SP,
            "sp-sec",
            "Segredo SP",
            "Conteúdo restrito SP.",
          );
          const spHit = (await hub.search(owner, { query: "restrito", scopes: [SCOPE_SP] }))
            .hits[0];
          if (!spHit) throw new Error("expected spHit");
          const proposed = hub.proposeFactCandidate(owner, {
            scope: SCOPE_SP,
            itemId: spHit.itemId,
            spanId: spHit.spanId,
            proposedText: "Fato candidato SP",
            subjectName: "SP",
          });

          const ana = org.addMember({ email: "ana@empresa.test", displayName: "Ana" });
          org.grant({ member: ana.email, scope: SCOPE_POA, access: "read" });

          for (const bad of [
            { ttlDays: 0 },
            { ttlDays: -1 },
            { ttlDays: 366 },
            { ttlDays: 1.5 },
            { ttlDays: 5, idleDays: 10 },
          ]) {
            expect(() => org.issueToken(ana.id, bad)).toThrow(OrgDirectoryError);
          }

          const shortTok = org.issueToken(ana.id, { ttlDays: 1, idleDays: 1, label: "short" });
          const longTok = org.issueToken(ana.id, { ttlDays: 30, idleDays: 20, label: "long" });
          const idleTok = org.issueToken(ana.id, { ttlDays: 30, idleDays: 5, label: "idle" });
          expect(org.stats().activeTokens).toBe(3);

          const srv = await startStudioHttpServer({
            hub,
            tokenStore,
            port: 0,
            orgDirectory: org,
            orgRevalidateMs: 25,
          });
          try {
            // Absolute expiry kills shortTok + its open SSE stream while longTok stays 200
            expect((await api(srv, shortTok.token, "GET", "/api/me")).status).toBe(200);
            expect((await api(srv, longTok.token, "GET", "/api/me")).status).toBe(200);
            const sseShort = await openSse(srv, shortTok.token);
            await waitFor(() => sseShort.state.text.includes("event: snapshot"), "short snapshot");
            nowMs += DAY_MS + 1_000;
            await waitFor(() => sseShort.state.ended, "shortTok SSE stream closes at 1d expiry");
            expect((await api(srv, shortTok.token, "GET", "/api/me")).status).toBe(401);
            expect((await api(srv, longTok.token, "GET", "/api/me")).status).toBe(200);
            expect(org.stats().activeTokens).toBe(2);

            // Idle sliding on real calls vs passive SSE non-extension
            nowMs += 2 * DAY_MS; // day 3 since idleTok issue
            expect((await api(srv, idleTok.token, "GET", "/api/me")).status).toBe(200);
            nowMs += 3 * DAY_MS; // day 6 overall (>5d original idle), only 3d since last use -> still active
            expect((await api(srv, idleTok.token, "GET", "/api/me")).status).toBe(200);
            const sseIdle = await openSse(srv, idleTok.token);
            await waitFor(() => sseIdle.state.text.includes("event: snapshot"), "idle snapshot");
            await new Promise((r) => setTimeout(r, 80));
            // Advance 5d+1s with ONLY passive SSE open -> must expire idleTok & close SSE
            nowMs += 5 * DAY_MS + 1_000;
            await waitFor(() => sseIdle.state.ended, "idleTok SSE closes without extending idle");
            expect((await api(srv, idleTok.token, "GET", "/api/me")).status).toBe(401);
            expect((await api(srv, longTok.token, "GET", "/api/me")).status).toBe(200);
            expect(org.stats().activeTokens).toBe(1);

            // HN-01: no 403-vs-404 oracle on owner-only ID endpoints/methods
            for (const aid of [spDoc.artifact.id, "art_nonexistent_0000"]) {
              const planRes = await api(srv, longTok.token, "POST", "/api/purge/plan", {
                artifactId: aid,
              });
              expect(planRes.status).toBe(403);
            }
            for (const fid of [proposed.id, "fct_nonexistent_0000"]) {
              const rejRes = await api(srv, longTok.token, "POST", `/api/facts/${fid}/reject`, {});
              expect(rejRes.status).toBe(403);
            }

            const poaOnlyOwner: StudioPrincipal = {
              id: "poa-owner",
              readable: [SCOPE_POA],
              writable: [SCOPE_POA],
              promotable: [SCOPE_POA],
              owned: [SCOPE_POA],
              pinnable: [SCOPE_POA],
              trustCeiling: "owner",
              cleanRoomMode: "standard",
              actorKind: "human",
              provenance: { agent: "cli", harness: "test", model: "local", host: "localhost" },
            };
            expect(() => hub.rejectFactCandidate(poaOnlyOwner, proposed.id)).toThrow(
              MemoryNotFoundError,
            );
            expect(() => hub.rejectFactCandidate(poaOnlyOwner, "fct_nonexistent_0000")).toThrow(
              MemoryNotFoundError,
            );
            expect(() => hub.planPurge(poaOnlyOwner, spDoc.artifact.id)).toThrow(
              MemoryNotFoundError,
            );
            expect(() => hub.planPurge(poaOnlyOwner, "art_nonexistent_0000")).toThrow(
              MemoryNotFoundError,
            );
            await expect(hub.executePurge(poaOnlyOwner, spDoc.artifact.id, "0000")).rejects.toThrow(
              MemoryNotFoundError,
            );
            await expect(
              hub.approveFactToRelembra(poaOnlyOwner, { factId: proposed.id }),
            ).rejects.toThrow(MemoryNotFoundError);
          } finally {
            await srv.close();
          }
        } finally {
          await db.close();
        }

        // 3. CLI --ttl-days and --idle-days flags + list output
        const cliDb = join(dir, "cli.db");
        const cliVault = join(dir, "cli-vault");
        const paths = ["--db", cliDb, "--vault", cliVault];
        await runCli([
          "org",
          "member",
          "add",
          "--email",
          "bia@empresa.test",
          "--name",
          "Bia",
          ...paths,
        ]);
        const cliIssued = JSON.parse(
          (
            await runCli([
              "org",
              "token",
              "issue",
              "--member",
              "bia@empresa.test",
              "--ttl-days",
              "7",
              "--idle-days",
              "2",
              ...paths,
            ])
          ).out,
        ) as { token: string; tokenId: string; expiresAt: number; idleTtlMs: number };
        expect(cliIssued.token.startsWith("rsm_")).toBe(true);
        expect(cliIssued.idleTtlMs).toBe(2 * DAY_MS);
        const cliListed = JSON.parse(
          (await runCli(["org", "token", "list", "--member", "bia@empresa.test", ...paths])).out,
        ) as {
          tokens: {
            tokenId: string;
            expiresAt: number;
            idleTtlMs: number;
            lastUsedAt: number;
            idleExpiresAt: number;
          }[];
        };
        expect(cliListed.tokens[0]?.tokenId).toBe(cliIssued.tokenId);
        expect(cliListed.tokens[0]?.expiresAt).toBe(cliIssued.expiresAt);
        expect(cliListed.tokens[0]?.idleExpiresAt).toBe(
          (cliListed.tokens[0]?.lastUsedAt ?? 0) + 2 * DAY_MS,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "HN-02 & HN-03: foreign-scope and nonexistent artifact/item/span IDs return identical 404 responses on facts, matrices, and dossiers",
    async () => {
      await withCompany(async (fx) => {
        const { srv, ownerToken } = fx;
        const c = seedCompany(fx);
        const spHit = (
          (await api(srv, ownerToken, "POST", "/api/search", { query: asQuery(CANARY_SP) }))
            .json as { hits: { itemId: string; spanId: string }[] }
        ).hits[0];
        const poaHit = (
          (await api(srv, c.anaToken, "POST", "/api/search", { query: asQuery(CANARY_POA) }))
            .json as { hits: { itemId: string; spanId: string }[] }
        ).hits[0];
        if (!spHit || !poaHit) throw new Error("expected both SP and POA search hits");

        const missingArtifactId = "art_missing_00000000";
        const missingItemId = "itm_missing_00000000";
        const missingSpanId = "spn_missing_00000000";
        const normalizeRpc = (txt: string) => txt.replace(/"id":\d+/, '"id":0');

        // 1. HN-02: proposeFactCandidate via HTTP & MCP
        const factForeignHttp = await api(srv, c.anaToken, "POST", "/api/facts", {
          scope: SCOPE_POA,
          itemId: spHit.itemId,
          spanId: spHit.spanId,
          proposedText: "Probe foreign itemId.",
        });
        const factMissingHttp = await api(srv, c.anaToken, "POST", "/api/facts", {
          scope: SCOPE_POA,
          itemId: missingItemId,
          spanId: missingSpanId,
          proposedText: "Probe missing itemId.",
        });
        expect(factForeignHttp.status).toBe(404);
        expect(factMissingHttp.status).toBe(404);
        expect(factForeignHttp.text).toBe(factMissingHttp.text);

        const factForeignMcp = await mcpTool(srv, c.anaToken, "kb_promote_candidate", {
          action: "propose",
          scope: SCOPE_POA,
          itemId: spHit.itemId,
          spanId: spHit.spanId,
          proposedText: "Probe foreign via MCP.",
        });
        const factMissingMcp = await mcpTool(srv, c.anaToken, "kb_promote_candidate", {
          action: "propose",
          scope: SCOPE_POA,
          itemId: missingItemId,
          spanId: missingSpanId,
          proposedText: "Probe missing via MCP.",
        });
        expect(factForeignMcp.isError).toBe(true);
        expect(normalizeRpc(factForeignMcp.text)).toBe(normalizeRpc(factMissingMcp.text));

        // Positive control for same-scope fact proposal
        const factOk = await api(srv, c.anaToken, "POST", "/api/facts", {
          scope: SCOPE_POA,
          itemId: poaHit.itemId,
          spanId: poaHit.spanId,
          proposedText: "Fato válido dentro do escopo POA.",
        });
        expect(factOk.status).toBe(201);

        // 2. HN-03: upsertComparisonMatrix foreign vs missing artifactId & itemId/spanId
        const makeMatrixBody = (artifactId: string, itemId: string, spanId: string) => ({
          scope: SCOPE_POA,
          slug: "hn03-check",
          title: "HN-03 Probe",
          criteria: ["c1"],
          cells: [
            {
              artifactId,
              criterionKey: "c1",
              valueText: "v",
              verdictStatus: "verified",
              itemId,
              spanId,
            },
          ],
        });
        const matForeignArt = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/matrices",
          makeMatrixBody(c.spDoc.artifact.id, spHit.itemId, spHit.spanId),
        );
        const matMissingArt = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/matrices",
          makeMatrixBody(missingArtifactId, missingItemId, missingSpanId),
        );
        expect(matForeignArt.status).toBe(404);
        expect(matMissingArt.status).toBe(404);
        expect(matForeignArt.text).toBe(matMissingArt.text);

        const matForeignItem = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/matrices",
          makeMatrixBody(c.poaDoc.artifact.id, spHit.itemId, spHit.spanId),
        );
        const matMissingItem = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/matrices",
          makeMatrixBody(c.poaDoc.artifact.id, missingItemId, missingSpanId),
        );
        expect(matForeignItem.status).toBe(404);
        expect(matMissingItem.status).toBe(404);
        expect(matForeignItem.text).toBe(matMissingItem.text);

        const matForeignMcp = await mcpTool(srv, c.anaToken, "kb_compare", {
          action: "upsert",
          ...makeMatrixBody(c.spDoc.artifact.id, spHit.itemId, spHit.spanId),
        });
        const matMissingMcp = await mcpTool(srv, c.anaToken, "kb_compare", {
          action: "upsert",
          ...makeMatrixBody(missingArtifactId, missingItemId, missingSpanId),
        });
        expect(matForeignMcp.isError).toBe(true);
        expect(normalizeRpc(matForeignMcp.text)).toBe(normalizeRpc(matMissingMcp.text));

        // Positive control for same-scope matrix upsert
        const matOk = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/matrices",
          makeMatrixBody(c.poaDoc.artifact.id, poaHit.itemId, poaHit.spanId),
        );
        expect(matOk.status).toBe(201);

        // 3. compileDossier non-oracle parity
        const makeDossierBody = (itemId: string, spanId: string) => ({
          scope: SCOPE_POA,
          slug: "hn03-dos",
          title: "HN-03 Dossier",
          topicKind: "topic",
          bodyMarkdown: "Resumo",
          claims: [
            {
              claimText: "Afirmação teste",
              status: "supported",
              sources: [{ itemId, spanId }],
            },
          ],
        });
        const dosForeign = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/dossiers",
          makeDossierBody(spHit.itemId, spHit.spanId),
        );
        const dosMissing = await api(
          srv,
          c.anaToken,
          "POST",
          "/api/dossiers",
          makeDossierBody(missingItemId, missingSpanId),
        );
        expect(dosForeign.status).toBe(404);
        expect(dosMissing.status).toBe(404);
        expect(dosForeign.text).toBe(dosMissing.text);
      });
    },
    TEST_TIMEOUT_MS,
  );
});
