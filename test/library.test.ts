import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryNotFoundError, ScopeDeniedError } from "relembra";
import { ExternalFetchBlockedError } from "../src/security/policy.js";
import { sealEnvelope } from "../src/security/vault.js";
import type { JobState } from "../src/types.js";
import { capture, passageOf, principal, withLibrary } from "./support.js";

const scope = "research/global";
const owner = principal("owner", [scope]);

test("nothing is ever fetched for a client's scope, whatever is asked for or stored", () =>
  withLibrary(({ hub }) => {
    const client = "client/acme";
    const lead = principal("owner", [client]);
    const policy = { scope: client, allowExternalFetch: true };
    expect(() => hub.setScopePolicy(lead, policy)).toThrow(ScopeDeniedError);
    expect(hub.getScopePolicy(lead, client).allowExternalFetch).toBe(false);
    expect(() => hub.requireFetchAllowed(lead, client)).toThrow(ExternalFetchBlockedError);
    const stored = "INSERT INTO scope_policy VALUES ('client/acme', 1, 'standard', 30, 0)";
    expect(() => hub.db.exec(stored)).toThrow("CHECK constraint failed");
  }));

test("a capture needs a reason with twelve characters that can be seen", () =>
  withLibrary(({ hub }) => {
    const save = (whySaved: string) => () => capture(hub, owner, "a", "Text", { whySaved });
    for (const why of ["", "eleven char", "elevenchars", "\t\u00a0short\u200b".padEnd(40)]) {
      expect(save(why)).toThrow("at least 12");
    }
    expect(save("twelve\ud800 characters")).toThrow("well-formed");
    expect(save("twelve letters")).not.toThrow();
    expect(hub.listArtifacts(owner)).toHaveLength(1);
  }));

test("a capture that fails at the last moment leaves neither rows nor sealed files", () =>
  withLibrary(({ dir, hub }) => {
    const input = {
      opId: "refused",
      scope,
      modality: "web_article",
      canonicalKey: "url:https://example.org/page",
      rawSubmittedRef: "https://example.org/page",
      whySaved: "Show that nothing is left behind",
      title: "Page",
      original: "<p>Page</p>",
      items: [{ itemKind: "web_article", text: "Page" }],
    } as const;
    const sealed = () => readdirSync(join(dir, "vault"), { recursive: true }).length;
    expect(() =>
      hub.ingestExtractedArtifact(owner, input, () => {
        expect(sealed()).toBe(5);
        throw new Error("the job was cancelled");
      }),
    ).toThrow("cancelled");
    expect(sealed()).toBe(3); // the master key and two empty folders
    expect(hub.listArtifacts(owner)).toEqual([]);
    expect(hub.ingestExtractedArtifact(owner, input).deduped).toBe(false);
    expect(hub.ingestExtractedArtifact(owner, input).deduped).toBe(true);
    expect(sealed()).toBe(5);
  }));

test("no part of a secret is stored, wherever it stands and however it is cut", () =>
  withLibrary(({ dir, hub }) => {
    const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz0123";
    // Longer than a passage, so its lines end up in several.
    const lines = Array.from({ length: 40 }, (_, n) => `${n}Zq`.padEnd(64, "Kx7"));
    const key = ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join("\n");
    const text = `# Setup ${token}\nBefore\n${key}\nAfter`;
    const { artifact, secretsBlocked } = capture(hub, owner, "leaky", text, {
      title: `Title ${token}`,
      authorOrChannel: `Author ${token}`,
      rawSubmittedRef: "https://user:pass@example.org/leaky?api_key=xyz987&ok=1#token=leak",
      whySaved: `Because of ${token}`,
      taskContext: `Task ${token}`,
      tags: ["fine", token],
      original: `<p>${token}</p>`,
      items: [
        { itemKind: "web_article", text },
        {
          itemKind: "github_ast_map",
          text,
          passages: [...lines, token].map((line) => ({
            text: line,
            contextHeader: `leaky | ${token}`,
            sectionPath: token,
            filePath: token,
            symbolName: token,
          })),
        },
      ],
    });
    expect(secretsBlocked).toBeGreaterThan(5);
    const { spans, captureEvents } = hub.zoomArtifactOrSpan(owner, { artifactId: artifact.id });
    expect(spans[0]?.text).toBe(
      "# Setup [REDACTED:github_token]\nBefore\n[REDACTED:private_key]\nAfter",
    );
    expect(captureEvents[0]?.rawSubmittedRef).toStartWith("https://example.org/leaky?");
    expect(hub.readOriginal(owner, artifact.id).bytes.toString()).toBe(
      "<p>[REDACTED:github_token]</p>",
    );
    // Pages as 0.11 sealed them: one in UTF-16, and one whose tags cut the token in two.
    const [envelope = ""] = readdirSync(join(dir, "vault", "envelopes"));
    const sealAsBefore = (page: string) =>
      sealEnvelope(join(dir, "vault"), envelope.replace(".env", ""), page);
    sealAsBefore(Buffer.from(`<p>${token}</p>`, "utf16le").toString("utf8"));
    expect(hub.readOriginal(owner, artifact.id).bytes.toString()).toBe(
      "<p>[REDACTED:github_token]</p>",
    );
    sealAsBefore(`<p>${token.slice(0, 9)}<b>${token.slice(9)}</b></p>`);
    expect(() => hub.readOriginal(owner, artifact.id)).toThrow(MemoryNotFoundError);

    const stored = ["studio.db", "studio.db-wal"]
      .map((file) => readFileSync(join(dir, file), "latin1"))
      .join("");
    expect(stored).toContain("[REDACTED:github_token]");
    for (const secret of ["ghp_", "user:pass", "xyz987", "token=leak", "ZqKx7"]) {
      expect(stored.includes(secret), secret).toBe(false);
    }
  }));

test("a part keeps the licence it was captured under", () =>
  withLibrary(({ hub }) => {
    const save = (licenseSpdx: string, ...texts: [string, ...string[]]) => {
      const [docs, code] = texts;
      return capture(hub, owner, "repo", "", {
        modality: "github_repo",
        repoCommitSha: "abcdef0",
        licenseSpdx,
        items: [
          { itemKind: "github_doc", text: docs },
          ...(code ? [{ itemKind: "github_ast_map" as const, text: code }] : []),
        ],
      }).artifact;
    };
    const { id } = save("AGPL-3.0-only", "Guide to copyleft", "Copyleft code");
    expect(save("MIT", "Guide to permissive").cleanRoomTier).toBe("permissive");
    const shown = (cleanRoomMode: "strict_mit" | "standard") => {
      const reader = principal("reader", [scope], { cleanRoomMode });
      const found = hub.search(reader, {
        query: "copyleft code guide",
        limit: 9,
        maxPerArtifact: 9,
      });
      const read = hub.zoomArtifactOrSpan(reader, { artifactId: id }).spans;
      expect(found.hits.map((hit) => hit.text).sort()).toEqual(read.map((s) => s.text).sort());
      return read.map((span) => span.text);
    };
    expect(shown("strict_mit")).toEqual(["Guide to permissive"]);
    expect(shown("standard")).toEqual(["Copyleft code", "Guide to permissive"]);
  }));

test("a dossier and a comparison cite current text only, and say why they stopped being true", () =>
  withLibrary(({ hub }) => {
    const { id } = capture(hub, owner, "source", "First text").artifact;
    const cite = (passage = passageOf(hub, owner, id)) => {
      const common = { scope, slug: "about", title: "About" };
      const claims = [
        { claimText: "It says so", status: "supported" as const, sources: [passage] },
      ];
      hub.compileDossier(owner, { ...common, topicKind: "topic", bodyMarkdown: "Body", claims });
      const cell = { criterionKey: "says", valueText: "Yes", verdictStatus: "verified" as const };
      hub.upsertComparisonMatrix(owner, {
        ...common,
        criteria: ["says"],
        cells: [{ ...passage, ...cell }],
      });
    };
    const state = () => {
      const [dossier] = hub.listDossiers(owner);
      const [matrix] = hub.listComparisonMatrices(owner);
      expect(matrix?.staleReason).toBe(dossier?.staleReason ?? null);
      expect(dossier?.claims[0]?.claimStatus).toBe(dossier?.staleReason ? "stale" : "supported");
      expect(matrix?.cells[0]?.verdictStatus).toBe(matrix?.staleReason ? "stale" : "verified");
      return dossier?.staleReason;
    };
    const first = passageOf(hub, owner, id);
    cite();
    expect(state()).toBeNull();
    hub.recordCheck(owner, id, "unreachable");
    expect(state()).toBe("artifact_freshness_changed");
    hub.recordCheck(owner, id, "fresh");
    expect(state()).toBeNull();

    capture(hub, owner, "source", "Second text");
    expect(state()).toBe("newer_source_revision");
    expect(() => cite(first)).toThrow(MemoryNotFoundError);
    cite();
    expect(state()).toBeNull();

    const cell = { artifactId: id, criterionKey: "says", valueText: "Yes" };
    const compare = (over: { itemId?: string; spanId?: string }) => () =>
      hub.upsertComparisonMatrix(owner, {
        scope,
        slug: "about",
        title: "About",
        criteria: ["says"],
        cells: [{ ...cell, verdictStatus: "verified", ...over }],
      });
    expect(compare({})).toThrow("requires itemId and spanId");
    expect(compare({ itemId: first.itemId })).toThrow("requires itemId and spanId");
    expect(state()).toBeNull();
  }));

test("a job moves only as its model allows, and one nobody ended is reported as interrupted", () => {
  const next: Record<JobState, JobState[]> = {
    queued: ["working", "failed", "cancelled"],
    working: ["input_required", "completed", "failed", "cancelled"],
    input_required: ["cancelled"],
    completed: [],
    failed: [],
    cancelled: [],
  };
  const states = Object.keys(next) as JobState[];
  let now = 0;
  return withLibrary(
    ({ hub }) => {
      const create = (opId: string, state: JobState) => {
        const job = hub.createJob(owner, {
          scope,
          opId,
          requestHash: "hash",
          submittedUrl: null,
          modality: "agent_note",
        });
        for (const step of [["working"], [state]] as const) {
          if (job.state !== state) hub.moveJob(job.taskId, step[0], { stage: "test" });
        }
        const { taskId } = job;
        return { taskId, state: () => hub.getJob(owner, taskId)?.state };
      };
      for (const from of states) {
        for (const to of states) {
          const { taskId, state } = create(`${from} to ${to}`, from);
          expect(state()).toBe(from);
          const isAllowed = next[from].includes(to);
          expect(hub.moveJob(taskId, to, { stage: "test" }), `${from} to ${to}`).toBe(isAllowed);
          expect(state()).toBe(isAllowed ? to : from);
        }
      }
      const open = (["queued", "working", "input_required", "completed"] as const).map((state) =>
        create(`left ${state}`, state),
      );
      now += 15 * 60_000 + 1;
      expect(open.map((job) => job.state())).toEqual([
        "failed",
        "failed",
        "input_required",
        "completed",
      ]);
      expect(hub.getJob(owner, open[0]?.taskId ?? "")?.errorCode).toBe("interrupted");
    },
    () => now,
  );
});
