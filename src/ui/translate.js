const originals = new WeakMap();

/** Swap one value for its translation and back. `slot` names what is swapped on this node. */
function swap(node, slot, current, dictionary, isEn, write) {
  const saved = originals.get(node) ?? new Map();
  if (!isEn) {
    if (!saved.has(slot)) return;
    write(saved.get(slot));
    saved.delete(slot);
    return;
  }
  const trimmed = current?.trim();
  const hit = trimmed && dictionary.get(trimmed.replace(/\s+/g, " "));
  if (!hit || saved.has(slot)) return;
  saved.set(slot, current);
  originals.set(node, saved);
  write(current.replace(trimmed, () => hit));
}

/** Translate the text and attributes the page already has, or restore the Portuguese original. */
export function applyLang(lang, { text, attrs = [], title }) {
  const isEn = lang === "en";
  document.documentElement.lang = isEn ? "en" : "pt-BR";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const current = node;
    swap(node, "text", node.nodeValue, text, isEn, (value) => {
      current.nodeValue = value;
    });
  }
  for (const [attr, dictionary] of attrs) {
    for (const el of document.querySelectorAll(`[${attr}]`)) {
      swap(el, attr, el.getAttribute(attr), dictionary, isEn, (value) =>
        el.setAttribute(attr, value),
      );
    }
  }
  document.title = title[isEn ? 1 : 0];
}
