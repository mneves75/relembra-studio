import type { IngestExtractedArtifactInput } from "../db/hub.js";
import type { PinnedFetchOptions } from "../security/ssrf.js";
import type { Modality } from "../types.js";

export type ConnectorExtractedPayload = Omit<
  IngestExtractedArtifactInput,
  | "opId"
  | "scope"
  | "whySaved"
  | "rawSubmittedRef"
  | "taskContext"
  | "tags"
  | "extractorUsed"
  | "ssrfPolicyOk"
>;

export type ConnectorExtractResult =
  | {
      readonly kind: "ok";
      readonly data: ConnectorExtractedPayload;
      readonly extractorUsed: string;
      readonly ssrfPolicyOk: boolean;
    }
  | {
      readonly kind: "not_modified";
      readonly httpStatus: number;
      readonly httpEtag?: string | undefined;
      readonly httpLastModified?: string | undefined;
      readonly ssrfPolicyOk: boolean;
    }
  | {
      readonly kind: "input_required";
      readonly reason: "human_capture_required" | "text_required";
      readonly detail: string;
      readonly canonicalKey: string;
      readonly canonicalUrl?: string | undefined;
      readonly ssrfPolicyOk: boolean;
    };

export type CliExecResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type CliRunner = (
  cmd: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  },
) => Promise<CliExecResult>;

/** How connectors reach the world outside. Tests replace the last three. */
export interface ConnectorRuntimeOptions {
  /** Lets a capture reach a page on this machine (`ingest --allow-loopback`). */
  readonly allowLoopback?: boolean | undefined;
  readonly allowedPorts?: readonly number[] | undefined;
  readonly allowedImportDirs?: readonly string[] | undefined;
  readonly resolver?: PinnedFetchOptions["resolver"] | undefined;
  readonly customFetcher?: PinnedFetchOptions["customFetcher"] | undefined;
  readonly cliRunner?: CliRunner | undefined;
}

export interface IngestRequest {
  readonly scope: string;
  readonly opId: string;
  readonly modality?: Modality | undefined;
  readonly docPath?: string | undefined;
  readonly expectedRevision?: number | undefined;
  readonly url?: string | undefined;
  readonly filePath?: string | undefined;
  readonly rawBytesBase64?: string | undefined;
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly authorOrChannel?: string | undefined;
  readonly whySaved: string;
  readonly taskContext?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly expectedEtag?: string | undefined;
  readonly expectedLastModified?: string | undefined;
}

export type JobEventNotification = {
  readonly kind: "job_upsert" | "artifact_upsert" | "refresh_done";
  readonly scope: string;
  readonly id: string;
  readonly principalId: string;
};
