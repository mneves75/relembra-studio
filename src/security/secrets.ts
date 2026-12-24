import { redactUrlsInText } from "./canonicalize.js";

const SECRET_RULES: readonly { readonly kind: string; readonly pattern: RegExp }[] = [
  {
    kind: "private_key",
    // One without an end matches all that follows, with an empty group, and stays as it is. So the
    // end is looked for only once, also in a text that begins thousands.
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|($))/g,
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

/** Starts what stands in for a secret, so stored text shows whether its source held one. */
export const REDACTED = "[REDACTED:";

export function sanitizeDiagnosticMessage(raw: string, maxLen = 400): string {
  return scanAndRedactSecrets(redactUrlsInText(raw)).redactedText.slice(0, maxLen);
}

export function scanAndRedactSecrets(text: string): {
  readonly redactedText: string;
  readonly findingsCount: number;
} {
  let redactedText = text;
  let findingsCount = 0;
  for (const { kind, pattern } of SECRET_RULES) {
    redactedText = redactedText.replace(pattern, (match: string, endless: unknown) => {
      if (endless === "") return match;
      findingsCount += 1;
      return `${REDACTED}${kind}]`;
    });
  }
  return { redactedText, findingsCount };
}

/**
 * Cleans the passages of a text whose secrets were removed. A cut through a secret hides it from
 * the scan, so whatever a passage shows that the text does not is part of one.
 */
export function passageCleaner(cleanText: string): (passage: string) => string {
  const known = new Set(cleanText.split("\n"));
  return (passage) => {
    const lines = passage.split("\n");
    const clean = lines.map((line) =>
      known.has(line) || cleanText.includes(line) ? line : `${REDACTED}secret]`,
    );
    return clean.filter((line, at) => line === lines[at] || line !== clean[at - 1]).join("\n");
  };
}
