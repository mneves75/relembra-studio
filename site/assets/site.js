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

const COPY = {
  "pt-BR": {
    title: "Relembra Studio: segundo cérebro local-first para agentes de IA",
    desc: "Guia prático do Relembra Studio v0.9.0: transforme artigos, links, vídeos, repositórios GitHub e documentos vivos em um segundo cérebro local-first com 16 ferramentas MCP, firewall SPDX e purga verificável.",
    copied: "Copiado",
    copyFail: "Falha ao copiar",
    layers: {
      1: {
        t: "Camada 1: Evidência bruta e documentos vivos",
        s: "Guarda artigos web, PDFs/arXiv, vídeos com transcrição, repositórios GitHub e documentos versionados doc:* com motivo obrigatório (--why >= 12 caracteres).",
        g: "Proxy anti-SSRF, firewall SPDX fail-closed e cofre AES-256-GCM (0700)",
        c: "add, doc put/propose, kb_ingest, kb_doc, export/import-dir",
        st: "SQLite WAL (synchronous=FULL, secure_delete=ON) + snapshots cifrados",
      },
      2: {
        t: "Camada 2: Busca escopada, dossiês e matrizes",
        s: "Recupera trechos (spans) exatos com BM25 + trigram (e RRF híbrida opcional), mantendo rascunhos fora do índice e marcando dossiês como desatualizados via triggers SQL.",
        g: "Filtro de escopo e licença antes do ranking; dossiês auto-stale",
        c: "search, brief, kb_search, kb_brief, kb_zoom, kb_compare, kb_dossier",
        st: "span_fts + triggers relacionais de frescor e revisão imutável",
      },
      3: {
        t: "Camada 3: Memória curada no relembra",
        s: "Apenas o dono humano promove candidatos da pesquisa (trust: owner), fixa notas ou executa supersede; agentes podem gravar apenas note (trust: agent).",
        g: "Reserva única por promoção; membros/agentes só propõem candidatos",
        c: "wake, find, brief, note, retract, supersede, kb_promote_candidate",
        st: "Tabelas Layer 3 do relembra@1.0.0-beta.22 no mesmo arquivo SQLite",
      },
    },
    ownerLbl: "Dono",
    agentLbl: "Agente (research/ia)",
    meta: (n, who, d, s) => {
      const rec = n === 1 || n === "1" ? "1 registro visível" : `${n} registros visíveis`;
      const dr = d ? ` · ${d} ${d === 1 ? "rascunho com 0 spans fora" : "rascunhos com 0 spans fora"} da busca` : "";
      const hi = s ? ` · ${s} ${s === 1 ? "oculto" : "ocultos"} por isolamento de escopo` : "";
      return `${rec} como ${who}${dr}${hi}`;
    },
    emptyQ:
      "Nenhum trecho publicado corresponde à busca nesse escopo. Rascunhos (0 spans) não aparecem na pesquisa.",
    empty: "Nenhum artefato ativo visível neste escopo.",
    draftTag: "draft · 0 spans",
    liveTag: (n) => (n === 1 ? "live · 1 span" : `live · ${n} spans`),
    scopeLbl: "escopo",
    promoted: "promovido Camada 3",
    pubBtn: "Publicar rascunho",
    promoBtn: "Aprovar fato para Camada 3",
    promoDone: "Já promovido",
    purgeBtn: "Purgar em 4 etapas",
    verdictIdle: [
      "Pronto para testar",
      "Escolha um cenário acima ou preencha os campos para validar anti-SSRF, SPDX, --why e rascunhos.",
    ],
    receiptIdle: [
      "Recibo e ações do dono",
      "Use os botões de cada registro para publicar rascunhos, promover fatos à Camada 3 ou executar purga em 4 etapas.",
    ],
    whyShort: (n) => [
      "Bloqueado · motivo insuficiente (--why)",
      `Forneça pelo menos 12 caracteres explicando por que salvar (atual: ${n}).`,
    ],
    draftOnly: [
      "Bloqueado · rascunho exige doc:*",
      "No Studio, rascunhos (--draft) exigem o tipo Documento vivo (doc:*). Troque o tipo ou desmarque a opção.",
    ],
    docErr: {
      empty_or_long: "Caminho doc:* vazio ou acima de 240 caracteres.",
      slashes: "Caminho doc:* não pode iniciar, terminar ou conter barras duplas (/).",
      chars: "Caminho doc:* não aceita '\\' nem ':' após o prefixo.",
      segment: "Segmento proibido em doc:* (., .., .git ou vazio).",
    },
    docTitle: "Bloqueado · docPath inválido",
    ssrfTitle: "Bloqueado · Anti-SSRF",
    ssrfMsg: (code, d) =>
      code === "invalid_url"
        ? "URL inválida. Informe http:// ou https:// com host público."
        : code === "scheme"
          ? `Esquema bloqueado (${d}). Apenas http: e https: passam pelo proxy.`
          : code === "userinfo"
            ? "URL com userinfo (@) bloqueada pelo guarda anti-SSRF."
            : code === "internal_host"
              ? `Host interno bloqueado (${d}).`
              : code === "ipv6"
                ? "IPv6 literal recusado nesta simulação (loopback/ULA/NAT64 bloqueados no proxy)."
                : `IP bloqueado pelo resolveAndPinFetch: ${d}.`,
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
      "A promoção de fatos candidatos para a Camada 3 (trust: owner) exige token de dono. Agentes usam apenas note (trust: agent) ou propõem candidatos.",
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
    title: "Relembra Studio: local-first second brain for AI agents",
    desc: "Practical guide to Relembra Studio v0.9.0: turn articles, links, videos, GitHub repos, and living docs into a local-first second brain with 16 MCP tools, SPDX firewall, and verifiable purge.",
    copied: "Copied",
    copyFail: "Copy failed",
    layers: {
      1: {
        t: "Layer 1: Raw evidence and living docs",
        s: "Stores web articles, PDFs/arXiv, captioned videos, GitHub repos, and versioned doc:* files with a mandatory reason (--why >= 12 characters).",
        g: "Anti-SSRF proxy, fail-closed SPDX firewall, AES-256-GCM vault (0700)",
        c: "add, doc put/propose, kb_ingest, kb_doc, export/import-dir",
        st: "SQLite WAL (synchronous=FULL, secure_delete=ON) + encrypted snapshots",
      },
      2: {
        t: "Layer 2: Scoped search, dossiers, and matrices",
        s: "Retrieves exact spans with BM25 + trigram (and optional hybrid RRF), keeping drafts unindexed and flagging dossiers stale via SQL triggers.",
        g: "Scope & license filter before ranking; auto-stale dossiers",
        c: "search, brief, kb_search, kb_brief, kb_zoom, kb_compare, kb_dossier",
        st: "span_fts + relational freshness triggers & immutable revisions",
      },
      3: {
        t: "Layer 3: Curated memory in relembra",
        s: "Only the human owner promotes research candidates (trust: owner), pins notes, or runs supersede; agents can only write note (trust: agent).",
        g: "One reservation per promotion; members/agents can only propose",
        c: "wake, find, brief, note, retract, supersede, kb_promote_candidate",
        st: "relembra@1.0.0-beta.22 Layer 3 tables in the same SQLite file",
      },
    },
    ownerLbl: "Owner",
    agentLbl: "Agent (research/ia)",
    meta: (n, who, d, s) => {
      const rec = n === 1 || n === "1" ? "1 record visible" : `${n} records visible`;
      const dr = d ? ` · ${d} ${d === 1 ? "draft" : "drafts"} with 0 spans excluded from search` : "";
      const hi = s ? ` · ${s} hidden by scope isolation` : "";
      return `${rec} as ${who}${dr}${hi}`;
    },
    emptyQ:
      "No published span matches that query in this scope. Drafts (0 spans) stay invisible to search.",
    empty: "No active artifact visible in this scope.",
    draftTag: "draft · 0 spans",
    liveTag: (n) => (n === 1 ? "live · 1 span" : `live · ${n} spans`),
    scopeLbl: "scope",
    promoted: "promoted Layer 3",
    pubBtn: "Publish draft",
    promoBtn: "Promote fact to Layer 3",
    promoDone: "Already promoted",
    purgeBtn: "Purge in 4 stages",
    verdictIdle: [
      "Ready to test",
      "Pick a preset above or edit fields to test anti-SSRF, SPDX, --why, and drafts.",
    ],
    receiptIdle: [
      "Receipt & owner actions",
      "Use each record’s buttons to publish drafts, promote facts to Layer 3, or run 4-stage purge.",
    ],
    whyShort: (n) => [
      "Blocked · reason too short (--why)",
      `Provide at least 12 characters explaining why to save (current: ${n}).`,
    ],
    draftOnly: [
      "Blocked · drafts require doc:*",
      "In Studio, drafts (--draft) require the Living document (doc:*) type. Switch type or uncheck.",
    ],
    docErr: {
      empty_or_long: "doc:* path is empty or exceeds 240 characters.",
      slashes: "doc:* path cannot start, end, or contain double slashes (/).",
      chars: "doc:* path rejects '\\' and ':' after the prefix.",
      segment: "Forbidden segment in doc:* (., .., .git, or empty).",
    },
    docTitle: "Blocked · invalid docPath",
    ssrfTitle: "Blocked · Anti-SSRF",
    ssrfMsg: (code, d) =>
      code === "invalid_url"
        ? "Invalid URL. Provide http:// or https:// with a public host."
        : code === "scheme"
          ? `Blocked scheme (${d}). Only http: and https: pass the proxy.`
          : code === "userinfo"
            ? "URL with userinfo (@) blocked by the anti-SSRF guard."
            : code === "internal_host"
              ? `Internal host blocked (${d}).`
              : code === "ipv6"
                ? "Literal IPv6 rejected in this simulation (loopback/ULA/NAT64 blocked by proxy)."
                : `IP blocked by resolveAndPinFetch: ${d}.`,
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
      "Promoting candidate facts to Layer 3 (trust: owner) requires an owner token. Agents only call note (trust: agent) or propose candidates.",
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
  if (metaScheme) metaScheme.setAttribute("content", val ?? "light dark");
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    m.content =
      val === "dark" || (!val && m.media.includes("dark")) ? "#0b0d12" : "#f5f6f8";
  }
}

function syncStaticAttrs(lang) {
  const c = COPY[lang];
  const isPt = lang === "pt-BR";
  document.title = c.title;
  if (metaDesc) metaDesc.setAttribute("content", c.desc);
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
}

let activeLayer = "1";
let verdictFn = () => COPY[curLang()].verdictIdle;
let receiptFn = () => COPY[curLang()].receiptIdle;

function renderLayer() {
  const d = COPY[curLang()].layers[activeLayer];
  if (!d) return;
  for (const b of document.querySelectorAll("[data-layer]")) {
    b.setAttribute("aria-pressed", String(b.dataset.layer === activeLayer));
  }
  const set = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };
  set("layer-t", d.t);
  set("layer-s", d.s);
  set("layer-g", d.g);
  set("layer-c", d.c);
  set("layer-st", d.st);
}

function renderVerdict(state, fn) {
  if (fn) verdictFn = fn;
  const box = document.getElementById("sim-verdict");
  const [t, d] = verdictFn();
  if (box && state) box.setAttribute("data-state", state);
  const te = document.getElementById("sim-v-title");
  const de = document.getElementById("sim-v-detail");
  if (te) te.textContent = t;
  if (de) de.textContent = d;
}

function renderReceipt(fn) {
  if (fn) receiptFn = fn;
  const [t, b] = receiptFn();
  const te = document.getElementById("sim-r-title");
  const be = document.getElementById("sim-r-body");
  if (te) te.textContent = t;
  if (be) be.textContent = b;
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

const $ = (id) => document.getElementById(id);
const mk = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt !== undefined) n.textContent = txt;
  return n;
};

function renderResults() {
  const listEl = $("sim-results");
  const metaEl = $("sim-meta");
  if (!listEl || !metaEl) return;
  const lang = curLang();
  const c = COPY[lang];
  const nf = new Intl.NumberFormat(lang);
  const query = ($("sim-search")?.value || "").trim();
  const list = visibleSimRecords(records, principal, query, lang);
  const drafts = query
    ? records.filter((r) => r.status === "draft" && (principal === "owner" || r.scope === "research/ia"))
        .length
    : 0;
  const hidden =
    principal === "agent"
      ? records.filter((r) => r.status !== "purged" && r.scope !== "research/ia").length
      : 0;
  metaEl.textContent = c.meta(
    nf.format(list.length),
    principal === "owner" ? c.ownerLbl : c.agentLbl,
    drafts,
    hidden,
  );
  listEl.textContent = "";
  if (list.length === 0) {
    listEl.append(mk("li", "sim-empty", query ? c.emptyQ : c.empty));
    return;
  }
  for (const rec of list) {
    const li = mk("li", "sim-item");
    const head = mk("div", "sim-head");
    head.append(mk("span", "sim-title", lang === "en" ? rec.titleEn : rec.title));
    head.append(
      mk(
        "span",
        rec.status === "draft" ? "tag-warn" : "tag-ok",
        rec.status === "draft" ? c.draftTag : c.liveTag(rec.spans),
      ),
    );
    li.append(head);
    const meta = mk("div", "sim-line");
    meta.append(mk("span", "", `${rec.id} · rev ${rec.revision}`));
    meta.append(mk("span", "", `${c.scopeLbl}: ${rec.scope}`));
    meta.append(mk("span", "", `SPDX: ${rec.license} (${rec.tier})`));
    if (rec.promoted) meta.append(mk("span", "tag-ok", c.promoted));
    li.append(meta);
    li.append(mk("p", "note", lang === "en" ? rec.excerptEn : rec.excerpt));
    const acts = mk("div", "sim-acts");
    if (rec.status === "draft") {
      const b = mk("button", "btn btn-prim", c.pubBtn);
      b.type = "button";
      b.addEventListener("click", () => {
        if (applyOwnerAction(rec, "publish", principal) === "denied") {
          renderReceipt(() => COPY[curLang()].deniedPub);
          return;
        }
        renderReceipt(() => COPY[curLang()].pubOk(rec.id, rec.revision, rec.spans));
        renderResults();
      });
      acts.append(b);
    } else {
      const b = mk("button", "btn", rec.promoted ? c.promoDone : c.promoBtn);
      b.type = "button";
      b.disabled = rec.promoted;
      b.addEventListener("click", () => {
        if (applyOwnerAction(rec, "promote", principal) === "denied") {
          renderReceipt(() => COPY[curLang()].deniedPromo);
          return;
        }
        const txt = (curLang() === "en" ? rec.excerptEn : rec.excerpt).slice(0, 140);
        renderReceipt(() => COPY[curLang()].promoOk(rec.id, rec.scope, txt));
        renderResults();
      });
      acts.append(b);
    }
    const pBtn = mk("button", "btn btn-danger", c.purgeBtn);
    pBtn.type = "button";
    pBtn.addEventListener("click", () => {
      if (applyOwnerAction(rec, "purge", principal) === "denied") {
        renderReceipt(() => COPY[curLang()].deniedPurge);
        return;
      }
      const tok = hexReceipt(`${rec.id}:${rec.revision}:${rec.scope}`);
      renderReceipt(() => COPY[curLang()].purgeOk(rec.id, tok));
      renderResults();
    });
    acts.append(pBtn);
    li.append(acts);
    listEl.append(li);
  }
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
  renderLayer();
  renderVerdict();
  renderReceipt();
  renderResults();
}

for (const b of document.querySelectorAll("[data-set-lang]")) {
  b.addEventListener("click", () => setLanguage(b.dataset.setLang));
}

const themeBtn = $("theme-toggle");
if (themeBtn) {
  themeBtn.addEventListener("click", () => {
    const raw = getStored(THEME_KEY);
    const stored = raw === "light" || raw === "dark" ? raw : null;
    const res = toggleTheme(stored, darkQuery.matches ? "dark" : "light");
    setStored(THEME_KEY, res.storedTheme);
    applyTheme(res.storedTheme);
  });
}

window.addEventListener("storage", (e) => {
  if (e.key === THEME_KEY) {
    applyTheme(e.newValue === "light" || e.newValue === "dark" ? e.newValue : null);
  } else if (e.key === LANG_KEY) {
    setLanguage(e.newValue, false);
  }
});

// Invoker Commands (--copy, --toggle-all) with single-path fallback
const copyTimers = new WeakMap();
let lastSay = "";
function reportCopy(btn, ok) {
  const tip = btn.nextElementSibling;
  if (!tip) return;
  clearTimeout(copyTimers.get(btn));
  btn.removeAttribute("data-copied");
  btn.removeAttribute("data-failed");
  let msg = ok ? COPY[curLang()].copied : COPY[curLang()].copyFail;
  if (msg === lastSay) msg += "\u00A0";
  lastSay = msg;
  tip.textContent = "";
  void btn.offsetWidth;
  btn.setAttribute(ok ? "data-copied" : "data-failed", "");
  requestAnimationFrame(() => {
    tip.textContent = msg;
  });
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

// Mobile nav disclosure
const mobileNav = $("mobile-nav");
if (mobileNav instanceof HTMLDetailsElement) {
  mobileNav.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a")) mobileNav.open = false;
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && mobileNav.open) {
      mobileNav.open = false;
      mobileNav.querySelector("summary")?.focus();
    }
  });
}

// Layers
for (const b of document.querySelectorAll("[data-layer]")) {
  b.addEventListener("click", () => {
    activeLayer = b.dataset.layer || "1";
    renderLayer();
  });
}

// Tabs
const tablist = $("workflow-tablist");
const tabs = tablist ? [...tablist.querySelectorAll('[role="tab"]')] : [];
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
    const i = tabs.indexOf(t);
    const n =
      e.key === "ArrowRight"
        ? (i + 1) % tabs.length
        : e.key === "ArrowLeft"
          ? (i - 1 + tabs.length) % tabs.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : -1;
    if (n >= 0) {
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
    if (res.reason === "why_short") return renderVerdict("blocked", () => COPY[curLang()].whyShort(res.detail));
    if (res.reason === "draft_requires_doc") return renderVerdict("blocked", () => COPY[curLang()].draftOnly);
    if (res.reason === "doc_path") {
      return renderVerdict("blocked", () => [COPY[curLang()].docTitle, COPY[curLang()].docErr[res.detail]]);
    }
    if (res.reason === "ssrf") {
      const i = res.detail.indexOf(":");
      const code = res.detail.slice(0, i);
      const det = res.detail.slice(i + 1);
      return renderVerdict("blocked", () => [COPY[curLang()].ssrfTitle, COPY[curLang()].ssrfMsg(code, det)]);
    }
    const [lic, tier] = res.detail.split(":");
    return renderVerdict("blocked", () => COPY[curLang()].spdxMsg(lic, tier));
  }
  nextSeq += 1;
  records.unshift(res.record);
  renderVerdict(res.state, () =>
    res.state === "draft"
      ? COPY[curLang()].capDraft(res.record.id)
      : COPY[curLang()].capOk(res.record.id, res.record.scope, res.record.license),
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
    $("sim-why").value = COPY[curLang()].presets[k];
    $("sim-as-draft").checked = p.draft;
    runSimSubmit();
  });
}
$("sim-form")?.addEventListener("submit", (e) => {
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
  });
}
$("sim-search")?.addEventListener("input", renderResults);
$("sim-reset")?.addEventListener("click", () => {
  records = initialRecords();
  if ($("sim-search")) $("sim-search").value = "";
  renderVerdict("idle", () => COPY[curLang()].verdictIdle);
  renderReceipt(() => COPY[curLang()].receiptIdle);
  renderResults();
});

syncStaticAttrs(curLang());
renderLayer();
renderVerdict("idle");
renderReceipt();
renderResults();
