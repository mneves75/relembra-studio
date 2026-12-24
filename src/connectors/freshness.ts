import { ScopeDeniedError } from "relembra";
import { sha256Hex } from "../db/chunker.js";
import type { StudioHub } from "../db/hub.js";
import { canonicalizeRef } from "../security/canonicalize.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import type { Artifact, StudioPrincipal } from "../types.js";
import { readRemoteHead } from "./github.js";
import { pdfDownloadUrl } from "./pdf.js";
import type { ConnectorRuntimeOptions } from "./types.js";
import { extractWebArticle, fetchPage } from "./web.js";

type Finding = {
  readonly status: "fresh" | "stale" | "unreachable";
  readonly httpStatus?: number | undefined;
  readonly newCommitSha?: string | undefined;
};

const compare = (same: boolean): Finding["status"] => (same ? "fresh" : "stale");

/** Reads the source again and compares what a reader of the library would notice. */
async function lookAgain(
  hub: StudioHub,
  artifact: Artifact,
  url: string,
  runtime: ConnectorRuntimeOptions | undefined,
): Promise<Finding> {
  if (artifact.modality === "github_repo") {
    const newCommitSha = await readRemoteHead(url, runtime);
    if (newCommitSha === null) return { status: "unreachable" };
    return { status: compare(newCommitSha === artifact.repoCommitSha), newCommitSha };
  }

  if (artifact.modality === "web_article" || artifact.modality === "link") {
    const page = await extractWebArticle({
      rawUrl: url,
      ifNoneMatch: artifact.httpEtag ?? undefined,
      ifModifiedSince: artifact.httpLastModified ?? undefined,
      runtime,
    });
    if (page.kind === "not_modified") return { status: "fresh" };
    if (page.kind !== "ok") return { status: "unreachable" };
    const saved = hub.db
      .prepare("SELECT text_hash FROM item WHERE id = ?")
      .get(artifact.currentItemId) as { text_hash: string } | undefined;
    // The saved text has its secrets removed, so remove them here before comparing.
    const text = scanAndRedactSecrets(page.data.items[0]?.text ?? "").redactedText;
    return {
      status: compare(sha256Hex(text) === saved?.text_hash),
      httpStatus: page.data.httpStatus ?? undefined,
    };
  }

  // A video is saved as its transcript, and a PDF may be: then only "is it still there" is known.
  const isPdf = artifact.modality === "pdf_paper";
  const address = (isPdf && pdfDownloadUrl(canonicalizeRef(url))) || url;
  const page = await fetchPage(address, runtime);
  if (page.status >= 400) return { status: "unreachable", httpStatus: page.status };
  const comparable = isPdf && artifact.snapshotFormat === "pdf";
  return {
    status: compare(!comparable || sha256Hex(page.body) === artifact.snapshotSha256),
    httpStatus: page.status,
  };
}

export async function checkArtifactFreshness(
  hub: StudioHub,
  principal: StudioPrincipal,
  artifactId: string,
  runtime?: ConnectorRuntimeOptions | undefined,
): Promise<{
  readonly artifactId: string;
  readonly freshnessStatus: string;
  readonly changed: boolean;
  readonly newCommitSha?: string | undefined;
}> {
  const { artifact } = hub.zoomArtifactOrSpan(principal, { artifactId });
  if (!principal.writable.includes(artifact.scope)) throw new ScopeDeniedError("write");
  const { canonicalUrl } = artifact;
  if (canonicalUrl === null) {
    return { artifactId, freshnessStatus: artifact.freshnessStatus, changed: false };
  }
  if (!hub.getScopePolicy(principal, artifact.scope).allowExternalFetch) {
    throw new Error(`external refresh is disabled for scope "${artifact.scope}"`);
  }
  // An address that fails says nothing about the content, so it is never "changed".
  const found = await lookAgain(hub, artifact, canonicalUrl, runtime).catch(
    (): Finding => ({ status: "unreachable" }),
  );
  hub.db
    .prepare(
      "UPDATE artifact SET last_checked_at = ?, freshness_status = ?, http_status = COALESCE(?, http_status) WHERE id = ?",
    )
    .run(Date.now(), found.status, found.httpStatus ?? null, artifact.id);
  return {
    artifactId: artifact.id,
    freshnessStatus: found.status,
    changed: found.status === "stale",
    ...(found.newCommitSha ? { newCommitSha: found.newCommitSha } : {}),
  };
}
