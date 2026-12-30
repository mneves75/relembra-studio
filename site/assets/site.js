import { announce, isComposing, prepareAnnouncements } from "@ui-sdk/core";
import {
  applyOwnerAction,
  evaluateCapture,
  hexReceipt,
  normalizeLang,
  toggleTheme,
  visibleSimRecords,
} from "../../src/site/logic.ts";

const THEME_KEY = "relembra-studio-site-theme";
const LANG_KEY = "relembra-studio-site-lang";
const metaScheme = document.querySelector('meta[name="color-scheme"]');
const metaDesc = document.querySelector('meta[name="description"]');
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;
const curLang = () => (root.lang === "pt-BR" ? "pt-BR" : "en");

// Portuguese comes from the page itself, so each text has one home.
const META = {
  "pt-BR": [document.title, metaDesc.content],
  en: [
    "Relembra Studio: local-first second brain for AI agents",
    "Practical guide to Relembra Studio v0.11.0: turn articles, links, videos, GitHub repos, and living docs into a local-first second brain with 17 MCP tools, SPDX firewall, and verifiable purge.",
  ],
};
const COPY = {
  "pt-BR": {
    copied: "Copiado",
    copyFail: "Falha ao copiar",
    ownerLbl: "Dono",
    agentLbl: "Agente (research/ia)",
    meta: (n, who, d, s) => {
      const rec = n === "1" ? "1 registro visível" : `${n} registros visíveis`;
      const dr = d ? ` · ${d} ${d === 1 ? "rascunho" : "rascunhos"} fora da busca` : "";
      const hi = s ? ` · ${s} ${s === 1 ? "oculto" : "ocultos"} por isolamento de escopo` : "";
      return `${rec} como ${who}${dr}${hi}`;
    },
    emptyQ: "Nenhum trecho publicado corresponde à busca neste escopo.",
    empty: "Nenhum artefato ativo visível neste escopo.",
    draftTag: "draft · 0 spans",
    liveTag: (n) => (n === 1 ? "live · 1 span" : `live · ${n} spans`),
    scopeLbl: "escopo",
    promoted: "promovido Camada 3",
    pubBtn: "Publicar rascunho",
    promoBtn: "Aprovar fato para Camada 3",
    promoDone: "Já promovido",
    purgeBtn: "Purgar em 4 etapas",
    whyShort: (n) => [
      "Bloqueado · motivo insuficiente (--why)",
      `Forneça pelo menos 12 caracteres explicando por que salvar (atual: ${n}).`,
    ],
    draftOnly: [
      "Bloqueado · rascunho exige doc:*",
      "Troque o tipo para Documento vivo (doc:*) ou desmarque a opção de rascunho.",
    ],
    docErr: {
      empty_or_long: "Caminho doc:* vazio ou acima de 240 caracteres.",
      slashes: "Caminho doc:* não pode iniciar, terminar ou conter barras duplas (/).",
      chars: "Caminho doc:* não aceita '\\' nem ':' após o prefixo.",
      segment: "Segmento proibido em doc:* (., .., .git ou vazio).",
    },
    docTitle: "Bloqueado · docPath inválido",
    ssrfTitle: "Bloqueado · Anti-SSRF",
    ssrfErr: {
      invalid_url: "URL inválida. Informe http:// ou https:// com host público.",
      scheme: "Esquema bloqueado ({d}). Apenas http: e https: passam pelo proxy.",
      userinfo: "URL com userinfo (@) bloqueada pelo guarda anti-SSRF.",
      internal_host: "Host interno bloqueado ({d}).",
      ipv6: "IPv6 literal recusado nesta simulação (loopback/ULA/NAT64 bloqueados no proxy).",
      ip: "IP bloqueado pelo resolveAndPinFetch: {d}.",
    },
    spdxMsg: (lic, tier) => [
      `Bloqueado · Firewall SPDX (${lic} · ${tier === "unknown" ? "fail-closed" : tier})`,
      "No modo strict_mit, apenas licenças permissivas da allowlist ficam visíveis (e repos GitHub com expectedLicenseSpdx são recusados antes do clone).",
    ],
    capDraft: (id) => [
      `Rascunho salvo (${id}) · 0 spans na busca`,
      "Gravado como branch_status='draft'. Fica invisível na pesquisa até o dono publicar.",
    ],
    capOk: (id, scope, lic) => [
      `Capturado (${id}) · strict_mit`,
      `Aceito no escopo ${scope} com 2 spans indexados e licença ${lic} gravada na revisão 1.`,
    ],
    deniedPub: [
      "Ação bloqueada (403 · owner_only)",
      "Somente o dono humano pode publicar rascunhos doc:* e indexar seus spans na busca.",
    ],
    deniedPromo: [
      "Ação bloqueada (403 · owner_only)",
      "Só o dono grava na Camada 3 com trust: owner. Agentes usam note (trust: agent) ou propõem candidatos.",
    ],
    deniedPurge: [
      "Ação bloqueada (403 · owner_only)",
      "Purga verificável em 4 etapas é exclusiva do dono do escopo.",
    ],
    pubOk: (id, rev, spans) => [
      `Rascunho publicado (${id} · rev ${rev})`,
      `Revisão principal atualizada com ${spans} spans indexados em span_fts. Agora aparece na busca.`,
    ],
    promoOk: (id, scope, text) => [
      "Memória curada gravada na Camada 3 (relembra)",
      `<memory id="mem_${id}" scope="${scope}" rev="1" trust="owner">${text}</memory>`,
    ],
    purgeOk: (id, tok) => [
      `Recibo de purga verificável: ${id}`,
      [
        `1. Plano emitido e consumido: token ${tok}`,
        "2. Tarja na Camada 3 + limpeza de dossiês dependentes",
        "3. Shred pós-commit do envelope AES-256-GCM no cofre",
        "4. VACUUM + wal_checkpoint(TRUNCATE) → [0, 0, 0]",
      ].join("\n"),
    ],
    presets: {
      ok: "Referência técnica sobre transporte Streamable HTTP no MCP 2026",
      ssrf: "Teste de captura apontando para faixa CGNAT Tailscale",
      agpl: "Testar bloqueio do firewall clean-room strict_mit",
      draft: "Rascunho proposto por agente para revisão humana",
    },
  },
  en: {
    copied: "Copied",
    copyFail: "Copy failed",
    ownerLbl: "Owner",
    agentLbl: "Agent (research/ia)",
    meta: (n, who, d, s) => {
      const rec = n === "1" ? "1 record visible" : `${n} records visible`;
      const dr = d ? ` · ${d} ${d === 1 ? "draft" : "drafts"} not searched` : "";
      const hi = s ? ` · ${s} hidden by scope isolation` : "";
      return `${rec} as ${who}${dr}${hi}`;
    },
    emptyQ: "No published span matches that query in this scope.",
    empty: "No active artifact visible in this scope.",
    draftTag: "draft · 0 spans",
    liveTag: (n) => (n === 1 ? "live · 1 span" : `live · ${n} spans`),
    scopeLbl: "scope",
    promoted: "promoted Layer 3",
    pubBtn: "Publish draft",
    promoBtn: "Promote fact to Layer 3",
    promoDone: "Already promoted",
    purgeBtn: "Purge in 4 stages",
    whyShort: (n) => [
      "Blocked · reason too short (--why)",
      `Provide at least 12 characters explaining why to save (current: ${n}).`,
    ],
    draftOnly: [
      "Blocked · drafts require doc:*",
      "Switch the type to Living doc (doc:*) or uncheck the draft option.",
    ],
    docErr: {
      empty_or_long: "doc:* path is empty or exceeds 240 characters.",
      slashes: "doc:* path cannot start, end, or contain double slashes (/).",
      chars: "doc:* path rejects '\\' and ':' after the prefix.",
      segment: "Forbidden segment in doc:* (., .., .git, or empty).",
    },
    docTitle: "Blocked · invalid docPath",
    ssrfTitle: "Blocked · Anti-SSRF",
    ssrfErr: {
      invalid_url: "Invalid URL. Provide http:// or https:// with a public host.",
      scheme: "Blocked scheme ({d}). Only http: and https: pass the proxy.",
      userinfo: "URL with userinfo (@) blocked by the anti-SSRF guard.",
      internal_host: "Internal host blocked ({d}).",
      ipv6: "Literal IPv6 rejected in this simulation (loopback/ULA/NAT64 blocked by proxy).",
      ip: "IP blocked by resolveAndPinFetch: {d}.",
    },
    spdxMsg: (lic, tier) => [
      `Blocked · SPDX Firewall (${lic} · ${tier === "unknown" ? "fail-closed" : tier})`,
      "In strict_mit mode only allowlisted permissive licenses are visible (and GitHub repos with expectedLicenseSpdx are rejected pre-clone).",
    ],
    capDraft: (id) => [
      `Draft saved (${id}) · 0 spans in search`,
      "Stored as branch_status='draft'. Invisible to search until the owner publishes it.",
    ],
    capOk: (id, scope, lic) => [
      `Captured (${id}) · strict_mit`,
      `Accepted in scope ${scope} with 2 indexed spans and license ${lic} recorded on revision 1.`,
    ],
    deniedPub: [
      "Action blocked (403 · owner_only)",
      "Only the human owner can publish doc:* drafts and index their spans into search.",
    ],
    deniedPromo: [
      "Action blocked (403 · owner_only)",
      "Only the owner writes to Layer 3 with trust: owner. Agents use note (trust: agent) or propose candidates.",
    ],
    deniedPurge: [
      "Action blocked (403 · owner_only)",
      "Verifiable 4-stage purge is restricted to the scope owner.",
    ],
    pubOk: (id, rev, spans) => [
      `Draft published (${id} · rev ${rev})`,
      `Primary revision updated with ${spans} spans indexed in span_fts. Now searchable.`,
    ],
    promoOk: (id, scope, text) => [
      "Curated memory written to Layer 3 (relembra)",
      `<memory id="mem_${id}" scope="${scope}" rev="1" trust="owner">${text}</memory>`,
    ],
    purgeOk: (id, tok) => [
      `Verifiable purge receipt: ${id}`,
      [
        `1. Plan issued and consumed: token ${tok}`,
        "2. Layer 3 redaction + dependent dossier cleanup",
        "3. Post-commit shred of AES-256-GCM vault envelope",
        "4. VACUUM + wal_checkpoint(TRUNCATE) → [0, 0, 0]",
      ].join("\n"),
    ],
    presets: {
      ok: "Technical reference on MCP 2026 Streamable HTTP transport",
      ssrf: "Capture test targeting Tailscale CGNAT address range",
      agpl: "Test strict_mit clean-room license firewall block",
      draft: "Agent-proposed draft awaiting human review",
    },
  },
};

const $ = (id) => document.getElementById(id);
const copy = () => COPY[curLang()];
const label = (el) =>
  el.querySelector(`:scope > [lang="${curLang()}"]`)?.textContent ?? el.textContent;
const mk = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt !== undefined) n.textContent = txt;
  return n;
};

function getStored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setStored(key, val) {
  try {
    if (val === null) localStorage.removeItem(key);
    else localStorage.setItem(key, val);
  } catch {}
}

function applyTheme(val) {
  metaScheme.setAttribute("content", val ?? "light dark");
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    m.content =
      val === "dark" || (!val && m.media.includes("dark")) ? "#0b0d12" : "#f5f6f8";
  }
}

function syncStaticAttrs(lang) {
  const isPt = lang === "pt-BR";
  [document.title, metaDesc.content] = META[lang];
  for (const el of document.querySelectorAll("[data-label-pt][data-label-en]")) {
    el.setAttribute("aria-label", isPt ? el.dataset.labelPt : el.dataset.labelEn);
  }
  for (const el of document.querySelectorAll("[data-ph-pt][data-ph-en]")) {
    el.setAttribute("placeholder", isPt ? el.dataset.phPt : el.dataset.phEn);
  }
  for (const opt of document.querySelectorAll("option[data-pt][data-en]")) {
    opt.textContent = isPt ? opt.dataset.pt : opt.dataset.en;
  }
  for (const btn of document.querySelectorAll("[data-set-lang]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.setLang === lang));
  }
  for (const btn of document.querySelectorAll(".copy-btn")) {
    const head = btn.closest(".cmd-head");
    btn.setAttribute("aria-label", `${label(btn)}: ${label(head.querySelector(".cmd-lbl"))}`);
  }
}

// A message box starts with its bilingual markup. Only a person's action replaces and announces it.
function messageBox(titleId, bodyId) {
  const els = [$(titleId), $(bodyId)];
  const idle = els.map((el) => [...el.childNodes]);
  let message;
  const render = () => {
    if (message) message().forEach((text, i) => { els[i].textContent = text; });
  };
  return {
    render,
    show(fn) {
      message = fn;
      render();
      announce(message().join(". "));
    },
    reset() {
      message = undefined;
      els.forEach((el, i) => { el.replaceChildren(...idle[i]); });
    },
  };
}
const verdict = messageBox("sim-v-title", "sim-v-detail");
const receipt = messageBox("sim-r-title", "sim-r-body");
function showVerdict(state, fn) {
  $("sim-verdict").dataset.state = state;
  verdict.show(fn);
}

function initialRecords() {
  return [
    {
      id: "art_fts5",
      kind: "web",
      title: "SQLite FTS5 e trigram em índices locais",
      titleEn: "SQLite FTS5 and trigram in local indexes",
      source: "https://example.org/sqlite-fts5-trigram",
      scope: "research/ia",
      license: "MIT",
      tier: "strict_mit",
      revision: 1,
      status: "live",
      spans: 4,
      why: "Comparar busca lexical local BM25 vs trigram para consultas curtas",
      excerpt:
        "FTS5 trigram acelera substrings de 3+ caracteres mantendo latência previsível sem serviço externo.",
      excerptEn:
        "FTS5 trigram speeds up 3+ character substrings with predictable latency and no external service.",
      promoted: false,
    },
    {
      id: "art_doc_mcp",
      kind: "doc",
      title: "doc:guia-mcp.md",
      titleEn: "doc:guia-mcp.md",
      source: "doc:guia-mcp.md",
      scope: "research/ia",
      license: "MIT",
      tier: "strict_mit",
      revision: 1,
      status: "draft",
      spans: 0,
      why: "Rascunho de agente com checklist de transporte stdio e HTTP",
      excerpt:
        "Proposta de configuração MCP usando --git-scope para projetos locais e token separado para agentes.",
      excerptEn:
        "Proposed MCP setup using --git-scope for local repos and a dedicated token for agents.",
      promoted: false,
    },
    {
      id: "art_acme",
      kind: "doc",
      title: "Reunião confidencial: contrato Acme",
      titleEn: "Confidential meeting: Acme contract",
      source: "doc:acme/escopo.md",
      scope: "cliente/acme",
      license: "MIT",
      tier: "strict_mit",
      revision: 2,
      status: "live",
      spans: 3,
      why: "Registro isolado fora do escopo research/ia do agente",
      excerpt: "Requisitos contratuais exclusivos do escopo cliente/acme; invisíveis para research/ia.",
      excerptEn: "Contract requirements exclusive to cliente/acme; invisible to research/ia.",
      promoted: false,
    },
  ];
}

let records = initialRecords();
let principal = "owner";
let nextSeq = 1;

function ssrfText(c, code, detail) {
  const tpl = Object.hasOwn(c.ssrfErr, code) ? c.ssrfErr[code] : c.ssrfErr.ip;
  return tpl.replace("{d}", () => detail);
}

const OWNER_ACTIONS = {
  publish: {
    denied: "deniedPub",
    ok: (c, rec) => c.pubOk(rec.id, rec.revision, rec.spans),
  },
  promote: {
    denied: "deniedPromo",
    ok: (c, rec, lang) => c.promoOk(rec.id, rec.scope, (lang === "en" ? rec.excerptEn : rec.excerpt).slice(0, 140)),
  },
  purge: {
    denied: "deniedPurge",
    ok: (c, rec) => c.purgeOk(rec.id, hexReceipt(`${rec.id}:${rec.revision}:${rec.scope}`)),
  },
};

function makeActionBtn(label, cls, disabled, onClick) {
  const b = mk("button", cls, label);
  b.type = "button";
  b.disabled = disabled;
  b.addEventListener("click", onClick);
  return b;
}

function handleOwnerAction(rec, action) {
  const spec = OWNER_ACTIONS[action];
  if (applyOwnerAction(rec, action, principal) === "denied") {
    receipt.show(() => copy()[spec.denied]);
    return;
  }
  receipt.show(() => {
    const lang = curLang();
    return spec.ok(COPY[lang], rec, lang);
  });
  renderResults();
  const item = $(rec.id);
  const next = item?.querySelector("button:enabled:not(.btn-danger)") ?? item;
  if (next === item && item) item.tabIndex = -1;
  (next ?? $("sim-results")).focus({ preventScroll: true });
}

function buildSimItem(rec, lang, c) {
  const li = mk("li", "sim-item");
  li.id = rec.id;
  const head = mk("div", "sim-head");
  const isDraft = rec.status === "draft";
  head.append(
    mk("span", "sim-title", lang === "en" ? rec.titleEn : rec.title),
    mk("span", isDraft ? "tag-warn" : "tag-ok", isDraft ? c.draftTag : c.liveTag(rec.spans)),
  );
  const meta = mk("div", "sim-line");
  meta.append(
    mk("span", "", `${rec.id} · rev ${rec.revision}`),
    mk("span", "", `${c.scopeLbl}: ${rec.scope}`),
    mk("span", "", `SPDX: ${rec.license} (${rec.tier})`),
  );
  if (rec.promoted) meta.append(mk("span", "tag-ok", c.promoted));
  const acts = mk("div", "sim-acts");
  acts.append(
    isDraft
      ? makeActionBtn(c.pubBtn, "btn btn-prim", false, () => handleOwnerAction(rec, "publish"))
      : makeActionBtn(rec.promoted ? c.promoDone : c.promoBtn, "btn", rec.promoted, () =>
          handleOwnerAction(rec, "promote"),
        ),
    makeActionBtn(c.purgeBtn, "btn btn-danger", false, () => handleOwnerAction(rec, "purge")),
  );
  li.append(head, meta, mk("p", "note", lang === "en" ? rec.excerptEn : rec.excerpt), acts);
  return li;
}

function renderResults() {
  const listEl = $("sim-results");
  const metaEl = $("sim-meta");
  const lang = curLang();
  const c = COPY[lang];
  const nf = new Intl.NumberFormat(lang);
  const query = ($("sim-search").value).trim();
  const list = visibleSimRecords(records, principal, query, lang);
  const isAgent = principal === "agent";
  const drafts = query
    ? records.filter((r) => r.status === "draft" && (!isAgent || r.scope === "research/ia")).length
    : 0;
  const hidden = isAgent
    ? records.filter((r) => r.status !== "purged" && r.scope !== "research/ia").length
    : 0;
  metaEl.textContent = c.meta(nf.format(list.length), isAgent ? c.agentLbl : c.ownerLbl, drafts, hidden);
  listEl.textContent = "";
  if (list.length === 0) {
    listEl.append(mk("li", "sim-empty", query ? c.emptyQ : c.empty));
    return;
  }
  for (const rec of list) listEl.append(buildSimItem(rec, lang, c));
}

function setLanguage(raw, persist = true) {
  const next = normalizeLang(raw) ?? "en";
  root.lang = next;
  if (persist) {
    setStored(LANG_KEY, next);
    if (location.protocol === "http:" || location.protocol === "https:") {
      try {
        const u = new URL(location.href);
        u.searchParams.set("lang", next);
        history.replaceState(null, "", u.href);
      } catch {}
    }
  }
  syncStaticAttrs(next);
  verdict.render();
  receipt.render();
  renderResults();
}

for (const b of document.querySelectorAll("[data-set-lang]")) {
  b.addEventListener("click", () => setLanguage(b.dataset.setLang));
}

$("theme-toggle").addEventListener("click", () => {
  const raw = getStored(THEME_KEY);
  const stored = raw === "light" || raw === "dark" ? raw : null;
  const res = toggleTheme(stored, darkQuery.matches ? "dark" : "light");
  setStored(THEME_KEY, res.storedTheme);
  applyTheme(res.storedTheme);
});

window.addEventListener("storage", (e) => {
  if (e.key === THEME_KEY) {
    applyTheme(e.newValue === "light" || e.newValue === "dark" ? e.newValue : null);
  } else if (e.key === LANG_KEY) {
    setLanguage(e.newValue, false);
  }
});

// Invoker Commands (--copy, --toggle-all) with single-path fallback
const copyTimers = new WeakMap();
function reportCopy(btn, ok) {
  const tip = btn.nextElementSibling;
  if (!tip) return;
  clearTimeout(copyTimers.get(btn));
  btn.removeAttribute("data-copied");
  btn.removeAttribute("data-failed");
  const msg = copy()[ok ? "copied" : "copyFail"];
  tip.textContent = msg;
  btn.setAttribute(ok ? "data-copied" : "data-failed", "");
  announce(msg);
  copyTimers.set(
    btn,
    setTimeout(() => {
      btn.removeAttribute("data-copied");
      btn.removeAttribute("data-failed");
      tip.textContent = "";
    }, 2000),
  );
}
function legacyCopy(text) {
  const prev = document.activeElement;
  const f = document.createElement("textarea");
  f.value = text;
  f.setAttribute("readonly", "");
  f.className = "sr";
  document.body.append(f);
  f.select();
  try {
    return document.execCommand("copy");
  } finally {
    f.remove();
    prev?.focus?.({ preventScroll: true });
  }
}
async function runCopy(btn, target) {
  const text = target.matches("input,textarea") ? target.value : target.innerText.trim();
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else if (!legacyCopy(text)) throw new Error("unavailable");
    reportCopy(btn, true);
  } catch {
    try {
      if (legacyCopy(text)) return reportCopy(btn, true);
    } catch {}
    reportCopy(btn, false);
  }
}
function handleCmd(e) {
  if (!e.source || !e.target) return;
  if (e.command === "--copy") runCopy(e.source, e.target);
  else if (e.command === "--toggle-all") {
    const exp = e.source.getAttribute("aria-expanded") !== "true";
    for (const d of e.target.querySelectorAll(":scope > details")) d.open = exp;
    e.source.setAttribute("aria-expanded", String(exp));
  }
}
if ("CommandEvent" in window) {
  document.addEventListener("command", handleCmd, { capture: true });
} else {
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented) return;
    const btn = e.target.closest("button[command][commandfor]");
    if (!btn) return;
    const t = document.getElementById(btn.getAttribute("commandfor") || "");
    if (t) handleCmd({ command: btn.getAttribute("command"), source: btn, target: t });
  });
}
document.addEventListener(
  "toggle",
  (e) => {
    const t = e.target;
    if (!(t instanceof HTMLDetailsElement) || !t.parentElement?.id) return;
    const b = document.querySelector(`[command="--toggle-all"][commandfor="${CSS.escape(t.parentElement.id)}"]`);
    if (b) {
      b.setAttribute(
        "aria-expanded",
        String([...t.parentElement.querySelectorAll(":scope > details")].every((x) => x.open)),
      );
    }
  },
  { capture: true },
);

// Mobile nav: the popover owns Escape, outside presses and focus return
const navPanel = $("nav-panel");
navPanel.addEventListener("beforetoggle", (e) => {
  navPanel.previousElementSibling.setAttribute("aria-expanded", String(e.newState === "open"));
});
navPanel.addEventListener("click", (e) => {
  if (e.target.closest("a")) navPanel.hidePopover();
});

// Layers
const layerBtns = document.querySelectorAll("[data-layer]");
for (const b of layerBtns) {
  b.addEventListener("click", () => {
    for (const x of layerBtns) x.setAttribute("aria-pressed", String(x === b));
    for (const pane of document.querySelectorAll("[data-pane]")) {
      pane.hidden = pane.dataset.pane !== b.dataset.layer;
      if (!pane.hidden) announce(label(pane.querySelector("h2")));
    }
  });
}

// Tabs
const tablist = $("workflow-tablist");
const tabs = [...tablist.querySelectorAll('[role="tab"]')];
const panels = [...document.querySelectorAll(".tab-panels > [role='tabpanel']")];
function selectTab(sel, scroll = true) {
  for (const t of tabs) {
    const on = t === sel;
    t.setAttribute("aria-selected", String(on));
    t.toggleAttribute("focusgroupstart", on);
    t.tabIndex = on ? 0 : -1;
  }
  for (const p of panels) {
    p.hidden = p.getAttribute("aria-labelledby") === sel.id ? false : "until-found";
  }
  if (scroll) sel.scrollIntoView({ block: "nearest", inline: "nearest" });
}
for (const t of tabs) {
  t.tabIndex = t.getAttribute("aria-selected") === "true" ? 0 : -1;
  t.addEventListener("click", () => selectTab(t));
  t.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const i = tabs.indexOf(t);
    const last = tabs.length - 1;
    const n = {
      ArrowRight: i === last ? 0 : i + 1,
      ArrowLeft: i === 0 ? last : i - 1,
      Home: 0,
      End: last,
    }[e.key];
    if (n !== undefined) {
      e.preventDefault();
      selectTab(tabs[n]);
      tabs[n].focus();
    }
  });
}
for (const p of panels) {
  p.addEventListener("beforematch", () => {
    const o = tabs.find((t) => t.id === p.getAttribute("aria-labelledby"));
    if (o) selectTab(o, false);
  });
}

// Simulator form & presets
const PRESETS = {
  ok: { kind: "web", source: "https://example.org/mcp-2026-guia", license: "MIT", scope: "research/ia", draft: false },
  ssrf: { kind: "web", source: "http://100.64.0.42:8080/internal", license: "MIT", scope: "research/ia", draft: false },
  agpl: { kind: "repo", source: "https://github.com/example/copyleft-engine", license: "AGPL-3.0-only", scope: "research/ia", draft: false },
  draft: { kind: "doc", source: "doc:notas/checklist-release.md", license: "MIT", scope: "research/ia", draft: true },
};
function runSimSubmit() {
  const res = evaluateCapture(
    {
      kind: $("sim-kind").value,
      source: $("sim-source").value,
      license: $("sim-license").value,
      scope: $("sim-scope").value,
      why: $("sim-why").value,
      asDraft: $("sim-as-draft").checked,
    },
    nextSeq,
  );
  if (!res.ok) {
    const { reason, detail } = res;
    const [first, second] = detail.split(/:(.*)/s);
    return showVerdict("blocked", () => {
      const c = copy();
      if (reason === "why_short") return c.whyShort(detail);
      if (reason === "draft_requires_doc") return c.draftOnly;
      if (reason === "doc_path") return [c.docTitle, c.docErr[detail]];
      if (reason === "ssrf") return [c.ssrfTitle, ssrfText(c, first, second)];
      return c.spdxMsg(first, second);
    });
  }
  nextSeq += 1;
  records.unshift(res.record);
  showVerdict(res.state, () =>
    res.state === "draft"
      ? copy().capDraft(res.record.id)
      : copy().capOk(res.record.id, res.record.scope, res.record.license),
  );
  renderResults();
}
for (const b of document.querySelectorAll("[data-preset]")) {
  b.addEventListener("click", () => {
    const k = b.dataset.preset;
    const p = PRESETS[k];
    if (!p) return;
    $("sim-kind").value = p.kind;
    $("sim-source").value = p.source;
    $("sim-license").value = p.license;
    $("sim-scope").value = p.scope;
    $("sim-why").value = copy().presets[k];
    $("sim-as-draft").checked = p.draft;
    runSimSubmit();
  });
}
$("sim-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runSimSubmit();
});
for (const b of document.querySelectorAll("[data-principal]")) {
  b.addEventListener("click", () => {
    principal = b.dataset.principal === "agent" ? "agent" : "owner";
    for (const x of document.querySelectorAll("[data-principal]")) {
      x.setAttribute("aria-pressed", String(x === b));
    }
    renderResults();
    announce($("sim-meta").textContent);
  });
}
const search = $("sim-search");
function runSearch() {
  renderResults();
  announce($("sim-meta").textContent);
}
// An input method fires input on every keystroke of an unfinished word.
search.addEventListener("input", (e) => {
  if (!isComposing(e)) runSearch();
});
search.addEventListener("compositionend", runSearch);
$("sim-reset").addEventListener("click", () => {
  records = initialRecords();
  search.value = "";
  $("sim-verdict").dataset.state = "idle";
  verdict.reset();
  receipt.reset();
  runSearch();
});

prepareAnnouncements(document);
syncStaticAttrs(curLang());
renderResults();
