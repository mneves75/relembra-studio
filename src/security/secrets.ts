import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { redactUrlsInText } from "./canonicalize.js";

const execFileAsync = promisify(execFile);

export interface SecretScanResult {
  readonly clean: boolean;
  readonly findingsCount: number;
  readonly kinds: readonly string[];
  readonly redactedText: string;
}

const SECRET_RULES: readonly { readonly kind: string; readonly pattern: RegExp }[] = [
  {
    kind: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    kind: "github_token",
    pattern:
      /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})(?![A-Za-z0-9_])/g,
  },
  {
    kind: "gitlab_token",
    pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "openai_or_anthropic_key",
    pattern:
      /(?<![A-Za-z0-9])sk-(?:ant-[A-Za-z0-9_-]{16,}|proj-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{24,})(?![A-Za-z0-9_-])/g,
  },
  {
    kind: "aws_access_key",
    pattern: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/g,
  },
  {
    kind: "slack_token",
    pattern: /(?<![A-Za-z0-9])xox[bpars]-[0-9A-Za-z-]{12,}(?![A-Za-z0-9-])/g,
  },
  {
    kind: "stripe_live_key",
    pattern: /(?<![A-Za-z0-9])[rs]k_live_[0-9A-Za-z]{20,}(?![A-Za-z0-9])/g,
  },
  {
    kind: "bearer_assignment",
    pattern:
      /\b(?:authorization\s*[:=]\s*bearer\s+|api_key\s*[:=]\s*|secret\s*[:=]\s*)[A-Za-z0-9._~+/=-]{20,}/gi,
  },
  {
    kind: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  },
];

export function sanitizeDiagnosticMessage(raw: string, maxLen = 400): string {
  return scanAndRedactSecrets(redactUrlsInText(raw)).redactedText.slice(0, maxLen);
}

export function scanAndRedactSecrets(text: string): SecretScanResult {
  let redacted = text;
  const kinds: string[] = [];
  let findingsCount = 0;

  for (const rule of SECRET_RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let ruleHits = 0;
    redacted = redacted.replace(regex, () => {
      ruleHits += 1;
      findingsCount += 1;
      return `[REDACTED:${rule.kind}]`;
    });
    if (ruleHits > 0) kinds.push(rule.kind);
  }

  return {
    clean: findingsCount === 0,
    findingsCount,
    kinds,
    redactedText: redacted,
  };
}

export async function runGitleaksDirScan(targetDir: string): Promise<{
  readonly available: boolean;
  readonly clean: boolean;
  readonly findingsCount: number;
}> {
  try {
    await execFileAsync("gitleaks", ["dir", "--no-banner", "--redact", targetDir], {
      timeout: 30_000,
    });
    return { available: true, clean: true, findingsCount: 0 };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT") {
      return { available: false, clean: true, findingsCount: 0 };
    }
    const status = (err as { code?: number }).code;
    if (status === 1) {
      return { available: true, clean: false, findingsCount: 1 };
    }
    return { available: false, clean: false, findingsCount: 1 };
  }
}
