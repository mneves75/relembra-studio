import { canonicalizeRef } from "../security/canonicalize.js";

// Reads a page in one pass over its tags. A pattern that looks ahead for a closing tag takes hours
// on a page that opens thousands and closes none, and anyone can publish such a page.

/** A comment, an element whose content is no part of the text, or a tag. */
const TOKEN =
  /<!--[\s\S]*?(?:-->|$)|<(title|script|style|noscript|svg|template)(?![\w:-])[^<>]*(?<!\/)>([\s\S]*?)(?:<\/\1[^<>]*>|$)|<(\/?)([a-z][\w:-]*)(?![\w:-])([^<>]*)>/gi;
const ATTRIBUTE = /(?<![\w:-])([a-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi;
const ENTITY = /&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi;
const ACCENTED = /^([a-z])(grave|acute|circ|tilde|uml|ring|caron|cedil)$/i;

const ACCENTS: Readonly<Record<string, string>> = {
  grave: "\u0300",
  acute: "\u0301",
  circ: "\u0302",
  tilde: "\u0303",
  uml: "\u0308",
  ring: "\u030a",
  caron: "\u030c",
  cedil: "\u0327",
};
const SYMBOLS = new Map(
  `amp & lt < gt > quot " apos ' ndash – mdash — hellip … lsquo ‘ rsquo ’ ldquo “ rdquo ” laquo «
   raquo » bull • middot · deg ° ordf ª ordm º sect § copy © reg ® trade ™ euro € times × szlig ß
   iexcl ¡ iquest ¿`
    .trim()
    .split(/\s+/)
    .map((word, at, all): [string, string] => [word, all[at + 1] ?? ""])
    .filter((_, at) => at % 2 === 0),
)
  .set("nbsp", " ")
  .set("shy", "");
/** Not seen by a reader, but between two letters they hide a word from the search. */
const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/g;

/** Tags that can stand inside a word. Any other one separates what is around it. */
const INLINE = new Set(
  `abbr b bdi bdo big cite code data del dfn em font i ins kbd label mark q s samp small span
   strike strong sub sup time tt u var wbr`.split(/\s+/),
);
/** Where the content of a page is, best guess first. */
const REGIONS = ["main", "article", "body"];

export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (entity, hex?: string, decimal?: string, name = "") => {
    if (hex || decimal) {
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      const isCharacter = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return isCharacter ? String.fromCodePoint(code) : "\ufffd";
    }
    const [, letter, accent = ""] = ACCENTED.exec(name) ?? [];
    if (letter) return (letter + ACCENTS[accent.toLowerCase()]).normalize("NFC");
    return SYMBOLS.get(name.toLowerCase()) ?? entity;
  });
}

const attributesOf = (raw: string) =>
  new Map(
    [...raw.matchAll(ATTRIBUTE)].map(([, name = "", ...values]) => [
      name.toLowerCase(),
      decodeEntities(values.find((value) => value !== undefined) ?? ""),
    ]),
  );

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The address of a link, without what tracks its reader. None within the same page. */
function linkTarget(href: string, baseUrl: string): string | undefined {
  if (href.trim().startsWith("#")) return undefined;
  try {
    return canonicalizeRef(new URL(href.trim(), baseUrl).href).canonicalUrl;
  } catch {
    return undefined; // not an address, or one such as "javascript:"
  }
}

export interface HtmlPage {
  readonly title?: string | undefined;
  readonly author?: string | undefined;
  readonly publishedAt?: number | undefined;
  /** What the page is about, without what surrounds it when the page says which part that is. */
  readonly markdown: string;
  /** All of its text. */
  readonly everything: string;
}

export function readHtml(html: string, baseUrl: string): HtmlPage {
  const out: string[] = [];
  const meta = new Map<string, string>();
  const regions = new Map<string, { readonly from: number; to?: number }>();
  let titleTag: string | undefined;
  let link: { readonly url: string | undefined; from?: number; hasBlocks?: boolean } | undefined;
  let isCode = false;
  let listDepth = 0;
  /** What the next text begins with: line breaks, then the mark of a list, heading or quote. */
  let breaks = 0;
  let mark = "";

  const write = (raw: string) => {
    let text = decodeEntities(raw).replace(INVISIBLE, "");
    if (!isCode) text = text.replace(/\s+/g, " ");
    const startsLine = breaks > 0 || out.length === 0;
    if (startsLine) text = isCode ? text.replace(/^\r?\n/, "") : text.trimStart();
    if (text === "") return;
    if (out.length > 0) out.push("\n".repeat(Math.min(breaks, 2)));
    out.push(mark);
    breaks = 0;
    mark = "";
    if (link) link.from ??= out.length;
    out.push(text);
  };

  const startLine = (count: number, nextMark?: string) => {
    if (link?.from !== undefined) {
      out.push(" "); // the text of a link stays in one line
      link.hasBlocks = true;
      return;
    }
    breaks = Math.max(breaks, count);
    if (nextMark !== undefined) mark = nextMark;
  };

  const closeLink = () => {
    if (link?.from !== undefined && link.url) {
      const raw = out.splice(link.from).join("");
      const text = oneLine(raw);
      const markdown = text && `[${text}](${link.url})`;
      out.push(raw.startsWith(" ") ? " " : "", markdown, raw.endsWith(" ") ? " " : "");
    }
    const hadBlocks = link?.hasBlocks;
    link = undefined;
    if (hadBlocks) startLine(2);
  };

  const readCodeTag = (name: string, opens: boolean) => {
    if (name === "pre" && !opens) {
      if (mark === "") out.push(out.pop()?.trimEnd() ?? "", "\n```");
      isCode = false;
      startLine(2, "");
    } else if (name === "br" || (!opens && !INLINE.has(name) && !out.at(-1)?.endsWith("\n"))) {
      out.push("\n");
    }
  };

  const readTag = (name: string, opens: boolean, raw: string) => {
    if (isCode) return readCodeTag(name, opens);
    if (name === "a") {
      closeLink();
      if (opens) link = { url: linkTarget(attributesOf(raw).get("href") ?? "#", baseUrl) };
      return;
    }
    if (name === "meta" || name === "time") {
      const attributes = attributesOf(raw);
      const key = attributes.get("property") ?? attributes.get("name") ?? name;
      const value = attributes.get("content") ?? attributes.get("datetime");
      if (value && !meta.has(key)) meta.set(key, value);
    }
    if (INLINE.has(name) || name === "meta") return;

    const region = regions.get(name);
    if (REGIONS.includes(name) && (opens ? !region : region && !region.to)) {
      closeLink();
      if (region) region.to = out.length;
      else regions.set(name, { from: out.length });
    }
    const [, level] = /^h([1-6])$/.exec(name) ?? [];
    if (level) startLine(2, opens ? `${"#".repeat(Number(level))} ` : "");
    else if (name === "li")
      startLine(1, opens ? `${"  ".repeat(Math.max(0, listDepth - 1))}- ` : "");
    else if (name === "blockquote") startLine(2, opens ? "> " : "");
    else if (name === "td" || name === "th") {
      if (opens && breaks > 0) mark += "| ";
      else if (opens) out.push(" | ");
    } else if (name === "ul" || name === "ol") {
      listDepth += opens ? 1 : -1;
      startLine(listDepth > (opens ? 1 : 0) ? 1 : 2);
    } else if (name === "pre") {
      closeLink();
      startLine(2, "```\n");
      isCode = opens;
    } else if (name === "br") startLine(breaks + 1);
    else startLine(name === "p" || name === "table" ? 2 : 1);
  };

  let at = 0;
  for (const token of html.matchAll(TOKEN)) {
    write(html.slice(at, token.index));
    at = token.index + token[0].length;
    const [, unread, content = "", slash, name, attributes = ""] = token;
    if (unread?.toLowerCase() === "title") titleTag ??= oneLine(decodeEntities(content));
    if (name) readTag(name.toLowerCase(), slash === "", attributes);
  }
  write(html.slice(at));
  closeLink();

  const textOf = ({ from, to }: { readonly from: number; readonly to?: number }) => {
    const lines = out.slice(from, to).join("").split("\n");
    return lines
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  };
  const everything = textOf({ from: 0 });
  const found = REGIONS.map((name) => regions.get(name)).map((region) => region && textOf(region));
  const published = Date.parse(
    ["article:published_time", "datePublished", "publish-date", "time"]
      .map((key) => meta.get(key))
      .find(Boolean) ?? "",
  );
  return {
    title:
      oneLine(meta.get("og:title") ?? meta.get("twitter:title") ?? titleTag ?? "") || undefined,
    author: oneLine(meta.get("author") ?? meta.get("article:author") ?? "") || undefined,
    publishedAt: Number.isFinite(published) ? published : undefined,
    markdown: found.find(Boolean) ?? everything,
    everything,
  };
}
