import { canonicalizeRef } from "../security/canonicalize.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import { sha256Hex } from "../text.js";
import type { Artifact } from "../types.js";
import { readRemoteHead } from "./github.js";
import { pdfDownloadUrl } from "./pdf.js";
import type { ConnectorRuntimeOptions } from "./types.js";
import { extractWebArticle, fetchPage } from "./web.js";

interface Finding {
  readonly status: "fresh" | "stale" | "unreachable";
  readonly newCommitSha?: string | undefined;
}

const compare = (isSame: boolean): Finding["status"] => (isSame ? "fresh" : "stale");

/** The words of a page without the spaces and marks that lay them out. */
const wordsOf = (markdown: string) => markdown.replace(/[\s|>#-]+/g, "");

/** Reads a source again and compares what a reader of the library would notice. */
async function compareWithSource(
  { artifact, text }: { readonly artifact: Artifact; readonly text: string },
  url: string,
  runtime: ConnectorRuntimeOptions,
): Promise<Finding> {
  if (artifact.modality === "github_repo") {
    const newCommitSha = await readRemoteHead(url, runtime);
    if (newCommitSha === null) return { status: "unreachable" };
    return { status: compare(newCommitSha === artifact.repoCommitSha), newCommitSha };
  }

  if (artifact.modality === "web_article" || artifact.modality === "link") {
    const page = await extractWebArticle({
      rawUrl: url,
      titleOverride: artifact.title,
      ifNoneMatch: artifact.httpEtag ?? undefined,
      ifModifiedSince: artifact.httpLastModified ?? undefined,
      runtime,
    });
    if (page.kind === "not_modified") return { status: "fresh" };
    if (page.kind !== "ok") return { status: "unreachable" };
    // The saved text has its secrets removed, so remove them here before comparing.
    const now = scanAndRedactSecrets(page.data.items[0].text).redactedText;
    return { status: compare(wordsOf(now) === wordsOf(text)) };
  }

  // A video is saved as its transcript, and a PDF may be: then only "is it still there" is known.
  const isPdf = artifact.modality === "pdf_paper";
  const page = await fetchPage(isPdf ? pdfDownloadUrl(canonicalizeRef(url)) : url, runtime);
  if (page.status >= 400) return { status: "unreachable" };
  const { fileSha256 } = artifact;
  return { status: compare(fileSha256 === null || sha256Hex(page.body) === fileSha256) };
}

/** An address that fails says nothing about the content, so it is never "changed". */
export const lookAgain = (
  ...source: Parameters<typeof compareWithSource>
): Promise<Finding> => compareWithSource(...source).catch(() => ({ status: "unreachable" }));
