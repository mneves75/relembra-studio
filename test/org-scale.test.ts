import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildLocalNotePayload } from "../src/connectors/note.js";
import { openStudioDatabase } from "../src/db/database.js";
import { createStudioHub } from "../src/db/hub.js";
import { OrgDirectory } from "../src/org/directory.js";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";
import { STUDIO_VERSION } from "../src/version.js";

/**
 * Company-scale isolation proof. Every member signs in over real HTTP with their own token and
 * searches for their unit's marker plus two other units' markers; nothing from another unit may
 * come back. The suite runs a small company; set RELEMBRA_STUDIO_SCALE_MEMBERS=3000 for the
 * release evidence and RELEMBRA_STUDIO_SCALE_OUT=<file> to keep the JSON report.
 */
const MEMBERS = Number.parseInt(process.env["RELEMBRA_STUDIO_SCALE_MEMBERS"] ?? "300", 10);
const REPORT_PATH = process.env["RELEMBRA_STUDIO_SCALE_OUT"];
const UNIT_SIZE = 50;
const UNITS = Math.ceil(MEMBERS / UNIT_SIZE);
const DOCS_PER_UNIT = Math.max(3, Math.round(MEMBERS / 60));
const GENERAL_DOCS = 20;
const CONCURRENCY = 8;
const SCOPE_ALL = "empresa/geral";

const unitSlug = (unit: number): string => `unidade-${String(unit).padStart(3, "0")}`;
const unitScope = (unit: number): string => `empresa/${unitSlug(unit)}`;
/** Deterministic per-unit marker; only stored content carries the underscored form. */
const unitCanary = (unit: number): string =>
  `CANARIO_U${String(unit).padStart(3, "0")}_${String(100_000 + ((unit * 7_919) % 899_999))}`;
const asQuery = (...canaries: string[]): string =>
  canaries.map((canary) => canary.replaceAll("_", " ")).join(" ");

function percentiles(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number): number =>
    Math.round((sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0) * 100) /
    100;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

async function pool<T>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        await worker(items[index] as T, index);
      }
    }),
  );
}

test(`company scale: ${MEMBERS} members each see their own unit and never another's`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rst-org-scale-"));
  const dbPath = join(dir, "studio.db");
  const db = openStudioDatabase({ dbPath, vaultDir: join(dir, "vault") });
  const timings: Record<string, number> = {};
  const timed = <T>(label: string, fn: () => T): T => {
    const start = performance.now();
    const out = fn();
    timings[label] = Math.round(performance.now() - start);
    return out;
  };
  try {
    const hub = createStudioHub({ studioDb: db });
    const ownerScopes = [SCOPE_ALL, ...Array.from({ length: UNITS }, (_, unit) => unitScope(unit))];
    const owner: StudioPrincipal = {
      id: "dona",
      readable: ownerScopes,
      writable: ownerScopes,
      promotable: ownerScopes,
      owned: ownerScopes,
      pinnable: ownerScopes,
      trustCeiling: "owner",
      cleanRoomMode: "standard",
      actorKind: "human",
      provenance: { agent: "cli", harness: "test", model: "local", host: "localhost" },
    };
    const ownerToken = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(ownerToken, owner);
    const org = new OrgDirectory(db.db, { actor: "scale-test" });

    // Corpus: every unit holds its own marker; the company-wide scope holds none.
    const ingest = (scope: string, slug: string, title: string, text: string): void => {
      const payload = buildLocalNotePayload({
        modality: "local_doc",
        title,
        text,
        canonicalKey: `doc:${slug}`,
      });
      if (payload.kind !== "ok") throw new Error("expected ok payload");
      hub.ingestExtractedArtifact(owner, {
        ...payload.data,
        opId: `seed-${slug}`,
        scope,
        rawSubmittedRef: `file:///acervo/${slug}.md`,
        whySaved: "Documento sintético do acervo corporativo de escala",
        extractorUsed: payload.extractorUsed,
        ssrfPolicyOk: true,
      });
    };
    timed("ingestCorpusMs", () => {
      for (let n = 0; n < GENERAL_DOCS; n += 1) {
        ingest(
          SCOPE_ALL,
          `geral-${n}`,
          `Política geral ${n}`,
          `Diretriz ${n} válida para a empresa inteira: reembolso em até trinta dias. MARCADOR_GERAL.`,
        );
      }
      for (let unit = 0; unit < UNITS; unit += 1) {
        for (let n = 0; n < DOCS_PER_UNIT; n += 1) {
          ingest(
            unitScope(unit),
            `${unitSlug(unit)}-${n}`,
            `Contrato ${n} da ${unitSlug(unit)}`,
            `Cláusula ${n} com condições comerciais restritas à unidade. Marcador ${unitCanary(unit)}.`,
          );
        }
      }
    });

    // Directory: one roster import, one team per unit, one grant per team.
    const roster = Array.from({ length: MEMBERS }, (_, i) => ({
      email: `pessoa${String(i).padStart(5, "0")}@empresa.test`,
      displayName: `Pessoa ${i}`,
      teams: ["todos", unitSlug(Math.floor(i / UNIT_SIZE))],
    }));
    const imported = timed("importRosterMs", () => org.importMembers(roster));
    expect(imported).toEqual({
      created: MEMBERS,
      updated: 0,
      teamsCreated: UNITS + 1,
      memberships: MEMBERS * 2,
    });
    timed("grantMs", () => {
      org.grant({ team: "todos", scope: SCOPE_ALL, access: "read" });
      for (let unit = 0; unit < UNITS; unit += 1) {
        org.grant({ team: unitSlug(unit), scope: unitScope(unit), access: "write" });
      }
    });
    const people = timed("issueTokensMs", () =>
      roster.map((row, i) => ({
        email: row.email,
        unit: Math.floor(i / UNIT_SIZE),
        token: org.issueToken(row.email, { label: "escala" }).token,
      })),
    );

    const srv = await startStudioHttpServer({
      hub,
      tokenStore,
      host: "127.0.0.1",
      port: 0,
      orgDirectory: org,
    });
    const failures: string[] = [];
    const leaks: string[] = [];
    const latency = { me: [] as number[], search: [] as number[], mcp: [] as number[] };
    const call = async (
      token: string,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<{ status: number; text: string; ms: number }> => {
      const start = performance.now();
      const resp = await fetch(`${srv.url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await resp.text();
      return { status: resp.status, text, ms: performance.now() - start };
    };
    const foreignUnits = (unit: number): [number, number] => [
      (unit + 1) % UNITS,
      (unit + Math.max(2, Math.floor(UNITS / 2))) % UNITS,
    ];
    const probe = (unit: number): string =>
      asQuery(unitCanary(unit), ...foreignUnits(unit).map(unitCanary));
    const judge = (who: string, surface: string, unit: number, text: string): void => {
      if (!text.includes(unitCanary(unit))) failures.push(`${who} ${surface}: own unit missing`);
      for (const other of foreignUnits(unit)) {
        if (text.includes(unitCanary(other))) leaks.push(`${who} ${surface}: saw unit ${other}`);
      }
    };

    let ownerControls = 0;
    let mcpChecked = 0;
    let offboarded = 0;
    let offboardedDenied = 0;
    let neighborsStillActive = 0;
    try {
      // Every member: identity and search over HTTP.
      await pool(people, async (person, i) => {
        const me = await call(person.token, "GET", "/api/me");
        latency.me.push(me.ms);
        const expected = JSON.stringify([SCOPE_ALL, unitScope(person.unit)]);
        const actual =
          me.status === 200
            ? JSON.stringify((JSON.parse(me.text) as { readable: string[] }).readable)
            : `HTTP ${me.status}`;
        if (actual !== expected) failures.push(`${person.email} /api/me: ${actual}`);

        const search = await call(person.token, "POST", "/api/search", {
          query: probe(person.unit),
        });
        latency.search.push(search.ms);
        if (search.status !== 200) failures.push(`${person.email} search: HTTP ${search.status}`);
        judge(person.email, "search", person.unit, search.text);

        // Control: the same query run by the owner does surface the other units, so a clean
        // member result is the access check at work and not a query that matches nothing.
        if (i % 50 === 0) {
          const control = await call(ownerToken, "POST", "/api/search", {
            query: probe(person.unit),
            limit: 50,
          });
          ownerControls += 1;
          if (!foreignUnits(person.unit).some((u) => control.text.includes(unitCanary(u)))) {
            failures.push(`owner control for unit ${person.unit} found no other unit`);
          }
        }

        // One member in ten also goes through the per-person MCP endpoint.
        if (i % 10 === 5) {
          const mcp = await call(person.token, "POST", "/mcp", {
            jsonrpc: "2.0",
            id: i,
            method: "tools/call",
            params: { name: "kb_search", arguments: { query: probe(person.unit) } },
          });
          latency.mcp.push(mcp.ms);
          mcpChecked += 1;
          if (mcp.status !== 200) failures.push(`${person.email} mcp: HTTP ${mcp.status}`);
          judge(person.email, "mcp", person.unit, mcp.text);
        }
      });

      // Offboard one member in ten; each is refused on the very next call, neighbors are not.
      const leaving = people.filter((_, i) => i % 10 === 0);
      const disableMs: number[] = [];
      for (const person of leaving) {
        const start = performance.now();
        org.disableMember(person.email);
        disableMs.push(performance.now() - start);
      }
      offboarded = leaving.length;
      await pool(leaving, async (person) => {
        const after = await call(person.token, "GET", "/api/me");
        if (after.status === 401) offboardedDenied += 1;
        else failures.push(`${person.email} still answered HTTP ${after.status} after disable`);
      });
      await pool(
        people.filter((_, i) => i % 10 === 1),
        async (person) => {
          const still = await call(person.token, "POST", "/api/search", {
            query: probe(person.unit),
          });
          if (still.status === 200 && still.text.includes(unitCanary(person.unit))) {
            neighborsStillActive += 1;
          } else {
            failures.push(`${person.email} lost access when a colleague was disabled`);
          }
        },
      );

      const stats = org.stats();
      const report = {
        studioVersion: STUDIO_VERSION,
        generatedAt: new Date().toISOString(),
        members: MEMBERS,
        teams: stats.teams,
        grants: stats.grants,
        tokensIssued: MEMBERS,
        documents: GENERAL_DOCS + UNITS * DOCS_PER_UNIT,
        checks: {
          membersIdentityChecked: latency.me.length,
          memberSearchesChecked: latency.search.length,
          memberMcpSearchesChecked: mcpChecked,
          ownerControlQueries: ownerControls,
          offboarded,
          offboardedDeniedOnNextCall: offboardedDenied,
          neighborsStillActive,
        },
        crossUnitLeaks: leaks.length,
        failures: failures.length,
        latencyMs: {
          me: percentiles(latency.me),
          search: percentiles(latency.search),
          mcpSearch: percentiles(latency.mcp),
          disableMember: percentiles(disableMs),
        },
        setupMs: timings,
        dbBytes: statSync(dbPath).size,
        host: {
          runtime: `bun ${Bun.version}`,
          platform: `${process.platform} ${process.arch}`,
          loadAverage1m: Math.round((loadavg()[0] ?? 0) * 100) / 100,
          requestConcurrency: CONCURRENCY,
        },
      };
      if (REPORT_PATH) {
        const out = resolve(REPORT_PATH);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
      }

      expect(leaks).toEqual([]);
      expect(failures).toEqual([]);
      expect(latency.me.length).toBe(MEMBERS);
      expect(latency.search.length).toBe(MEMBERS);
      expect(mcpChecked).toBeGreaterThan(0);
      expect(ownerControls).toBeGreaterThan(0);
      expect(offboardedDenied).toBe(offboarded);
      expect(neighborsStillActive).toBe(people.filter((_, i) => i % 10 === 1).length);
      expect(stats.activeMembers).toBe(MEMBERS - offboarded);
    } finally {
      await srv.close();
    }
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 1_800_000);
