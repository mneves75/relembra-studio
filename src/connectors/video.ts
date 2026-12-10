import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  chunkVideoKeyframes,
  chunkVideoTranscript,
  formatMmSs,
  sha256Hex,
  type VideoCueInput,
} from "../db/chunker.js";
import type { SubItemInput } from "../db/hub.js";
import { canonicalizeRef, redactUrlForError } from "../security/canonicalize.js";
import { buildMinimalSubprocessEnv } from "../security/policy.js";
import { resolveAndPin, startSsrfPinningProxy } from "../security/ssrf.js";
import type { CliRunner, ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

const execFileAsync = promisify(execFile);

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

const defaultCliRunner: CliRunner = async (cmd, args, options) => {
  try {
    const out = await execFileAsync(cmd, [...args], {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? VISION_OCR_TIMEOUT_MS,
      maxBuffer: 24 * 1024 * 1024,
      env: buildMinimalSubprocessEnv(options?.env),
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
};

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

export function parseWebVtt(vttText: string): VideoCueInput[] {
  const lines = vttText.replace(/\r\n?/g, "\n").split("\n");
  const cues: VideoCueInput[] = [];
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
          .replace(/<\/?[a-zA-Z][^>]*>/g, "")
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

export function buildFfmpegKeyframeArgs(videoPath: string, outPattern: string): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    videoPath,
    "-vf",
    "select='gt(scene,0.28)',showinfo",
    "-fps_mode",
    "vfr",
    outPattern,
  ];
}

export async function extractVideoArtifact(input: {
  readonly rawUrl?: string | undefined;
  readonly localVttPath?: string | undefined;
  readonly titleOverride?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  if (input.runtime?.videoFixture) {
    const fx = input.runtime.videoFixture;
    const canon = input.rawUrl ? canonicalizeRef(input.rawUrl) : null;
    const canonicalKey =
      fx.canonicalKey ?? canon?.canonicalKey ?? `video:${sha256Hex(fx.title).slice(0, 16)}`;
    const cues = fx.vttText ? parseWebVtt(fx.vttText) : [];
    const transcriptSpans = chunkVideoTranscript({ title: fx.title, cues });
    const items: SubItemInput[] = [];

    if (transcriptSpans.length > 0) {
      items.push({
        itemKind: "video_transcript",
        text: transcriptSpans.map((s) => `[${s.sectionPath ?? ""}] ${s.text}`).join("\n"),
        contextHeader: fx.title,
        spans: transcriptSpans,
        parserVersion: fx.extractorUsed ?? "yt_dlp",
      });
    }

    if (fx.keyframes && fx.keyframes.length > 0) {
      const kfAttachments = fx.keyframes.map((kf) => {
        const bytes = kf.imageBytes ?? Buffer.from(`KEYFRAME_${kf.slideIndex}_${kf.timestampMs}`);
        const attId = `att_kf_${kf.slideIndex}_${sha256Hex(bytes).slice(0, 8)}`;
        return {
          kf,
          attId,
          attachment: {
            id: attId,
            sha256: sha256Hex(bytes),
            mime: kf.mime ?? "image/png",
            bytes: bytes.length,
            filename: `slide-${kf.slideIndex}.png`,
            kind: "image" as const,
            textExtracted: kf.ocrText,
            extractor: "macos_vision",
            rawData: bytes,
          },
        };
      });

      const kfSpans = chunkVideoKeyframes({
        title: fx.title,
        keyframes: kfAttachments.map((x) => ({
          slideIndex: x.kf.slideIndex,
          timestampMs: x.kf.timestampMs,
          ocrText: x.kf.ocrText,
          attachmentId: x.attId,
        })),
      });

      items.push({
        itemKind: "video_keyframe",
        text: kfSpans.map((s) => `[${s.sectionPath ?? ""}] ${s.text}`).join("\n"),
        contextHeader: `${fx.title} (Keyframes)`,
        spans: kfSpans,
        attachments: kfAttachments.map((x) => x.attachment),
        parserVersion: "macos_vision",
      });
    }

    if (items.length === 0) {
      throw new Error("video fixture produced no transcript cues or keyframes");
    }

    return {
      kind: "ok",
      extractorUsed: fx.extractorUsed ?? "yt_dlp",
      ssrfPolicyOk: true,
      data: {
        modality: "video",
        canonicalKey,
        canonicalUrl: canon?.canonicalUrl ?? null,
        title: input.titleOverride ?? fx.title,
        ...(fx.authorOrChannel ? { authorOrChannel: fx.authorOrChannel } : {}),
        ...(fx.durationMs !== undefined ? { durationMs: fx.durationMs } : {}),
        snapshotContent: Buffer.from(fx.vttText ?? items[0]?.text ?? "", "utf8"),
        snapshotFormat: "markdown",
        items,
        metadata: { cuesCount: cues.length, keyframesCount: fx.keyframes?.length ?? 0 },
      },
    };
  }

  if (input.localVttPath) {
    const vttText = readFileSync(input.localVttPath, "utf8");
    const cues = parseWebVtt(vttText);
    const title = input.titleOverride ?? input.localVttPath.split("/").pop() ?? "Video Transcript";
    const spans = chunkVideoTranscript({ title, cues });
    if (spans.length === 0) throw new Error("local VTT yielded zero cues");
    const canon = input.rawUrl ? canonicalizeRef(input.rawUrl) : null;
    const canonicalKey = canon?.canonicalKey ?? `video:vtt:${sha256Hex(vttText).slice(0, 20)}`;
    const lastCue = cues[cues.length - 1];
    return {
      kind: "ok",
      extractorUsed: "yt_dlp",
      ssrfPolicyOk: true,
      data: {
        modality: "video",
        canonicalKey,
        canonicalUrl: canon?.canonicalUrl ?? null,
        title,
        ...(lastCue ? { durationMs: lastCue.endMs } : {}),
        snapshotContent: Buffer.from(vttText, "utf8"),
        snapshotFormat: "markdown",
        items: [
          {
            itemKind: "video_transcript",
            text: spans.map((s) => `[${s.sectionPath ?? ""}] ${s.text}`).join("\n"),
            contextHeader: title,
            spans,
            parserVersion: "yt_dlp",
          },
        ],
      },
    };
  }

  if (!input.rawUrl) {
    throw new Error("video connector requires rawUrl, localVttPath, or runtime.videoFixture");
  }

  const canon = canonicalizeRef(input.rawUrl);
  const targetUrl = canon.canonicalUrl ?? input.rawUrl;
  if (targetUrl.startsWith("-")) {
    throw new Error("invalid video URL starting with '-'");
  }
  const parsedUrl = new URL(targetUrl);
  const hostname = parsedUrl.hostname.toLowerCase();
  if (
    !ALLOWED_VIDEO_HOSTS.has(hostname) &&
    !(input.runtime?.allowLoopbackForTests && (hostname === "127.0.0.1" || hostname === "::1"))
  ) {
    throw new Error(`video connector only allows verified video hosts (got ${hostname})`);
  }

  await resolveAndPin(targetUrl, {
    allowLoopbackForTests: input.runtime?.allowLoopbackForTests,
    allowedPorts: input.runtime?.allowedPortsForTests,
  });

  const workDir = mkdtempSync(join(tmpdir(), "rst-vid-"));
  const cli = input.runtime?.cliRunner ?? defaultCliRunner;
  const proxy = input.runtime?.cliRunner
    ? null
    : await startSsrfPinningProxy({
        allowLoopbackForTests: input.runtime?.allowLoopbackForTests,
        allowedPorts: input.runtime?.allowedPortsForTests,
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
  try {
    const outTpl = join(workDir, "video.%(ext)s");
    const dl = await cli(
      "yt-dlp",
      [
        "--no-playlist",
        "--write-subs",
        "--write-auto-subs",
        "--sub-format",
        "vtt",
        "--sub-langs",
        "pt,pt-BR,en,en-US",
        "--skip-download",
        "--js-runtimes",
        "bun",
        ...(proxy ? ["--proxy", proxy.url] : []),
        "-o",
        outTpl,
        "--",
        targetUrl,
      ],
      { cwd: workDir, timeoutMs: VISION_OCR_TIMEOUT_MS, env: proxyEnv },
    );

    const files = readdirSync(workDir);
    const vttFile = files.find((f) => f.endsWith(".vtt"));
    let cues: VideoCueInput[] = [];
    let extractorUsed = "yt_dlp";

    if (vttFile) {
      cues = parseWebVtt(readFileSync(join(workDir, vttFile), "utf8"));
    } else {
      // Fallback: download low-bitrate audio + run mlx_whisper large-v3-turbo locally
      const audioRes = await cli(
        "yt-dlp",
        [
          "--no-playlist",
          "-x",
          "--audio-format",
          "wav",
          "--js-runtimes",
          "bun",
          ...(proxy ? ["--proxy", proxy.url] : []),
          "-o",
          join(workDir, "audio.%(ext)s"),
          "--",
          targetUrl,
        ],
        { cwd: workDir, timeoutMs: VISION_OCR_TIMEOUT_MS, env: proxyEnv },
      );
      if (audioRes.code !== 0) {
        throw new Error(`yt-dlp failed (${dl.stderr || audioRes.stderr})`);
      }
      const wavFile = readdirSync(workDir).find((f) => f.endsWith(".wav"));
      if (!wavFile) {
        throw new Error("yt-dlp produced neither VTT captions nor audio track");
      }
      const asrRes = await cli(
        "mlx_whisper",
        [
          join(workDir, wavFile),
          "--model",
          "mlx-community/whisper-large-v3-turbo",
          "--output-format",
          "vtt",
          "--output-dir",
          workDir,
        ],
        { cwd: workDir, timeoutMs: VISION_OCR_TIMEOUT_MS },
      );
      if (asrRes.code !== 0) {
        throw new Error(`mlx_whisper failed: ${asrRes.stderr}`);
      }
      const genVtt = readdirSync(workDir).find((f) => f.endsWith(".vtt"));
      if (!genVtt) throw new Error("mlx_whisper did not produce a VTT file");
      cues = parseWebVtt(readFileSync(join(workDir, genVtt), "utf8"));
      extractorUsed = "mlx_whisper";
    }

    const title = input.titleOverride ?? canon.canonicalKey;
    const spans = chunkVideoTranscript({ title, cues });
    if (spans.length === 0) {
      throw new Error(`video transcript empty for ${redactUrlForError(targetUrl)}`);
    }
    const lastCue = cues[cues.length - 1];
    return {
      kind: "ok",
      extractorUsed,
      ssrfPolicyOk: true,
      data: {
        modality: "video",
        canonicalKey: canon.canonicalKey,
        canonicalUrl: targetUrl,
        title,
        ...(lastCue ? { durationMs: lastCue.endMs } : {}),
        snapshotContent: Buffer.from(
          spans.map((s) => `${formatMmSs(s.timeStartMs ?? 0)} ${s.text}`).join("\n"),
          "utf8",
        ),
        snapshotFormat: "markdown",
        items: [
          {
            itemKind: "video_transcript",
            text: spans.map((s) => `[${s.sectionPath ?? ""}] ${s.text}`).join("\n"),
            contextHeader: title,
            spans,
            parserVersion: extractorUsed,
          },
        ],
      },
    };
  } finally {
    if (proxy) await proxy.close();
    // Always delete temporary video/audio files (clean-up guarantee)
    rmSync(workDir, { recursive: true, force: true });
  }
}
