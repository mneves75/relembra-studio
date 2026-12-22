import {
  announce,
  bindLayer,
  isComposing,
  matchesShortcut,
  prepareAnnouncements,
} from "@ui-sdk/core";
import {
  chip,
  el,
  emptyState,
  JOB_STATE,
  makeButton,
  modalityLabel,
  setCount,
  setFieldError,
  setText,
  shortDate,
  skeleton,
} from "./dom.js";
import { startLiveStream } from "./live-stream.js";
import { handoffTokenFromHash, isLoopbackHost, isTokenAllowedOnHost } from "./session-handoff.js";
import { loadSnapshot } from "./snapshot.js";

const STORAGE_THEME_KEY = "studio-theme";
const STORAGE_TOKEN_KEY = "studio-bearer-token";

let sessionEpoch = 0;
let sessionAbortController = new AbortController();
let currentPrincipal = null;

function bumpSessionEpoch() {
  sessionEpoch += 1;
  sessionAbortController.abort();
  sessionAbortController = new AbortController();
  return sessionEpoch;
}

function isSessionCurrent(epoch) {
  return epoch === sessionEpoch && Boolean(getToken());
}

function getToken() {
  try {
    const stored = sessionStorage.getItem(STORAGE_TOKEN_KEY) || "";
    // Every request reads the bearer here, so a non-member token never leaves this tab off loopback.
    return isTokenAllowedOnHost(stored, window.location.hostname) ? stored : "";
  } catch {
    return "";
  }
}

function setToken(tok) {
  const normalized = typeof tok === "string" ? tok.trim() : "";
  try {
    if (normalized) sessionStorage.setItem(STORAGE_TOKEN_KEY, normalized);
    else sessionStorage.removeItem(STORAGE_TOKEN_KEY);
  } catch {
    // Storage can be denied; the session then lasts only while the token is re-entered.
  }
  bumpSessionEpoch();
}

// Loopback launch hands the token in #token=<tok>; strip it from the URL immediately.
// Off loopback the fragment is dropped without being adopted (see session-handoff.js).
function consumeTokenFromHash() {
  const handoff = handoffTokenFromHash(window.location.hash, window.location.hostname);
  if (!handoff.present) {
    return { found: false, refused: false, hasToken: Boolean(getToken()) };
  }
  const cleanUrl = new URL(window.location.href);
  cleanUrl.hash = "";
  window.history.replaceState(null, "", cleanUrl.href);
  if (handoff.token === null) {
    return { found: true, refused: true, hasToken: Boolean(getToken()) };
  }
  setToken(handoff.token);
  return { found: true, refused: false, hasToken: Boolean(getToken()) };
}

const initialHandoff = consumeTokenFromHash();

// On the company address the form only takes member tokens; say so before anyone pastes one.
if (!isLoopbackHost(window.location.hostname)) {
  document
    .getElementById("bearer-token-input")
    ?.setAttribute("placeholder", "rsm_… (token de membro)");
}

const liveStatus = document.getElementById("live-status");
const sseIndicator = document.getElementById("sse-indicator");
prepareAnnouncements(document);

function announceStatus(msg, tone = "info") {
  if (!liveStatus) return;
  liveStatus.textContent = msg;
  liveStatus.dataset.tone = tone;
  if (msg) announce(msg, { priority: tone === "error" ? "assertive" : "polite" });
}

document.addEventListener("input", () => announceStatus(""));
document.addEventListener("pointerdown", (event) => {
  if (event.target !== liveStatus) announceStatus("");
});

async function apiFetch(path, options) {
  return (await requestJson(path, options)).body;
}

async function requestJson(path, options = {}) {
  const token = getToken();
  if (!token) {
    throw new Error("Sem token. Conecte-se primeiro.");
  }
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, {
    ...options,
    headers,
    signal: options.signal ?? sessionAbortController.signal,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { message: text };
  }
  if (!res.ok) {
    throw new Error((parsed && (parsed.message || parsed.error)) || `HTTP ${res.status}`);
  }
  return { body: parsed, seq: Number(res.headers.get("X-Event-Seq")) };
}

// ---------------------------------------------------------------- Roles
function isOwner() {
  return currentPrincipal?.actorKind === "human" && currentPrincipal?.trustCeiling === "owner";
}

function canWrite(scope) {
  return Array.isArray(currentPrincipal?.writable) && currentPrincipal.writable.includes(scope);
}

function canOwn(scope) {
  return Array.isArray(currentPrincipal?.owned) && currentPrincipal.owned.includes(scope);
}

function roleOf(me) {
  if (!me) return "none";
  if (me.actorKind === "human" && me.trustCeiling === "owner") return "owner";
  if (typeof me.id === "string" && me.id.startsWith("member:")) return "member";
  return "agent";
}

const ROLE_LABEL = { owner: "Dono do Studio", member: "Membro da empresa", agent: "Agente MCP" };

// ---------------------------------------------------------------- Theme
const themeButtons = [...document.querySelectorAll("[data-theme-choice]")];
const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');

function readStoredTheme() {
  try {
    return localStorage.getItem(STORAGE_THEME_KEY) || "system";
  } catch {
    return "system";
  }
}

function applyTheme(choice) {
  const valid = choice === "light" || choice === "dark" ? choice : "system";
  try {
    if (valid === "system") localStorage.removeItem(STORAGE_THEME_KEY);
    else localStorage.setItem(STORAGE_THEME_KEY, valid);
  } catch {
    // Theme still applies for this page view.
  }
  colorSchemeMeta?.setAttribute("content", valid === "system" ? "light dark" : valid);
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    m.content =
      valid === "dark" || (valid === "system" && m.media.includes("dark")) ? "#0b0d12" : "#f5f6f8";
  }
  for (const btn of themeButtons) {
    btn.setAttribute("aria-pressed", btn.dataset.themeChoice === valid ? "true" : "false");
  }
}

applyTheme(readStoredTheme());
for (const btn of themeButtons) {
  btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice || "system"));
}
window.addEventListener("storage", (ev) => {
  if (ev.key === STORAGE_THEME_KEY) applyTheme(ev.newValue || "system");
  else if (ev.key === "studio-lang") setLang(ev.newValue || "pt-BR", false);
});

const langBtns = [...document.querySelectorAll("[data-lang-choice]")];
let applyEnMod = null;
async function setLang(choice, persist = true) {
  const lang = choice === "en" ? "en" : "pt-BR";
  if (persist) {
    try {
      localStorage.setItem("studio-lang", lang);
    } catch {}
  }
  for (const b of langBtns) {
    b.setAttribute("aria-pressed", b.dataset.langChoice === lang ? "true" : "false");
  }
  try {
    if (lang === "en" || applyEnMod) {
      applyEnMod ??= (await import("/i18n-en.js")).applyConsoleLang;
      applyEnMod(lang);
    }
  } finally {
    delete document.documentElement.dataset.translating;
  }
}
for (const b of langBtns) {
  b.addEventListener("click", () => setLang(b.dataset.langChoice || "pt-BR"));
}
if (document.documentElement.lang === "en") setLang("en", false);

// ---------------------------------------------------------------- Navigation
const sidebar = document.getElementById("sidebar");
const navToggle = document.getElementById("nav-toggle");
const tabs = [...document.querySelectorAll('[role="tab"]')];
const panels = [...document.querySelectorAll('[role="tabpanel"]')];
let cleanupNavLayer = null;

function setNavOpen(open) {
  sidebar?.setAttribute("data-open", open ? "true" : "false");
  navToggle?.setAttribute("aria-expanded", open ? "true" : "false");
  if (open && sidebar && !cleanupNavLayer) {
    cleanupNavLayer = bindLayer(sidebar, {
      contains: (target) => Boolean(navToggle?.contains(target)),
      onDismiss: (reason) => {
        if (reason === "escape-key") navToggle?.focus();
        setNavOpen(false);
      },
    });
  } else if (!open && cleanupNavLayer) {
    cleanupNavLayer();
    cleanupNavLayer = null;
  }
}

navToggle?.addEventListener("click", () => {
  setNavOpen(navToggle.getAttribute("aria-expanded") !== "true");
});

function visibleTabs() {
  return tabs.filter((t) => !t.hidden);
}

function activateTab(tab, { keepMenu = false } = {}) {
  const targetId = tab.getAttribute("aria-controls");
  // A status line describes the area it came from; it must not follow the person to another one.
  if (tab.getAttribute("aria-selected") !== "true") announceStatus("");
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute("aria-selected", selected ? "true" : "false");
    t.tabIndex = selected ? 0 : -1;
  }
  for (const p of panels) {
    if (p.id === targetId) p.removeAttribute("hidden");
    else p.setAttribute("hidden", "until-found");
  }
  if (!keepMenu) {
    if (navToggle.getAttribute("aria-expanded") === "true")
      navToggle.focus({ preventScroll: true });
    setNavOpen(false);
  }
  void refreshVisible(false, knownSeq);
}

for (const tab of tabs) {
  tab.addEventListener("click", () => activateTab(tab));
  tab.addEventListener("keydown", (ev) => {
    if (isComposing(ev)) return;
    const list = visibleTabs();
    const idx = list.indexOf(tab);
    let next = -1;
    if (ev.key === "ArrowDown" || ev.key === "ArrowRight") next = (idx + 1) % list.length;
    else if (ev.key === "ArrowUp" || ev.key === "ArrowLeft")
      next = (idx - 1 + list.length) % list.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = list.length - 1;
    if (next !== -1 && list[next]) {
      ev.preventDefault();
      list[next].focus();
      activateTab(list[next], { keepMenu: true });
    }
  });
}

for (const panel of panels) {
  panel.addEventListener("beforematch", () => {
    const matchingTab = tabs.find((t) => t.getAttribute("aria-controls") === panel.id);
    if (matchingTab) activateTab(matchingTab);
  });
}

function goTo(tabId) {
  const tab = document.getElementById(tabId);
  if (tab && !tab.hidden) activateTab(tab);
}

for (const btn of document.querySelectorAll("[data-goto]")) {
  btn.addEventListener("click", () => goTo(btn.dataset.goto || "tab-overview"));
}

function focusSearch() {
  if (!getToken()) return;
  goTo("tab-search");
  document.getElementById("search-query")?.focus();
}

document.getElementById("btn-search-shortcut")?.addEventListener("click", focusSearch);
document.getElementById("btn-capture-shortcut")?.addEventListener("click", () => {
  goTo("tab-inbox");
  document.getElementById("ingest-url")?.focus();
});

document.addEventListener("keydown", (ev) => {
  if (isComposing(ev)) return;
  if (!matchesShortcut(ev, "/")) return;
  const target = ev.target;
  if (
    target instanceof HTMLElement &&
    target.closest("input, textarea, select, [contenteditable]")
  ) {
    return;
  }
  if (document.querySelector("dialog[open]")) return;
  ev.preventDefault();
  focusSearch();
});

const todayChip = document.getElementById("today-chip");
if (todayChip) {
  todayChip.textContent = new Intl.DateTimeFormat("pt-BR", {
    weekday: "short",
    day: "2-digit",
    month: "short",
  }).format(new Date());
}

// ---------------------------------------------------------------- Safe DOM builders
async function runAction(errPrefix, work) {
  const epoch = sessionEpoch;
  try {
    await work(epoch);
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`${errPrefix}: ${err.message}`, "error");
  }
}

// ---------------------------------------------------------------- Panels, on demand
let panelsLoading = null;
let panelsApi = null;

function loadPanels() {
  panelsLoading ??= import("/panels.js").then(
    ({ connectPanels }) => {
      panelsApi = connectPanels({
        announceStatus,
        apiFetch,
        canOwn,
        canWrite,
        epoch: () => sessionEpoch,
        getSignal: () => sessionAbortController.signal,
        getToken,
        holdLiveRefresh,
        isOwner,
        isSessionCurrent,
        get principalId() {
          return currentPrincipal?.id;
        },
        refreshFacts: (epoch) => refreshResource(loadFacts, epoch),
        refreshVisible,
        runAction,
      });
      return panelsApi;
    },
    (err) => {
      // A failed download must not disable the panels until the next page load.
      panelsLoading = null;
      throw err;
    },
  );
  return panelsLoading;
}

const lazyLoader = (name) => async (read) => (await loadPanels())[name](read);
const loadFacts = lazyLoader("loadFacts");

function openZoom(query) {
  return runAction("Não foi possível abrir a evidência", async () =>
    (await loadPanels()).openZoom(query),
  );
}

// The listeners live here so a form sent before the module arrives never submits natively.
for (const [formId, action] of [
  ["ingest-form", "submitCapture"],
  ["search-form", "submitSearch"],
]) {
  const form = document.getElementById(formId);
  form?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    // Not every submit names its button, and the button carries the busy mark.
    const button = form.querySelector("button[type=submit]");
    void runAction("Não foi possível enviar", async () => (await loadPanels())[action](button));
  });
}
document.getElementById("btn-run-eval")?.addEventListener("click", (ev) => {
  const btn = ev.currentTarget;
  void runAction("A avaliação falhou", async () => (await loadPanels()).runEvaluation(btn));
});

// ---------------------------------------------------------------- Visão geral
function greeting() {
  const h = new Date().getHours();
  if (h < 5) return "Boa noite";
  if (h < 12) return "Bom dia";
  if (h < 18) return "Boa tarde";
  return "Boa noite";
}

function displayName(me) {
  if (me?.displayName) return me.displayName;
  if (roleOf(me) === "owner") return "";
  return ROLE_LABEL[roleOf(me)] || "";
}

function renderFocus({ proposed, openDrafts = 0, draft, active, failed, job, fact, total }) {
  const body = document.getElementById("focus-body");
  if (!body) return;
  const nodes = [];
  const actions = el("div", "actions-row");

  if (isOwner() && proposed > 0) {
    const f = fact;
    nodes.push(
      el("div", "focus-figure", proposed),
      el(
        "span",
        "focus-tag",
        proposed === 1 ? "fato aguarda sua decisão" : "fatos aguardam sua decisão",
      ),
      el(
        "p",
        "focus-title",
        f.objectText.length > 140 ? `${f.objectText.slice(0, 140)}…` : f.objectText,
      ),
      el("p", "focus-sub", f.scope),
    );
    actions.append(makeButton("Revisar fatos", "btn-primary", async () => goTo("tab-promotion")));
  } else if (isOwner() && openDrafts > 0 && draft) {
    nodes.push(
      el("div", "focus-figure", openDrafts),
      el(
        "span",
        "focus-tag",
        openDrafts === 1 ? "rascunho aguarda revisão" : "rascunhos aguardam revisão",
      ),
      el("p", "focus-title", draft.path || draft.title),
      el("p", "focus-sub", draft.scope),
    );
    actions.append(
      makeButton("Revisar diff", "btn-primary", () =>
        openZoom({ artifactId: draft.artifactId, draftItemId: draft.itemId }),
      ),
    );
  } else if (failed > 0) {
    const j = job;
    nodes.push(
      el("div", "focus-figure", failed),
      el("span", "focus-tag", failed === 1 ? "captura falhou" : "capturas falharam"),
      el("p", "focus-title", j.submittedUrl || modalityLabel(j.modality)),
      el("p", "focus-sub", j.errorCode || j.errorDetail || j.scope),
    );
    actions.append(makeButton("Ver fila", "btn-primary", async () => goTo("tab-inbox")));
  } else if (active > 0) {
    const j = job;
    nodes.push(
      el("div", "focus-figure", active),
      el("span", "focus-tag", active === 1 ? "captura em andamento" : "capturas em andamento"),
      el("p", "focus-title", j.submittedUrl || modalityLabel(j.modality)),
      el("p", "focus-sub", `${JOB_STATE[j.state]?.[0] ?? j.state} · ${j.progressPct}%`),
    );
    actions.append(makeButton("Acompanhar", "btn-primary", async () => goTo("tab-inbox")));
  } else {
    const tag = el("span", "focus-tag is-calm", "nada pendente");
    nodes.push(
      el("div", "focus-figure", 0),
      tag,
      el(
        "p",
        "focus-title",
        (currentPrincipal?.writable ?? []).length > 0
          ? total
            ? "Acervo em dia. Pesquise antes de capturar de novo."
            : "Comece capturando a primeira referência."
          : total
            ? "Acervo em dia. Pesquise antes de perguntar ao time."
            : "Ainda não há nada nos escopos que você lê.",
      ),
    );
    actions.append(makeButton("Pesquisar", "btn-primary", async () => focusSearch()));
    if ((currentPrincipal?.writable ?? []).length > 0) {
      actions.append(
        makeButton("Capturar", "btn-secondary", async () => {
          goTo("tab-inbox");
          document.getElementById("ingest-url")?.focus();
        }),
      );
    }
  }
  nodes.push(actions);
  body.replaceChildren(...nodes);
}

async function loadOverview(read) {
  const epoch = sessionEpoch;
  const summary = await read("/api/overview");
  if (!isSessionCurrent(epoch)) return;
  const { total, stale, recent: arts, active, failed, proposed, stats } = summary;
  // A visible detail panel owns its badge while its own refresh is in flight.
  if (document.getElementById("panel-inbox").hidden) setCount("nav-count-jobs", active);
  if (document.getElementById("panel-promotion").hidden)
    setCount("nav-count-facts", isOwner() ? proposed : 0);
  if (document.getElementById("panel-overview").hidden) return;
  const name = displayName(currentPrincipal);
  setText("overview-greeting", name ? `${greeting()}, ${name.split(" ")[0]}` : greeting());

  setText("stat-artifacts", total >= 100 ? "100+" : String(total));
  const artSub = document.getElementById("stat-artifacts-sub");
  if (artSub) {
    artSub.textContent = stale
      ? `${stale} precisam revalidar`
      : total
        ? "todos atualizados"
        : "acervo vazio";
    artSub.classList.toggle("is-alert", stale > 0);
  }

  setText("stat-jobs", String(active));
  const jobSub = document.getElementById("stat-jobs-sub");
  if (jobSub) {
    jobSub.textContent = failed ? `${failed} falharam` : "em andamento";
    jobSub.classList.toggle("is-alert", failed > 0);
  }

  setText("stat-facts", String(proposed));
  const factSub = document.getElementById("stat-facts-sub");
  if (factSub) {
    factSub.textContent = isOwner()
      ? proposed
        ? "aguardam sua decisão"
        : "nada a decidir"
      : "propostos nos seus escopos";
    factSub.classList.toggle("is-alert", isOwner() && proposed > 0);
  }

  setText("stat-memories", stats ? String(stats.liveMemories) : "–");
  setText(
    "stat-memories-sub",
    stats
      ? `em ${stats.scopesCount} ${stats.scopesCount === 1 ? "escopo" : "escopos"}`
      : "indisponível",
  );

  const recent = document.getElementById("overview-recent");
  if (recent) {
    const rows = arts.map((a) => {
      const row = el("div", "row-item");
      const main = el("div", "row-main");
      main.append(
        el("span", "row-title", a.title),
        el("span", "row-sub", `${modalityLabel(a.modality)} · ${a.scope}`),
      );
      const open = makeButton("Abrir", "btn-secondary", () => openZoom({ artifactId: a.id }));
      row.append(el("span", "row-date", shortDate(a.firstIngestedAt)), main, open);
      return row;
    });
    recent.replaceChildren(
      ...(rows.length ? rows : [emptyState("Nada capturado ainda", "Use Capturar no topo.")]),
    );
  }

  const scopesBox = document.getElementById("overview-scopes");
  if (scopesBox) {
    const counts = new Map((stats?.scopes ?? []).map((s) => [s.scope, s.count]));
    const readable = currentPrincipal.readable ?? [];
    const rows = readable.map((scope) => {
      const row = el("div", "row-item");
      const main = el("div", "row-main");
      const n = counts.get(scope) ?? 0;
      main.append(
        el("span", "row-title", scope),
        el("span", "row-sub", `${n} ${n === 1 ? "memória" : "memórias"}`),
      );
      row.append(
        main,
        chip(
          canOwn(scope) ? "Dono" : canWrite(scope) ? "Escrita" : "Leitura",
          canOwn(scope) ? "ok" : "quiet",
        ),
      );
      return row;
    });
    scopesBox.replaceChildren(
      ...(rows.length
        ? rows
        : [emptyState("Nenhum escopo concedido", "Peça acesso a quem administra o Studio.")]),
    );
  }

  renderFocus(summary);
}

// ---------------------------------------------------------------- Session
function syncScopeOptions(me) {
  const select = document.getElementById("search-scope");
  if (select) {
    const prev = select.value;
    const firstOpt = el("option", "", "Todos os escopos");
    firstOpt.value = "";
    const readable = Array.isArray(me?.readable) ? me.readable : [];
    const opts = [firstOpt];
    for (const s of readable) {
      const opt = el("option", "", s);
      opt.value = s;
      opts.push(opt);
    }
    select.replaceChildren(...opts);
    if (prev && readable.includes(prev)) select.value = prev;
  }

  const writable = Array.isArray(me?.writable) ? me.writable : [];
  const ingestScope = document.getElementById("ingest-scope");
  if (ingestScope) {
    const prev = ingestScope.value;
    ingestScope.replaceChildren(
      ...writable.map((s) => {
        const opt = el("option", "", s);
        opt.value = s;
        return opt;
      }),
    );
    if (prev && writable.includes(prev)) ingestScope.value = prev;
  }
  const canCapture = writable.length > 0;
  const form = document.getElementById("ingest-form");
  if (form) form.hidden = !canCapture;
  const readonlyNote = document.getElementById("capture-readonly");
  if (readonlyNote) readonlyNote.hidden = canCapture || !me;
  const captureBtn = document.getElementById("btn-capture-shortcut");
  if (captureBtn) captureBtn.hidden = !canCapture;
}

function applySession(me) {
  delete document.documentElement.dataset.restoring;
  const role = roleOf(me);
  document.body.dataset.session = me ? "online" : "offline";
  document.body.dataset.role = role;
  const card = document.getElementById("session-card");
  if (card) card.hidden = !me;
  if (me) {
    const name = me.displayName || (role === "owner" ? "Dono" : me.id);
    setText("session-name", name);
    setText("session-role", ROLE_LABEL[role] || "");
    const grapheme = (s) =>
      Intl.Segmenter
        ? ([...new Intl.Segmenter("pt-BR", { granularity: "grapheme" }).segment(s)][0]?.segment ??
          "")
        : (Array.from(s)[0] ?? "");
    const initials = name
      .split(/[\s@._:-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => grapheme(w).toUpperCase())
      .join("");
    setText("session-avatar", initials || "?");
    setText(
      "brand-sub",
      role === "owner"
        ? "Console do dono"
        : role === "member"
          ? "Cérebro da empresa"
          : "Acesso de agente",
    );
  } else {
    setText("brand-sub", "Segundo cérebro local");
  }
}

function showLoading() {
  for (const id of ["search-results-list", "relembra-results-list"]) {
    document.getElementById(id)?.replaceChildren();
  }
  for (const id of ["dossiers-list", "matrices-list", "facts-list"]) {
    document.getElementById(id)?.replaceChildren(skeleton(), skeleton());
  }
  for (const id of ["overview-recent", "overview-scopes"]) {
    document.getElementById(id)?.replaceChildren(skeleton());
  }
}

const panelLoaders = {
  "panel-overview": [loadOverview],
  "panel-inbox": [lazyLoader("loadInbox")],
  "panel-search": [],
  "panel-dossiers": [lazyLoader("loadDossiersAndMatrices")],
  "panel-promotion": [loadFacts, lazyLoader("loadWake")],
  "panel-governance": [lazyLoader("loadGovernance")],
  "panel-eval": [lazyLoader("loadEvalAndCemetery")],
};

// A write during a read needs a trailing snapshot. More events can share that snapshot.
const refreshing = new Map();
const coveredThrough = new Map();

// The overview request leaves together with /api/me; the first overview render takes its response.
let earlyOverview = null;

function readSnapshot(path) {
  const early = path === "/api/overview" ? earlyOverview : null;
  if (!early) return requestJson(path);
  earlyOverview = null;
  return early;
}

async function refreshResource(load, epoch) {
  const pending = refreshing.get(load);
  if (pending) {
    pending.dirty = true;
    return pending.done;
  }
  const state = { dirty: false };
  refreshing.set(load, state);
  state.done = (async () => {
    try {
      do {
        state.dirty = false;
        try {
          const seq = await loadSnapshot(load, readSnapshot);
          if (isSessionCurrent(epoch)) coveredThrough.set(load, seq);
        } catch (err) {
          // A queued refresh supersedes this failed snapshot.
          if (!state.dirty) throw err;
        }
      } while (state.dirty && isSessionCurrent(epoch));
    } finally {
      if (refreshing.get(load) === state) refreshing.delete(load);
    }
  })();
  return state.done;
}

async function refreshVisible(updateBadges = false, seq = Infinity) {
  if (!currentPrincipal) return;
  const epoch = sessionEpoch;
  const panel = panels.find((p) => !p.hidden);
  if (!panel) return;
  const loaders = new Set(panelLoaders[panel.id]);
  if (updateBadges) loaders.add(loadOverview);
  const results = await Promise.allSettled(
    [...loaders]
      .filter((load) => (coveredThrough.get(load) ?? 0) < seq)
      .map((load) => refreshResource(load, epoch)),
  );
  if (!isSessionCurrent(epoch)) return;
  const failed = results.filter((r) => r.status === "rejected");
  if (!panel.hidden && failed.length > 0) {
    announceStatus(
      `Parte dos dados não carregou: ${failed[0].reason?.message ?? "erro desconhecido"}`,
      "error",
    );
  }
}

async function connectSession() {
  const epoch = sessionEpoch;
  if (!getToken()) return;
  earlyOverview = requestJson("/api/overview");
  // Its failure is reported by the render that takes it, or by /api/me below.
  earlyOverview.catch(() => {});
  // Events that arrive before the first render wait for it, then reload only what it missed.
  const releaseLiveRefresh = holdLiveRefresh();
  openLiveStream(epoch);
  const me = await apiFetch("/api/me");
  if (!isSessionCurrent(epoch)) return;
  currentPrincipal = me;
  applySession(me);
  syncScopeOptions(me);
  showLoading();
  const tokInput = document.getElementById("bearer-token-input");
  if (tokInput) tokInput.value = "";
  announceStatus("");
  await refreshVisible(true);
  releaseLiveRefresh();
  // Ready before the first click, but only after the overview has the connection to itself.
  setTimeout(() => void loadPanels().catch(() => {}), 1_000);
}

/** Return to the sign-in form because the server no longer accepts this token. */
function endSession(message) {
  setToken("");
  clearProtectedViews();
  announceStatus(message, "error");
}

function startStoredSession() {
  const epoch = sessionEpoch;
  void connectSession().catch((err) => {
    if (epoch === sessionEpoch) endSession(`Token inválido ou expirado: ${err.message}`);
  });
}

// ---------------------------------------------------------------- Live updates
const STREAM_LABEL = { live: "Ao vivo", waiting: "Sem sinal", refused: "Sem sinal" };
let liveStream = null;
let refreshTimer = 0;
let pendingSeq = 0;
let refreshHeld = false;
/** Last event number heard. While the stream is down, no reading counts as current. */
let knownSeq = Infinity;

function showStreamState(state) {
  // A reconnection attempt keeps the last label instead of flickering between two.
  if (!sseIndicator || state === "connecting") return;
  sseIndicator.textContent = STREAM_LABEL[state] ?? "Offline";
  sseIndicator.dataset.state = state === "live" ? "online" : "offline";
}

function scheduleRefresh(seq) {
  pendingSeq = Math.max(pendingSeq, seq);
  // Later events join the running wait. Restarting it would starve the page during a long import.
  if (refreshHeld || refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = 0;
    void refreshVisible(true, pendingSeq);
    pendingSeq = 0;
  }, 250);
}

function cancelRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = 0;
}

/** The first render and a capture load the view themselves, so events wait. Returns the release. */
function holdLiveRefresh() {
  const epoch = sessionEpoch;
  refreshHeld = true;
  cancelRefresh();
  return () => {
    if (!isSessionCurrent(epoch)) return;
    refreshHeld = false;
    if (pendingSeq > 0) scheduleRefresh(pendingSeq);
  };
}

function openLiveStream(epoch) {
  liveStream?.close();
  liveStream = startLiveStream({
    open: (signal) =>
      fetch("/api/events?view=signals", {
        headers: { Authorization: `Bearer ${getToken()}` },
        signal,
      }),
    onState(state) {
      showStreamState(state);
      if (state !== "live") knownSeq = Infinity;
      // Before /api/me answers, connectSession reports the refusal.
      if (state === "refused" && currentPrincipal && isSessionCurrent(epoch))
        endSession("Sessão encerrada: o token expirou ou foi revogado.");
    },
    onProgress(seq) {
      knownSeq = seq;
      scheduleRefresh(seq);
    },
  });
}

window.addEventListener("online", () => liveStream?.retryNow());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) liveStream?.retryNow();
});

function clearProtectedViews() {
  refreshing.clear();
  currentPrincipal = null;
  bumpSessionEpoch();
  cancelRefresh();
  coveredThrough.clear();
  earlyOverview = null;
  pendingSeq = 0;
  knownSeq = Infinity;
  refreshHeld = false;
  liveStream?.close();
  liveStream = null;
  showStreamState("offline");
  for (const id of [
    "jobs-tbody",
    "artifacts-tbody",
    "drafts-tbody",
    "search-results-list",
    "relembra-results-list",
    "dossiers-list",
    "matrices-list",
    "facts-list",
    "policies-tbody",
    "audit-tbody",
    "eval-runs-tbody",
    "cemetery-tbody",
    "overview-recent",
    "overview-scopes",
    "focus-body",
  ]) {
    document.getElementById(id)?.replaceChildren();
  }
  syncScopeOptions(null);
  applySession(null);
  setText("overview-greeting", "");
  for (const stat of document.querySelectorAll(".stat-value")) stat.textContent = "–";
  for (const sub of document.querySelectorAll(".stat-sub")) sub.textContent = "";
  setCount("nav-count-jobs", 0);
  setCount("nav-count-facts", 0);
  for (const id of ["drafts-count", "search-count", "memory-count"]) setCount(id, 0);
  panelsApi?.reset();
  const wakeBox = document.getElementById("wake-output");
  if (wakeBox) wakeBox.textContent = "";
  const tokInput = document.getElementById("bearer-token-input");
  if (tokInput) tokInput.value = "";
  const overviewTab = document.getElementById("tab-overview");
  if (overviewTab) activateTab(overviewTab);
}

document.getElementById("auth-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const tok = document.getElementById("bearer-token-input").value.trim();
  if (!tok) {
    setFieldError("bearer-token-input", "err-token", "Cole o token para entrar.");
    document.getElementById("bearer-token-input")?.focus();
    return;
  }
  // Checked before anything is sent: an owner token must never travel through the public proxy.
  if (!isTokenAllowedOnHost(tok, window.location.hostname)) {
    document.getElementById("bearer-token-input").value = "";
    setFieldError(
      "bearer-token-input",
      "err-token",
      "Neste endereço só entra token de membro (rsm_…). O token do dono funciona apenas na máquina do Studio.",
    );
    document.getElementById("bearer-token-input")?.focus();
    return;
  }
  setFieldError("bearer-token-input", "err-token", null);
  clearProtectedViews();
  setToken(tok);
  const epoch = sessionEpoch;
  try {
    await connectSession();
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    setToken("");
    clearProtectedViews();
    setFieldError(
      "bearer-token-input",
      "err-token",
      `Token recusado (${err.message}). Confira se copiou inteiro e se não expirou.`,
    );
    document.getElementById("bearer-token-input")?.focus();
  }
});

document.getElementById("btn-sign-out")?.addEventListener("click", () => {
  setToken("");
  clearProtectedViews();
  announceStatus("Sessão encerrada. O token foi apagado desta aba.");
  document.getElementById("bearer-token-input")?.focus();
});

for (const id of [
  "btn-refresh-inbox",
  "btn-refresh-overview",
  "btn-reload-dossiers",
  "btn-reload-facts",
  "btn-reload-wake",
]) {
  document.getElementById(id)?.addEventListener("click", () => void refreshVisible());
}
window.addEventListener("hashchange", () => {
  const hashState = consumeTokenFromHash();
  if (!hashState.found) return;
  if (hashState.refused) {
    announceStatus(
      "Link com token ignorado: fora desta máquina, cole o token na tela de entrada.",
      "error",
    );
    return;
  }
  clearProtectedViews();
  if (!hashState.hasToken) {
    announceStatus("Sessão encerrada.");
    return;
  }
  startStoredSession();
});

if (!getToken()) applySession(null);
if (initialHandoff.refused) {
  announceStatus(
    "Link com token ignorado: fora desta máquina, cole o token na tela de entrada.",
    "error",
  );
}
if (getToken()) startStoredSession();
