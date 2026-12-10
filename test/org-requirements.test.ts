import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOrgCommand } from "../src/cli/org.js";
import { buildLocalNotePayload } from "../src/connectors/note.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { OrgDirectory } from "../src/org/directory.js";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { type StudioHttpServerHandle, startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

const T = 240_000;
const POA = "empresa/unidade-poa";
const PARENT = "empresa";
const CANARY = "REVCANARIO_POA_4242";
const spaced = (s: string) => s.replaceAll("_", " ");
const PUBLIC_HOST = "brain.review.test";

function principal(id: string, scopes: string[], owner: boolean): StudioPrincipal {
  return {
    id,
    readable: [...scopes],
    writable: [...scopes],
    promotable: owner ? [...scopes] : [],
    owned: owner ? [...scopes] : [],
    pinnable: owner ? [...scopes] : [],
    trustCeiling: owner ? "owner" : "agent",
    cleanRoomMode: owner ? "standard" : "strict_mit",
    actorKind: owner ? "human" : "agent",
    provenance: { agent: "t", harness: "review", model: "local", host: "localhost" },
  };
}

interface Fx {
  readonly dir: string;
  readonly hub: StudioHub;
  readonly owner: StudioPrincipal;
  readonly ownerToken: string;
  readonly agentToken: string;
  readonly org: OrgDirectory;
  readonly srv: StudioHttpServerHandle;
}

async function withFx(fn: (fx: Fx) => Promise<void>, publicOrigin?: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rst-review-"));
  const db = openStudioDatabase({ dbPath: join(dir, "studio.db"), vaultDir: join(dir, "vault") });
  try {
    const hub = new StudioHub({ studioDb: db });
    const owner = principal("dona", ["research/global", PARENT, POA], true);
    const ownerToken = generateCsprngToken();
    const agentToken = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(ownerToken, owner);
    tokenStore.register(agentToken, principal("mcp-agent", ["research/global"], false));
    const org = new OrgDirectory(db.db, { actor: "review" });
    const srv = await startStudioHttpServer({
      hub,
      tokenStore,
      host: "127.0.0.1",
      port: 0,
      orgDirectory: org,
      orgRevalidateMs: 25,
      ...(publicOrigin ? { publicOrigin } : {}),
    });
    try {
      await fn({ dir, hub, owner, ownerToken, agentToken, org, srv });
    } finally {
      await srv.close();
    }
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seed(hub: StudioHub, owner: StudioPrincipal, scope: string, slug: string, text: string) {
  const payload = buildLocalNotePayload({
    modality: "local_doc",
    title: slug,
    text,
    canonicalKey: `doc:${slug}`,
  });
  if (payload.kind !== "ok") throw new Error("payload");
  return hub.ingestExtractedArtifact(owner, {
    ...payload.data,
    opId: `seed-${slug}`,
    scope,
    rawSubmittedRef: `file:///acervo/${slug}.md`,
    whySaved: "Documento de revisão independente",
    extractorUsed: payload.extractorUsed,
    ssrfPolicyOk: true,
  });
}

async function api(
  srv: StudioHttpServerHandle,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) {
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
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: resp.status, text, json };
}

function raw(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((res, rej) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path, method, headers }, (r) => {
      const chunks: Buffer[] = [];
      r.on("data", (c) => chunks.push(c as Buffer));
      r.on("end", () => res({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", rej);
    req.end();
  });
}

async function openSse(srv: StudioHttpServerHandle, token: string) {
  const ac = new AbortController();
  const resp = await fetch(`${srv.url}/api/events`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  const reader = resp.body?.getReader();
  if (resp.status !== 200 || !reader) throw new Error(`sse ${resp.status}`);
  const dec = new TextDecoder();
  const state = { text: "", ended: false };
  void (async () => {
    try {
      for (;;) {
        const c = await reader.read();
        if (c.done) break;
        state.text += dec.decode(c.value, { stream: true });
      }
    } catch {
      // aborted
    }
    state.ended = true;
  })();
  return { state, abort: () => ac.abort() };
}

async function waitFor(p: () => boolean, label: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (p()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout: ${label}`);
}

function attachmentArtifact(hub: StudioHub, owner: StudioPrincipal) {
  return hub.ingestExtractedArtifact(owner, {
    opId: "rev-att",
    scope: POA,
    modality: "video",
    canonicalKey: "yt:reviewTicket",
    rawSubmittedRef: "https://youtu.be/reviewTicket",
    whySaved: "Anexo para revisão de tíquetes",
    title: "Treino",
    items: [
      {
        itemKind: "video_keyframe",
        text: "Slide de treino da unidade",
        spans: [
          {
            ordinal: 0,
            startOffset: 0,
            endOffset: 26,
            text: "Slide de treino da unidade",
            contextHeader: "Treino | @00:10:slide=1",
            textHash: "revkf",
            sectionPath: "@00:10:slide=1",
            timeStartMs: 10_000,
            timeEndMs: 12_000,
            pageNumber: null,
            filePath: null,
            symbolName: null,
            keyframeAttachmentId: "att_rev_1",
          },
        ],
        attachments: [
          {
            id: "att_rev_1",
            sha256: "beef",
            mime: "image/png",
            bytes: 11,
            filename: "slide.png",
            kind: "image",
            extractor: "macos_vision",
            rawData: Buffer.from("PNG_REVIEW!"),
          },
        ],
      },
    ],
    extractorUsed: "yt_dlp",
    ssrfPolicyOk: true,
  });
}

describe("company mode requirements (written by an independent review)", () => {
  test(
    "R3 grants are exact: a parent or wildcard-looking grant reveals nothing under it",
    async () => {
      await withFx(async ({ hub, owner, ownerToken, org, srv }) => {
        seed(hub, owner, POA, "contrato", `Contrato da unidade. Marcador ${CANARY}.`);
        const dan = org.addMember({ email: "dan@review.test", displayName: "Dan" });
        org.grant({ member: dan.id, scope: PARENT, access: "write" });
        org.grant({ member: dan.id, scope: "empresa/*", access: "read" });
        const tok = org.issueToken(dan.id).token;
        const all = await api(srv, tok, "POST", "/api/search", { query: spaced(CANARY) });
        expect(all.status).toBe(200);
        expect(all.text).not.toContain(CANARY);
        const explicit = await api(srv, tok, "POST", "/api/search", {
          query: spaced(CANARY),
          scopes: [POA],
        });
        expect(explicit.status).toBe(403);
        expect(explicit.text).not.toContain(CANARY);
        // control: owner finds it, so the search would have matched
        const ctrl = await api(srv, ownerToken, "POST", "/api/search", { query: spaced(CANARY) });
        expect(ctrl.text).toContain(CANARY);
      });
    },
    T,
  );

  test(
    "R2/R6 read cannot write; leaving a team removes its grants on the next call",
    async () => {
      await withFx(async ({ hub, owner, ownerToken, org, srv }) => {
        seed(hub, owner, POA, "contrato", `Contrato da unidade. Marcador ${CANARY}.`);
        org.createTeam({ slug: "poa", name: "POA" });
        const ana = org.addMember({
          email: "ana@review.test",
          displayName: "Ana",
          teams: ["poa"],
        });
        org.grant({ team: "poa", scope: POA, access: "read" });
        const tok = org.issueToken(ana.id).token;

        const ctrl = await api(srv, ownerToken, "POST", "/api/search", { query: spaced(CANARY) });
        expect(ctrl.text).toContain(CANARY);

        const before = await api(srv, tok, "POST", "/api/search", { query: spaced(CANARY) });
        expect(before.text).toContain(CANARY);

        const write = await api(srv, tok, "POST", "/api/ingest", {
          scope: POA,
          title: "tentativa",
          text: "texto qualquer suficientemente longo para ingerir",
          whySaved: "tentar escrever só com leitura",
        });
        expect(write.status).toBe(403);

        expect(org.removeTeamMember("poa", ana.id)).toBe(true);
        const me = (await api(srv, tok, "GET", "/api/me")).json as { readable: string[] };
        expect(me.readable).not.toContain(POA);
        const after = await api(srv, tok, "POST", "/api/search", { query: spaced(CANARY) });
        expect(after.status).toBe(200);
        expect(after.text).not.toContain(CANARY);
      });
    },
    T,
  );

  test(
    "R7 the server refuses a disk import over HTTP from a member with write",
    async () => {
      await withFx(async ({ dir, org, srv }) => {
        const secret = join(dir, "server-secret.md");
        writeFileSync(secret, "SEGREDO_DO_DISCO_DO_SERVIDOR_777 conteúdo privado do servidor");
        const ana = org.addMember({ email: "ana@review.test", displayName: "Ana" });
        org.grant({ member: ana.id, scope: POA, access: "write" });
        const tok = org.issueToken(ana.id).token;
        const out = await api(srv, tok, "POST", "/api/ingest", {
          scope: POA,
          filePath: secret,
          whySaved: "tentar ler o disco do servidor",
        });
        expect(out.status).toBeGreaterThanOrEqual(400);
        const search = await api(srv, tok, "POST", "/api/search", {
          query: "SEGREDO DO DISCO DO SERVIDOR 777",
        });
        expect(search.text).not.toContain("SEGREDO_DO_DISCO_DO_SERVIDOR_777");
      });
    },
    T,
  );

  test(
    "R6 an attachment ticket issued under a grant is not redeemable after that grant is gone",
    async () => {
      await withFx(async ({ hub, owner, org, srv }) => {
        const art = attachmentArtifact(hub, owner);
        const ana = org.addMember({ email: "ana@review.test", displayName: "Ana" });
        org.grant({ member: ana.id, scope: POA, access: "read" });
        const tok = org.issueToken(ana.id).token;
        const zoom = await api(
          srv,
          tok,
          "GET",
          `/api/zoom?artifactId=${encodeURIComponent(art.artifact.id)}&requestTicket=1`,
        );
        expect(zoom.status).toBe(200);
        const ticketId = (zoom.json as { tickets: { ticketId: string }[] }).tickets[0]?.ticketId;
        if (!ticketId) throw new Error("ticket");
        expect(org.revokeGrant({ member: ana.id, scope: POA })).toBe(true);
        // Access to POA is gone on the next call ...
        const zoom2 = await api(
          srv,
          tok,
          "GET",
          `/api/zoom?artifactId=${encodeURIComponent(art.artifact.id)}`,
        );
        expect(zoom2.status).not.toBe(200);
        // ... so the bytes of a POA attachment must not be served either.
        const redeem = await api(srv, tok, "GET", `/tickets/${ticketId}`);
        expect(redeem.text).not.toContain("PNG_REVIEW!");
        expect(redeem.status).not.toBe(200);
      });
    },
    T,
  );

  test(
    "R5 removing a member kills the token and ends the open stream",
    async () => {
      await withFx(async ({ org, srv }) => {
        const ana = org.addMember({ email: "ana@review.test", displayName: "Ana" });
        org.grant({ member: ana.id, scope: POA, access: "read" });
        const tok = org.issueToken(ana.id).token;
        const s = await openSse(srv, tok);
        await waitFor(() => s.state.text.includes("event: snapshot"), "snapshot");
        expect(org.removeMember("ana@review.test")).toBe(true);
        expect((await api(srv, tok, "GET", "/api/me")).status).toBe(401);
        await waitFor(() => s.state.ended, "stream ends after remove");
        // re-adding the same e-mail creates a fresh identity with no old grants or tokens
        const again = org.addMember({ email: "ana@review.test", displayName: "Ana" });
        expect(again.id).not.toBe(ana.id);
        expect(org.effectiveAccess(again.id).readable).toEqual([]);
        expect((await api(srv, tok, "GET", "/api/me")).status).toBe(401);
      });
    },
    T,
  );

  test(
    "R6 leaving a team narrows an open stream (not only grant revocation)",
    async () => {
      await withFx(async ({ org, srv }) => {
        org.createTeam({ slug: "poa", name: "POA" });
        const ana = org.addMember({ email: "ana@review.test", displayName: "A", teams: ["poa"] });
        org.grant({ team: "poa", scope: POA, access: "read" });
        org.grant({ member: ana.id, scope: "research/global", access: "read" });
        const tok = org.issueToken(ana.id).token;
        const s = await openSse(srv, tok);
        await waitFor(() => s.state.text.includes("event: snapshot"), "snapshot");
        srv.sse.publish({
          event: "upsert",
          scope: POA,
          entityKind: "probe",
          data: { id: "p1-in" },
        });
        await waitFor(() => s.state.text.includes("p1-in"), "receives while member");
        org.removeTeamMember("poa", ana.id);
        srv.sse.publish({
          event: "upsert",
          scope: POA,
          entityKind: "probe",
          data: { id: "p2-out" },
        });
        srv.sse.publish({
          event: "upsert",
          scope: "research/global",
          entityKind: "probe",
          data: { id: "p3-still" },
        });
        await waitFor(() => s.state.text.includes("p3-still"), "still receives own scope");
        expect(s.state.text).not.toContain("p2-out");
        expect(s.state.ended).toBe(false);
        s.abort();
      });
    },
    T,
  );

  test(
    "R9 public origin: host/origin pairing, agent tokens, Host case, SSE for members",
    async () => {
      await withFx(async ({ org, srv, ownerToken, agentToken }) => {
        const ana = org.addMember({ email: "ana@review.test", displayName: "Ana" });
        org.grant({ member: ana.id, scope: POA, access: "read" });
        const tok = org.issueToken(ana.id).token;
        const loopHost = `127.0.0.1:${srv.port}`;
        const pubOrigin = `https://${PUBLIC_HOST}`;
        const b = (t: string) => `Bearer ${t}`;

        // member through public host, with and without public Origin
        expect(
          (await raw(srv.port, "GET", "/api/me", { Host: PUBLIC_HOST, Authorization: b(tok) }))
            .status,
        ).toBe(200);
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: PUBLIC_HOST,
              Origin: pubOrigin,
              Authorization: b(tok),
            })
          ).status,
        ).toBe(200);
        // Host header is case-insensitive: an upper-cased public Host is still the public site
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: PUBLIC_HOST.toUpperCase(),
              Authorization: b(ownerToken),
            })
          ).status,
        ).toBe(403);
        // agent and owner tokens refused on public host
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: PUBLIC_HOST,
              Authorization: b(agentToken),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: PUBLIC_HOST,
              Authorization: b(ownerToken),
            })
          ).status,
        ).toBe(403);
        // cross pairing refused both ways
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: loopHost,
              Origin: pubOrigin,
              Authorization: b(ownerToken),
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: PUBLIC_HOST,
              Origin: `http://${loopHost}`,
              Authorization: b(tok),
            })
          ).status,
        ).toBe(403);
        // explicit :443 or trailing dot is not the configured host and not loopback
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: `${PUBLIC_HOST}.`,
              Authorization: b(ownerToken),
            })
          ).status,
        ).toBe(403);
        // UI and launch hidden on public host, even with auth
        for (const p of [
          "/",
          "/index.html",
          "/app.js",
          "/styles.css",
          "/theme-init.js",
          "/auth/launch?code=x",
        ]) {
          expect((await raw(srv.port, "GET", p, { Host: PUBLIC_HOST })).status).toBe(404);
        }
        // loopback still works for owner and agent
        expect((await api(srv, ownerToken, "GET", "/api/me")).status).toBe(200);
        expect((await api(srv, agentToken, "GET", "/api/me")).status).toBe(200);
        // unknown token on public host: 401
        expect(
          (
            await raw(srv.port, "GET", "/api/me", {
              Host: PUBLIC_HOST,
              Authorization: b("rsm_nope"),
            })
          ).status,
        ).toBe(401);
      }, `https://${PUBLIC_HOST}`);
    },
    T,
  );

  test(
    "R9 public origin validation rejects unsafe values and accepts a plain FQDN",
    async () => {
      const tokenStore = new TokenPolicyStore();
      const dir = mkdtempSync(join(tmpdir(), "rst-review-po-"));
      const db = openStudioDatabase({ dbPath: join(dir, "s.db"), vaultDir: join(dir, "v") });
      try {
        const hub = new StudioHub({ studioDb: db });
        for (const bad of [
          "http://brain.example.com",
          "https://brain.example.com/",
          "https://brain.example.com/mcp",
          "https://user:pw@brain.example.com",
          "https://*.example.com",
          "https://10.0.0.1",
          "https://[::1]",
          "https://localhost",
          "https://app.localhost",
          "https://Brain.Example.com",
          "https://brain",
          "https://brain.example.com:443",
          "",
        ]) {
          await expect(
            startStudioHttpServer({
              hub,
              tokenStore,
              host: "127.0.0.1",
              port: 0,
              publicOrigin: bad,
            }),
          ).rejects.toThrow();
        }
        const ok = await startStudioHttpServer({
          hub,
          tokenStore,
          host: "127.0.0.1",
          port: 0,
          publicOrigin: "https://brain.example.com:8443",
        });
        await ok.close();
      } finally {
        await db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    T,
  );
});

describe("org CLI parsing (in-process runOrgCommand)", () => {
  function cliFlag(argv: readonly string[]) {
    // same semantics as src/cli/main.ts getFlag
    return (name: string): string | undefined => {
      const idx = argv.indexOf(`--${name}`);
      if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1];
      const eq = argv.find((a) => a.startsWith(`--${name}=`));
      return eq ? eq.slice(name.length + 3) : undefined;
    };
  }
  async function withOrg(fn: (org: OrgDirectory, dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "rst-review-cli-"));
    const db = openStudioDatabase({ dbPath: join(dir, "s.db"), vaultDir: join(dir, "v") });
    try {
      fn(new OrgDirectory(db.db, { actor: "review" }), dir);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const run = (org: OrgDirectory, argv: string[]) => runOrgCommand(org, argv, cliFlag(argv));

  test("R10 CSV: BOM, CRLF, quoted commas and quotes, blank lines, reimport is additive", async () => {
    await withOrg((org, dir) => {
      const csv = join(dir, "p.csv");
      writeFileSync(
        csv,
        '﻿Email,Name,Teams\r\nana@x.test,"Souza, Ana ""Aninha""",poa;todos\r\n\r\nBRUNO@X.test,Bruno,sp\r\n',
      );
      const first = run(org, ["org", "member", "import", "--csv", csv]) as Record<string, number>;
      expect(first).toEqual({ created: 2, updated: 0, teamsCreated: 3, memberships: 3 });
      expect(org.getMember("ana@x.test")?.displayName).toBe('Souza, Ana "Aninha"');
      expect(org.getMember("bruno@x.test")?.email).toBe("bruno@x.test");

      writeFileSync(csv, "email,name,teams\nana@x.test,Ana S.,poa\n");
      const second = run(org, ["org", "member", "import", "--csv", csv]) as Record<string, number>;
      expect(second).toEqual({ created: 0, updated: 1, teamsCreated: 0, memberships: 0 });
      expect(org.getMember("ana@x.test")?.displayName).toBe("Ana S.");
      const todos = org.listTeams().find((t) => t.slug === "todos");
      expect(todos?.memberCount).toBe(1);
    });
  });

  test("R10 an invalid row aborts the whole import with no partial writes", async () => {
    await withOrg((org, dir) => {
      const csv = join(dir, "bad.csv");
      writeFileSync(csv, "email,name,teams\nok@x.test,Ok,poa\nnot-an-email,Bad,poa\n");
      expect(() => run(org, ["org", "member", "import", "--csv", csv])).toThrow(/row 2/);
      expect(org.stats().members).toBe(0);
      expect(org.stats().teams).toBe(0);
    });
  });

  test("CLI positional targets work after valued flags; token revoke by id", async () => {
    await withOrg((org) => {
      run(org, ["org", "member", "add", "--email", "ana@x.test", "--name", "Ana"]);
      const out = run(org, [
        "org",
        "member",
        "disable",
        "--db",
        "/nonexistent/x.db",
        "ana@x.test",
      ]) as {
        member: { status: string };
      };
      expect(out.member.status).toBe("disabled");
      run(org, ["org", "member", "enable", "ana@x.test", "--use-relembra"]);
      const issued = run(org, ["org", "token", "issue", "--member", "ana@x.test"]) as {
        tokenId: string;
        token: string;
      };
      expect(issued.token.startsWith("rsm_")).toBe(true);
      const listed = run(org, ["org", "token", "list", "--member", "ana@x.test"]) as {
        tokens: Record<string, unknown>[];
      };
      expect(JSON.stringify(listed)).not.toContain(issued.token);
      expect(run(org, ["org", "token", "revoke", issued.tokenId])).toEqual({ revoked: true });
      expect(() =>
        run(org, ["org", "grant", "--member", "ana@x.test", "--scope", "s", "--access", "admin"]),
      ).toThrow();
      expect(() =>
        run(org, [
          "org",
          "grant",
          "--member",
          "ana@x.test",
          "--team",
          "t",
          "--scope",
          "s",
          "--access",
          "read",
        ]),
      ).toThrow();
      expect(() => run(org, ["org", "member", "list", "--limit", "abc"])).toThrow();
    });
  });

  test("R4 tokens are stored only as hashes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-review-hash-"));
    const db = openStudioDatabase({ dbPath: join(dir, "s.db"), vaultDir: join(dir, "v") });
    try {
      const org = new OrgDirectory(db.db);
      const m = org.addMember({ email: "a@x.test", displayName: "A" });
      const { token } = org.issueToken(m.id);
      const dump = JSON.stringify(db.db.prepare("SELECT * FROM org_token").all());
      expect(dump).not.toContain(token);
      expect(dump).not.toContain(token.slice(4, 30));
      const events = JSON.stringify(org.listEvents(100));
      expect(events).not.toContain(token);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
