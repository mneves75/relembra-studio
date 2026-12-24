import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { transcriptPassages, type VideoCue } from "../db/passages.js";
import { canonicalizeRef } from "../security/canonicalize.js";
import { buildMinimalSubprocessEnv } from "../security/policy.js";
import { startSsrfPinningProxy } from "../security/ssrf.js";
import { sha256Hex } from "../text.js";
import { createCliRunner } from "./subprocess.js";
import type { ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

export const VISION_OCR_TIMEOUT_MS = 120_000;
const ALLOWED_VIDEO_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "vimeo.com",
  "player.vimeo.com",
]);

const defaultCliRunner = createCliRunner({
  timeoutMs: VISION_OCR_TIMEOUT_MS,
  maxBuffer: 24 * 1024 * 1024,
  env: buildMinimalSubprocessEnv,
});

function parseVttTimestampMs(ts: string): number {
  const clean = ts.trim().replace(",", ".");
  const parts = clean.split(":");
  if (parts.length === 3) {
    const h = Number.parseFloat(parts[0] ?? "0");
    const m = Number.parseFloat(parts[1] ?? "0");
    const s = Number.parseFloat(parts[2] ?? "0");
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }
  if (parts.length === 2) {
    const m = Number.parseFloat(parts[0] ?? "0");
    const s = Number.parseFloat(parts[1] ?? "0");
    return Math.round((m * 60 + s) * 1000);
  }
  return 0;
}

export function parseWebVtt(vttText: string): VideoCue[] {
  const lines = vttText.replace(/\r\n?/g, "\n").split("\n");
  const cues: VideoCue[] = [];
  let i = 0;
  let lastText = "";

  while (i < lines.length) {
    const line = (lines[i] ?? "").trim();
    const arrowIdx = line.indexOf("-->");
    if (arrowIdx !== -1) {
      const startPart = line.slice(0, arrowIdx).trim().split(/\s+/)[0] ?? "";
      const endPart =
        line
          .slice(arrowIdx + 3)
          .trim()
          .split(/\s+/)[0] ?? "";
      const startMs = parseVttTimestampMs(startPart);
      const endMs = Math.max(startMs, parseVttTimestampMs(endPart));
      i += 1;
      const bodyLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim() !== "") {
        const cleaned = (lines[i] ?? "")
          .replace(/<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/g, "")
          .replace(/<\/?[a-zA-Z][^<>]*>/g, "")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&nbsp;/g, " ")
          .trim();
        if (cleaned !== "") bodyLines.push(cleaned);
        i += 1;
      }
      const joined = bodyLines.join(" ").replace(/\s+/g, " ").trim();
      if (joined !== "" && joined !== lastText) {
        cues.push({ startMs, endMs, text: joined });
        lastText = joined;
      }
    } else {
      i += 1;
    }
  }
  return cues;
}

/** The capture made from a WebVTT file, which is also the original worth keeping. */
function fromCaptions(
  vtt: string,
  source: {
    readonly title: string;
    readonly canonicalKey: string;
    readonly canonicalUrl: string | null;
    readonly extractorUsed: string;
  },
): ConnectorExtractResult {
  const { title, canonicalKey, canonicalUrl, extractorUsed } = source;
  const cues = parseWebVtt(vtt);
  const passages = transcriptPassages(title, cues);
  if (passages.length === 0) throw new Error("the captions of this video hold no words");
  const text = passages.map((passage) => `[${passage.sectionPath}] ${passage.text}`).join("\n");
  return {
    kind: "ok",
    extractorUsed,
    data: {
      modality: "video",
      canonicalKey,
      canonicalUrl,
      title,
      durationMs: cues.at(-1)?.endMs,
      original: {
        content: vtt,
        shows: (file) =>
          parseWebVtt(file.toString())
            .map((cue) => cue.text)
            .join("\n"),
      },
      items: [{ itemKind: "video_transcript", text, passages }],
    },
  };
}

export async function extractVideoArtifact(input: {
  readonly rawUrl?: string | undefined;
  readonly localVttPath?: string | undefined;
  readonly titleOverride?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  const canon = input.rawUrl ? canonicalizeRef(input.rawUrl) : undefined;
  if (input.localVttPath) {
    const vtt = readFileSync(input.localVttPath, "utf8");
    return fromCaptions(vtt, {
      title: input.titleOverride ?? basename(input.localVttPath),
      canonicalKey: canon?.canonicalKey ?? `video:vtt:${sha256Hex(vtt).slice(0, 20)}`,
      canonicalUrl: canon?.canonicalUrl ?? null,
      extractorUsed: "yt_dlp",
    });
  }
  if (!canon || !input.rawUrl) {
    throw new Error("video connector requires a url or a .vtt file");
  }

  const targetUrl = canon.canonicalUrl ?? input.rawUrl;
  if (targetUrl.startsWith("-")) {
    throw new Error("invalid video URL starting with '-'");
  }
  const hostname = new URL(targetUrl).hostname.toLowerCase();
  if (
    !ALLOWED_VIDEO_HOSTS.has(hostname) &&
    !(input.runtime?.allowLoopback && (hostname === "127.0.0.1" || hostname === "::1"))
  ) {
    throw new Error(`video connector only allows verified video hosts (got ${hostname})`);
  }

  const workDir = mkdtempSync(join(tmpdir(), "rst-vid-"));
  const cli = input.runtime?.cliRunner ?? defaultCliRunner;
  const proxy = input.runtime?.cliRunner
    ? null
    : await startSsrfPinningProxy({
        allowLoopback: input.runtime?.allowLoopback,
        allowedPorts: input.runtime?.allowedPorts,
      });
  const proxyEnv = proxy
    ? {
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
        ALL_PROXY: proxy.url,
        http_proxy: proxy.url,
        https_proxy: proxy.url,
        all_proxy: proxy.url,
        NO_PROXY: "",
        no_proxy: "",
      }
    : undefined;
  const ytDlp = (output: string, options: readonly string[]) =>
    cli(
      "yt-dlp",
      [
        "--no-playlist",
        ...options,
        "--js-runtimes",
        "bun",
        ...(proxy ? ["--proxy", proxy.url] : []),
        "-o",
        join(workDir, output),
        "--",
        targetUrl,
      ],
      { cwd: workDir, timeoutMs: VISION_OCR_TIMEOUT_MS, env: proxyEnv },
    );
  const findFile = (extension: string) => {
    const name = readdirSync(workDir).find((file) => file.endsWith(extension));
    return name && join(workDir, name);
  };
  const capture = (file: string, extractorUsed: string) =>
    fromCaptions(readFileSync(file, "utf8"), {
      title: input.titleOverride ?? canon.canonicalKey,
      canonicalKey: canon.canonicalKey,
      canonicalUrl: targetUrl,
      extractorUsed,
    });
  try {
    const captions = await ytDlp("video.%(ext)s", [
      "--write-subs",
      "--write-auto-subs",
      "--sub-format",
      "vtt",
      "--sub-langs",
      "pt,pt-BR,en,en-US",
      "--skip-download",
    ]);
    const downloaded = findFile(".vtt");
    if (downloaded) return capture(downloaded, "yt_dlp");

    // Without captions, the sound is downloaded and transcribed on this machine.
    const audio = await ytDlp("audio.%(ext)s", ["-x", "--audio-format", "wav"]);
    if (audio.code !== 0) throw new Error(`yt-dlp failed (${captions.stderr || audio.stderr})`);
    const sound = findFile(".wav");
    if (!sound) throw new Error("yt-dlp produced neither VTT captions nor audio track");
    const asr = await cli(
      "mlx_whisper",
      [
        sound,
        "--model",
        "mlx-community/whisper-large-v3-turbo",
        "--output-format",
        "vtt",
        "--output-dir",
        workDir,
      ],
      { cwd: workDir, timeoutMs: VISION_OCR_TIMEOUT_MS },
    );
    if (asr.code !== 0) throw new Error(`mlx_whisper failed: ${asr.stderr}`);
    const transcript = findFile(".vtt");
    if (!transcript) throw new Error("mlx_whisper did not produce a VTT file");
    return capture(transcript, "mlx_whisper");
  } finally {
    if (proxy) await proxy.close();
    // Always delete temporary video/audio files (clean-up guarantee)
    rmSync(workDir, { recursive: true, force: true });
  }
}
