import { expect, test } from "bun:test";
import { MemoryNotFoundError } from "relembra";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import { capture, openLibrary, principal, samples, withLibrary } from "./support.js";

const owner = principal("owner", ["research/global"]);

test("each launch code redirects exactly one of its competing requests", () =>
  withLibrary(async ({ hub }) => {
    const token = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(token, owner);
    const server = await startStudioHttpServer({ hub, tokenStore, port: 0 });
    try {
      const sample = samples(1120);
      const codes = Array.from({ length: 5 }, () => server.issueLaunchCode(token));
      const requests = [
        ...codes,
        ...codes,
        ...Array.from({ length: 12 }, () => codes[sample(codes.length)]),
      ];
      const results = await Promise.all(
        requests.map(async (code) => {
          const response = await fetch(`${server.url}/auth/launch?code=${code}`, {
            redirect: "manual",
          });
          await response.arrayBuffer();
          expect([302, 404]).toContain(response.status);
          return { code, status: response.status };
        }),
      );
      for (const code of codes) {
        expect(results.filter((r) => r.code === code && r.status === 302)).toHaveLength(1);
      }
    } finally {
      await server.close();
    }
  }));

test("a second connection cannot reuse a purge plan at the first committed step", () =>
  withLibrary(async ({ dir, hub }) => {
    const { id } = capture(hub, owner, "one-plan", "One source").artifact;
    const { confirmToken } = hub.planPurge(owner, id);
    await openLibrary(dir, async ({ hub: other }) => {
      const exec = hub.db.exec.bind(hub.db);
      let competitor: Promise<unknown> | undefined;
      hub.db.exec = (sql) => {
        exec(sql);
        if (sql === "COMMIT" && !competitor) {
          competitor = other.executePurge(owner, id, confirmToken).catch((error) => error);
        }
      };
      const result = await hub.executePurge(owner, id, confirmToken);
      expect(await competitor).toBeInstanceOf(MemoryNotFoundError);
      expect(hub.exportErasureTombstones(owner).map((t) => t.ledgerId)).toEqual([result.ledgerId]);
    });
  }));
