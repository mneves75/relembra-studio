import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_PROTOCOL_VERSION } from "relembra";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { formatTokenHint, generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

function rawHttpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Relembra Studio Step 4: HTTP Security, SSE Parity & One-Shot Tickets", () => {
  test("blocks foreign Host/Origin (403 CVE-2025-66414), enforces CSPRNG Bearer auth (401), streams SSE snapshot/upsert & serves one-shot ticket once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-http-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner: StudioPrincipal = {
          id: "marcus",
          readable: ["research/global"],
          writable: ["research/global"],
          promotable: [],
          owned: ["research/global"],
          pinnable: ["research/global"],
          trustCeiling: "owner",
          cleanRoomMode: "standard",
          actorKind: "human",
          provenance: { agent: "claude", harness: "web", model: "opus", host: "m5" },
        };
        const token = generateCsprngToken();
        const tokenStore = new TokenPolicyStore();
        tokenStore.register(token, owner);

        const srv = await startStudioHttpServer({
          hub,
          tokenStore,
          host: "127.0.0.1",
          port: 0,
        });
        try {
          // 1. CVE-2025-66414: spoofed Host header & foreign Origin MUST return 403
          const badHost = await rawHttpGet(srv.port, "/api/health", {
            Host: "attacker.example:4318",
          });
          expect(badHost.status).toBe(403);

          const badOrigin = await rawHttpGet(srv.port, "/api/health", {
            Host: `127.0.0.1:${srv.port}`,
            Origin: "https://evil.example",
          });
          expect(badOrigin.status).toBe(403);

          // 2. Missing / wrong Bearer token returns 401
          const noAuth = await fetch(`${srv.url}/api/me`);
          expect(noAuth.status).toBe(401);
          const badAuth = await fetch(`${srv.url}/api/me`, {
            headers: { Authorization: "Bearer wrong_token_value" },
          });
          expect(badAuth.status).toBe(401);

          // 3. Authenticated Streamable HTTP /mcp call succeeds
          const mcpResp = await fetch(`${srv.url}/mcp`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          });
          expect(mcpResp.status).toBe(200);
          const mcpBody = (await mcpResp.json()) as { result: { tools: unknown[] } };
          expect(mcpBody.result.tools.length).toBe(16);

          // 4. Open SSE stream, verify initial snapshot, then ingest and verify live upsert!
          const ac = new AbortController();
          const sseResp = await fetch(`${srv.url}/api/events`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: ac.signal,
          });
          expect(sseResp.status).toBe(200);
          const reader = sseResp.body?.getReader();
          if (!reader) throw new Error("expected readable SSE stream");

          const decoder = new TextDecoder();
          let collected = "";
          const readUntil = async (needle: string) => {
            for (let i = 0; i < 30; i++) {
              if (collected.includes(needle)) return;
              const chunk = await reader.read();
              if (chunk.done) break;
              collected += decoder.decode(chunk.value, { stream: true });
              if (collected.includes(needle)) return;
            }
            throw new Error(`Timed out waiting for SSE substring: ${needle}\nGot:\n${collected}`);
          };

          await readUntil("event: snapshot");

          // Ingest artifact with binary attachment directly via /api/ingest or hub + check SSE upsert
          const ing = hub.ingestExtractedArtifact(owner, {
            opId: "op-http-att-1",
            scope: "research/global",
            modality: "video",
            canonicalKey: "yt:httpTicketTest",
            rawSubmittedRef: "https://youtu.be/httpTicketTest",
            whySaved: "Test SSE live update and one-shot attachment ticket download",
            title: "Ticket Video",
            items: [
              {
                itemKind: "video_keyframe",
                text: "Keyframe diagram token proof",
                spans: [
                  {
                    ordinal: 0,
                    startOffset: 0,
                    endOffset: 28,
                    text: "Keyframe diagram token proof",
                    contextHeader: "Ticket Video | @00:10:slide=1",
                    textHash: "kfhash",
                    sectionPath: "@00:10:slide=1",
                    timeStartMs: 10_000,
                    timeEndMs: 12_000,
                    pageNumber: null,
                    filePath: null,
                    symbolName: null,
                    keyframeAttachmentId: "att_http_1",
                  },
                ],
                attachments: [
                  {
                    id: "att_http_1",
                    sha256: "deadbeef",
                    mime: "image/png",
                    bytes: 15,
                    filename: "slide-proof.png",
                    kind: "image",
                    extractor: "macos_vision",
                    rawData: Buffer.from("PNG_TICKET_DATA"),
                  },
                ],
              },
            ],
            extractorUsed: "yt_dlp",
            ssrfPolicyOk: true,
          });
          srv.sse.publish({
            event: "upsert",
            scope: "research/global",
            entityKind: "artifact_upsert",
            data: { id: ing.artifact.id },
          });

          await readUntil("event: upsert");
          ac.abort();

          // 5. Zoom with requestTicket=1 -> download once (200) -> second download returns 404!
          const zoomResp = await fetch(
            `${srv.url}/api/zoom?artifactId=${encodeURIComponent(ing.artifact.id)}&requestTicket=1`,
            { headers: { Authorization: `Bearer ${token}` } },
          );
          expect(zoomResp.status).toBe(200);
          const zoomJson = (await zoomResp.json()) as {
            tickets: { ticketId: string }[];
          };
          const ticketId = zoomJson.tickets[0]?.ticketId;
          if (!ticketId) throw new Error("expected ticketId");

          const firstDownload = await fetch(`${srv.url}/tickets/${ticketId}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          expect(firstDownload.status).toBe(200);
          expect(firstDownload.headers.get("cache-control")).toBe("no-store");
          expect(await firstDownload.text()).toBe("PNG_TICKET_DATA");

          const replayDownload = await fetch(`${srv.url}/tickets/${ticketId}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          expect(replayDownload.status).toBe(404);

          // 6. Wrong-port and portless Host header MUST be rejected with 403.
          const wrongPortHost = await rawHttpGet(srv.port, "/api/health", {
            Host: `127.0.0.1:${srv.port + 1}`,
          });
          expect(wrongPortHost.status).toBe(403);
          const portlessHost = await rawHttpGet(srv.port, "/api/health", {
            Host: "127.0.0.1",
          });
          expect(portlessHost.status).toBe(403);

          // 7. MCP protocol header negotiation & non-owner eval/approve gates.
          expect(mcpResp.headers.get("mcp-protocol-version")).toBe(MCP_PROTOCOL_VERSION);
          const badProtoMcp = await fetch(`${srv.url}/mcp`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "MCP-Protocol-Version": "1999-01-01",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
          });
          expect(badProtoMcp.status).toBe(400);

          const agentToken = generateCsprngToken();
          const agentPrincipal: StudioPrincipal = {
            id: "http-agent",
            readable: ["research/global"],
            writable: ["research/global"],
            promotable: [],
            owned: [],
            pinnable: [],
            trustCeiling: "agent",
            cleanRoomMode: "strict_mit",
            actorKind: "agent",
            provenance: { agent: "pi", harness: "http", model: "gemini", host: "m5" },
          };
          tokenStore.register(agentToken, agentPrincipal);

          const agentEvalGet = await fetch(`${srv.url}/api/eval/runs`, {
            headers: { Authorization: `Bearer ${agentToken}` },
          });
          expect(agentEvalGet.status).toBe(403);

          const agentEvalRun = await fetch(`${srv.url}/api/eval/run`, {
            method: "POST",
            headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
            body: "{}",
          });
          expect(agentEvalRun.status).toBe(403);

          const zoomInfo = hub.zoomArtifactOrSpan(owner, { artifactId: ing.artifact.id });
          const sp = zoomInfo.spans[0];
          if (!sp) throw new Error("expected span");
          const cand = hub.proposeFactCandidate(agentPrincipal, {
            scope: "research/global",
            itemId: sp.itemId,
            spanId: sp.spanId,
            proposedText: "HTTP agent cannot approve Layer 3 fact.",
          });
          const agentApprove = await fetch(`${srv.url}/api/facts/${cand.id}/approve`, {
            method: "POST",
            headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
            body: "{}",
          });
          expect(agentApprove.status).toBe(403);

          // 8. One-time loopback launch code: foreign Host blocked (403, code stays unspent), first local GET redirects once (302), second returns 404
          const launchCode = srv.issueLaunchCode(token, 60_000);
          const evilLaunch = await rawHttpGet(
            srv.port,
            `/auth/launch?code=${encodeURIComponent(launchCode)}`,
            { Host: `evil.example:${srv.port}` },
          );
          expect(evilLaunch.status).toBe(403);

          const firstLaunch = await fetch(
            `${srv.url}/auth/launch?code=${encodeURIComponent(launchCode)}`,
            { redirect: "manual" },
          );
          expect(firstLaunch.status).toBe(302);
          expect(firstLaunch.headers.get("location")).toBe(`/#token=${encodeURIComponent(token)}`);
          expect(firstLaunch.headers.get("cache-control")).toBe("no-store");

          const secondLaunch = await fetch(
            `${srv.url}/auth/launch?code=${encodeURIComponent(launchCode)}`,
            { redirect: "manual" },
          );
          expect(secondLaunch.status).toBe(404);

          // 9. L-01: TokenPolicyStore trims custom tokens, rejects empty ones, and masks short hints
          const trimStore = new TokenPolicyStore();
          trimStore.register("  custom-trimmed-token-012345  ", agentPrincipal);
          expect(trimStore.authenticate("Bearer custom-trimmed-token-012345")?.id).toBe(
            "http-agent",
          );
          expect(() => trimStore.register("   ", agentPrincipal)).toThrow();
          expect(formatTokenHint("short")).toBe("***");
          expect(formatTokenHint("rst_1234567890abcdef")).toBe("rst_1234...");

          // 10. SEC-07 / SEC-17: Live SSE isolates job_upsert events per author/owner in shared scopes
          const agentSseAc = new AbortController();
          const ownerSseAc = new AbortController();
          const agentSse = await fetch(`${srv.url}/api/events`, {
            headers: { Authorization: `Bearer ${agentToken}` },
            signal: agentSseAc.signal,
          });
          const ownerSse = await fetch(`${srv.url}/api/events`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: ownerSseAc.signal,
          });
          const signals = await fetch(`${srv.url}/api/events?view=signals`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: ownerSseAc.signal,
          });
          const agentSignals = await fetch(`${srv.url}/api/events?view=signals`, {
            headers: { Authorization: `Bearer ${agentToken}` },
            signal: agentSseAc.signal,
          });
          const readStreamFor = async (resp: Response, durationMs: number): Promise<string> => {
            const rdr = resp.body?.getReader();
            if (!rdr) return "";
            const dec = new TextDecoder();
            let text = "";
            const deadline = Date.now() + durationMs;
            while (Date.now() < deadline) {
              const step = await Promise.race([
                rdr.read(),
                new Promise<{ done: true; value: undefined }>((res) =>
                  setTimeout(() => res({ done: true, value: undefined }), 80),
                ),
              ]);
              if (step.value) text += dec.decode(step.value, { stream: true });
              if (step.done && Date.now() >= deadline) break;
            }
            return text;
          };

          const ownerIngestResp = await fetch(`${srv.url}/api/ingest`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              scope: "research/global",
              opId: "op-sse-owner-secret-job",
              modality: "agent_note",
              title: "Owner Private Job",
              text: "Owner ingest event content.",
              whySaved: "Verify live SSE isolates owner job_upsert from agent subscribers",
            }),
          });
          expect(ownerIngestResp.status).toBe(201);
          const ownerIngestBody = (await ownerIngestResp.json()) as { job: { taskId: string } };

          const agentIngestResp = await fetch(`${srv.url}/api/ingest`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${agentToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              scope: "research/global",
              opId: "op-sse-agent-own-job",
              modality: "agent_note",
              title: "Agent Own Job",
              text: "Agent ingest event content.",
              whySaved: "Verify agent still receives its own SSE job_upsert events",
            }),
          });
          expect(agentIngestResp.status).toBe(201);
          const agentIngestBody = (await agentIngestResp.json()) as { job: { taskId: string } };

          // A change with no scope of its own is announced to the owner alone.
          const unscoped = await fetch(`${srv.url}/api/purge/resume`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          });
          expect(unscoped.status).toBe(200);

          const [agentSseData, ownerSseData, signalData, agentSignalData] = await Promise.all([
            readStreamFor(agentSse, 300),
            readStreamFor(ownerSse, 300),
            readStreamFor(signals, 300),
            readStreamFor(agentSignals, 300),
          ]);
          agentSseAc.abort();
          ownerSseAc.abort();

          expect(ownerSseData).toContain(ownerIngestBody.job.taskId);
          expect(agentSseData).not.toContain(ownerIngestBody.job.taskId);
          expect(agentSseData).toContain(agentIngestBody.job.taskId);
          expect(signalData).toMatch(/^id: \w+\.\d+\nevent: snapshot\ndata: null\n\n/);
          expect(signalData).toContain("event: upsert\ndata: null\n\n");
          const eventsIn = (text: string) => text.match(/^event:/gm)?.length ?? 0;
          expect(eventsIn(signalData)).toBe(eventsIn(ownerSseData) + 1);

          // Neither the count, the numbers nor a snapshot tells an agent that others were active.
          const agentEvents = eventsIn(agentSseData);
          expect(eventsIn(agentSignalData)).toBe(agentEvents);
          for (const stream of [agentSseData, agentSignalData])
            expect(
              Array.from(stream.matchAll(/^id: \w+\.(\d+)$/gm), ([, id]) => Number(id)),
            ).toEqual(Array.from({ length: agentEvents }, (_, index) => index + 1));
          const numberFor = async (bearer: string) =>
            (
              await fetch(`${srv.url}/api/inbox`, {
                headers: { Authorization: `Bearer ${bearer}` },
              })
            ).headers.get("x-event-seq");
          expect(await numberFor(token)).toMatch(/^\w+\.\d+$/);
          expect(await numberFor(agentToken)).toBeNull();
          expect(signalData.length).toBeLessThan(ownerSseData.length / 2);

          // 11. SEC-18: Owner security audit trail records denied/launch/policy events without leaking tokens
          const polUpdate = await fetch(`${srv.url}/api/policies/research%2Fglobal`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ cleanRoomMode: "strict_mit" }),
          });
          expect(polUpdate.status).toBe(200);

          const resumeDeny = await fetch(`${srv.url}/api/purge/resume`, {
            method: "POST",
            headers: { Authorization: `Bearer ${agentToken}` },
          });
          expect(resumeDeny.status).toBe(403);
          const resumeOwner = await fetch(`${srv.url}/api/purge/resume`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          });
          expect(resumeOwner.status).toBe(200);

          const ownerAuditResp = await fetch(`${srv.url}/api/audit`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          expect(ownerAuditResp.status).toBe(200);
          const ownerAuditJson = (await ownerAuditResp.json()) as {
            securityEvents: { eventType: string; detail: string | null }[];
          };
          const eventTypes = new Set(ownerAuditJson.securityEvents.map((e) => e.eventType));
          expect(eventTypes.has("host_origin_denied")).toBe(true);
          expect(eventTypes.has("auth_denied")).toBe(true);
          expect(eventTypes.has("launch_code_issued")).toBe(true);
          expect(eventTypes.has("launch_code_redeemed")).toBe(true);
          expect(eventTypes.has("launch_code_denied")).toBe(true);
          expect(eventTypes.has("policy_updated")).toBe(true);
          const serializedSec = JSON.stringify(ownerAuditJson.securityEvents);
          expect(serializedSec).not.toContain(token);
          expect(serializedSec).not.toContain(launchCode);
          expect(serializedSec).not.toContain("wrong_token_value");

          const agentAuditResp = await fetch(`${srv.url}/api/audit`, {
            headers: { Authorization: `Bearer ${agentToken}` },
          });
          expect(agentAuditResp.status).toBe(200);
          const agentAuditJson = (await agentAuditResp.json()) as { securityEvents: unknown[] };
          expect(agentAuditJson.securityEvents).toEqual([]);
        } finally {
          await srv.close();
        }

        // 12. SEC-12 / SEC-21: Runtime bearer rotation invalidates prior tokens and logs auth_denied
        const rotatedOwnerToken = generateCsprngToken();
        const rotatedStore = new TokenPolicyStore();
        rotatedStore.register(rotatedOwnerToken, owner);
        const srvRotated = await startStudioHttpServer({
          hub,
          tokenStore: rotatedStore,
          host: "127.0.0.1",
          port: 0,
        });
        try {
          const staleResp = await fetch(`${srvRotated.url}/api/me`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          expect(staleResp.status).toBe(401);
          const freshResp = await fetch(`${srvRotated.url}/api/me`, {
            headers: { Authorization: `Bearer ${rotatedOwnerToken}` },
          });
          expect(freshResp.status).toBe(200);

          // 13. R-01 / SEC-18: Rapid unauthenticated 401 floods are rate-bounded and cannot crowd out owner events
          for (let i = 0; i < 30; i++) {
            const r = await fetch(`${srvRotated.url}/api/me`, {
              headers: { Authorization: `Bearer wrong_flood_${i}` },
            });
            expect(r.status).toBe(401);
          }
          const persistedDenials = (
            studioDb.db
              .prepare(
                "SELECT count(*) AS cnt FROM security_audit_event WHERE event_type = 'auth_denied'",
              )
              .get() as { cnt: number }
          ).cnt;
          expect(persistedDenials).toBeLessThanOrEqual(11);
          const postFloodAudit = await fetch(`${srvRotated.url}/api/audit`, {
            headers: { Authorization: `Bearer ${rotatedOwnerToken}` },
          });
          const postFloodJson = (await postFloodAudit.json()) as {
            securityEvents: { eventType: string }[];
          };
          expect(postFloodJson.securityEvents.some((e) => e.eventType === "policy_updated")).toBe(
            true,
          );
        } finally {
          await srvRotated.close();
        }
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
