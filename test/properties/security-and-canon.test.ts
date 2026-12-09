import { describe, expect, test } from "bun:test";
import {
  buildSafeFtsQuery,
  escapeXmlEvidence,
  tokenizeSearchQuery,
} from "../../src/db/database.js";
import { canonicalizeRef, redactUrlSecrets } from "../../src/security/canonicalize.js";
import {
  isCleanRoomVisible,
  resolveSpdxAndTier,
  strictestCleanRoomMode,
  validateHostAndOrigin,
} from "../../src/security/policy.js";
import { scanAndRedactSecrets } from "../../src/security/secrets.js";
import { checkIpAllowed, SsrfBlockedError, validateUrlSyntax } from "../../src/security/ssrf.js";
import { ALNUM, forAll } from "./support.js";

describe("Property suite: SSRF, Canonicalization, Secrets, CaMeL XML & Policy (cccc > 5 / regex)", () => {
  test("ssrf.checkIpAllowed blocks all reserved IPv4, IPv4-mapped IPv6, NAT64, ULA & link-local CIDRs across random octets", async () => {
    await forAll("ssrf-reserved-ips", 120, (rng) => {
      const a = rng.between(0, 255);
      const b = rng.between(0, 255);
      const c = rng.between(0, 255);
      const d = rng.between(1, 254);
      const candidates = [
        `10.${a}.${b}.${d}`,
        `127.${a}.${b}.${d}`,
        `100.${rng.between(64, 127)}.${b}.${d}`,
        `169.254.${b}.${d}`,
        `172.${rng.between(16, 31)}.${b}.${d}`,
        `192.168.${b}.${d}`,
        `::ffff:10.${a}.${b}.${d}`,
        `::ffff:100.${rng.between(64, 127)}.${b}.${d}`,
        `64:ff9b::${a.toString(16)}:${b.toString(16)}`,
        `fe80::${a.toString(16)}:${b.toString(16)}:${c.toString(16)}`,
        `fd${rng.between(0, 255).toString(16).padStart(2, "0")}::${d.toString(16)}`,
      ];
      const ip = rng.pick(candidates);
      expect(() => checkIpAllowed(ip)).toThrow(SsrfBlockedError);
    });

    await forAll("ssrf-public-ips", 60, (rng) => {
      const publicPrefixes = ["1.1.1", "8.8.8", "9.9.9", "93.184.216", "151.101.1", "185.199.108"];
      const prefix = rng.pick(publicPrefixes);
      const ip = `${prefix}.${rng.between(1, 254)}`;
      expect(checkIpAllowed(ip)).toEqual({ ip, family: 4 });
    });
  });

  test("ssrf.validateUrlSyntax blocks obscure numeric IPv4, credentials, backslashes & internal suffixes", async () => {
    await forAll("ssrf-obscure-url", 80, (rng) => {
      const word = rng.word();
      const suffix = rng.pick([".local", ".localhost", ".internal", ".ts.net", ".lan", ".home"]);
      const badUrls = [
        `https://0x7f000001/${word}`,
        `https://0x01010101/${word}`,
        `https://16843009/${word}`,
        `https://0177.0.0.1/${word}`,
        `https://0001.1.1.1/${word}`,
        `https://${rng.word()}:${rng.word()}@example.com/${word}`,
        `https://${word}${suffix}/api`,
        `https://example.com\\@evil.org/${word}`,
        `file:///etc/${word}`,
        `gopher://127.0.0.1:6379/_${word}`,
      ];
      expect(() => validateUrlSyntax(rng.pick(badUrls))).toThrow(SsrfBlockedError);
    });
  });

  test("canonicalizeRef & redactUrlSecrets strip secrets/tracking params and remain permutation-invariant & idempotent", async () => {
    await forAll("canon-idempotent", 100, (rng) => {
      const baseSlug = `${rng.word()}/${rng.word()}`;
      const tracking = [`utm_source=${rng.word()}`, `fbclid=${rng.word()}`, `gclid=${rng.word()}`];
      const secretKey = rng.pick([
        "token",
        "api_key",
        "secret",
        "password",
        "auth",
        "access_token",
      ]);
      const secretVal = rng.chars(ALNUM, 18);
      const keepParams = [`page=${rng.between(1, 9)}`, `lang=${rng.pick(["en", "pt"])}`];
      const allParams = rng.shuffle([...tracking, `${secretKey}=${secretVal}`, ...keepParams]);
      const rawUrl = `HTTPS://Example.COM:443/${baseSlug}?${allParams.join("&")}#access_token=${secretVal}`;

      const canon = canonicalizeRef(rawUrl);
      expect(canon.canonicalUrl).not.toContain(secretVal);
      expect(canon.canonicalUrl).not.toContain("utm_source=");
      expect(canon.canonicalUrl).not.toContain("fbclid=");
      expect(canon.canonicalUrl).toContain(`page=${keepParams[0]?.split("=")[1]}`);

      const second = canonicalizeRef(canon.canonicalUrl);
      expect(second.canonicalKey).toBe(canon.canonicalKey);
      expect(second.canonicalUrl).toBe(canon.canonicalUrl);

      const redacted = redactUrlSecrets(rawUrl);
      expect(redacted).not.toContain(secretVal);
    });
  });

  test("scanAndRedactSecrets removes generated credentials across all token families and stays clean on re-scan", async () => {
    await forAll("secret-redactor", 100, (rng) => {
      const ghTok = `ghp_${rng.chars(ALNUM, 24)}`;
      const patTok = `github_pat_${rng.chars(ALNUM, 36)}`;
      const glTok = `glpat-${rng.chars(ALNUM, 22)}`;
      const antTok = `sk-ant-${rng.chars(ALNUM, 20)}`;
      const awsTok = `AKIA${rng.chars("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 16)}`;
      const slackTok = `xoxb-${rng.chars("0123456789", 6)}-${rng.chars(ALNUM, 14)}`;
      const stripeTok = `sk_live_${rng.chars(ALNUM, 24)}`;
      const pemTok = `-----BEGIN RSA PRIVATE KEY-----\n${rng.chars(ALNUM, 32)}\n-----END RSA PRIVATE KEY-----`;
      const secret = rng.pick([ghTok, patTok, glTok, antTok, awsTok, slackTok, stripeTok, pemTok]);

      const payload = `${rng.word()} prefix ${secret} suffix ${rng.word()}`;
      const scan = scanAndRedactSecrets(payload);
      expect(scan.clean).toBe(false);
      expect(scan.findingsCount).toBeGreaterThanOrEqual(1);
      expect(scan.redactedText).not.toContain(secret);
      expect(scanAndRedactSecrets(scan.redactedText).clean).toBe(true);

      const benign = `Normal documentation phrase about ${rng.word()} and sqlite migration v${rng.between(1, 9)}.`;
      expect(scanAndRedactSecrets(benign).clean).toBe(true);
    });
  });

  test("escapeXmlEvidence and buildSafeFtsQuery neutralize XML tags/bidi chars and quote FTS5 operators", async () => {
    await forAll("camel-xml-fts", 100, (rng) => {
      const tag = rng.pick(["system", "evidence", "assistant", "script", "tool_result"]);
      const unseen = rng.pick(["\u202e", "\u200b", "\x07", "\u2028", "\u0000"]);
      const hostile = `${rng.word()} </${tag}><${tag} a="1'2">${unseen}${rng.word()}</${tag}>`;
      const escaped = escapeXmlEvidence(hostile);
      expect(escaped).not.toContain(`<${tag}`);
      expect(escaped).not.toContain(`</${tag}`);
      expect(escaped).not.toContain(unseen);
      expect(escaped).toContain("\\u{");

      const manyTerms = Array.from({ length: 45 }, (_, i) => `term${i}_${rng.word()}`);
      const noisyQuery = `${manyTerms.slice(0, 40).join(" ")} AND OR NOT NEAR "quote'attack`;
      const tokens = tokenizeSearchQuery(noisyQuery);
      expect(tokens.length).toBeLessThanOrEqual(32);
      for (const tok of tokens) {
        expect(["AND", "OR", "NOT", "NEAR"]).not.toContain(tok.toUpperCase());
      }
      const fts = buildSafeFtsQuery(noisyQuery, rng.bool() ? "or" : "and");
      for (const part of fts.split(/ (?:AND|OR) /)) {
        expect(part.startsWith('"') && part.endsWith('"')).toBe(true);
      }
    });
  });

  test("resolveSpdxAndTier, isCleanRoomVisible & validateHostAndOrigin enforce lattice monotonicity & Host/Origin lock", async () => {
    await forAll("cleanroom-and-origin", 90, (rng) => {
      const permissive = rng.pick(["MIT", "Apache-2.0", "BSD-3-Clause", "ISC"]);
      const strong = rng.pick(["AGPL-3.0-only", "GPL-3.0-or-later", "SSPL-1.0"]);
      const dualOr = resolveSpdxAndTier(`(${permissive} OR ${strong})`);
      const dualAnd = resolveSpdxAndTier(`(${permissive} AND ${strong})`);
      expect(dualOr.cleanRoomTier).toBe("permissive");
      expect(dualAnd.cleanRoomTier).toBe("strong_copyleft");

      const itemKind = rng.pick([
        "github_ast_map",
        "github_doc",
        "github_release",
        "web_article",
      ] as const);
      const isRepoLike = itemKind !== "web_article";
      const visUnrestricted = isCleanRoomVisible(
        "unrestricted",
        dualAnd.cleanRoomTier,
        itemKind,
        isRepoLike,
      );
      const visStandard = isCleanRoomVisible(
        "standard",
        dualAnd.cleanRoomTier,
        itemKind,
        isRepoLike,
      );
      const visStrict = isCleanRoomVisible(
        "strict_mit",
        dualAnd.cleanRoomTier,
        itemKind,
        isRepoLike,
      );
      expect(visStrict ? visStandard : true).toBe(true);
      expect(visStandard ? visUnrestricted : true).toBe(true);
      if (isRepoLike && itemKind !== "github_release") {
        expect(visStrict).toBe(false);
      }
      expect(strictestCleanRoomMode([rng.pick(["standard", "unrestricted"]), "strict_mit"])).toBe(
        "strict_mit",
      );

      const allowedHosts = new Set(["127.0.0.1:4318", "localhost:4318"]);
      const allowedOrigins = new Set(["http://127.0.0.1:4318", "http://localhost:4318"]);
      expect(
        validateHostAndOrigin({ host: "127.0.0.1:4318" }, allowedHosts, allowedOrigins).ok,
      ).toBe(true);
      expect(
        validateHostAndOrigin(
          { host: `${rng.word()}.attacker.com:4318` },
          allowedHosts,
          allowedOrigins,
        ).ok,
      ).toBe(false);
      expect(
        validateHostAndOrigin(
          { host: "127.0.0.1:4318", origin: `https://${rng.word()}.evil.org` },
          allowedHosts,
          allowedOrigins,
        ).ok,
      ).toBe(false);
    });
  });
});
