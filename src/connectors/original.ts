import { scanAndRedactSecrets } from "../security/secrets.js";
import type { Modality } from "../types.js";
import { decodeEntities, readHtml } from "./html.js";
import { parseWebVtt } from "./video.js";

/** All that a page or a caption file shows, without the tags around it. */
const textOf = (modality: Modality, file: string) =>
  modality === "video"
    ? parseWebVtt(file)
        .map((cue) => cue.text)
        .join("\n")
    : `${readHtml(file, "").everything}\n${decodeEntities(file)}`;

/**
 * A saved page or caption file without its secrets. `undefined` when a tag cuts one in two: it can
 * be seen in what the file shows, but not found in the file to be removed.
 */
export function cleanOriginal(
  modality: Modality,
  file: string,
  clean = (text: string) => scanAndRedactSecrets(text).redactedText,
): string | undefined {
  const cleanFile = clean(file);
  const text = textOf(modality, cleanFile);
  return clean(text) === text ? cleanFile : undefined;
}
