import {
  announce,
  bindLayer,
  isComposing,
  matchesShortcut,
  prepareAnnouncements,
} from "@ui-sdk/core";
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
});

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
  void refreshVisible();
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
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function td(label, textOrNode, className) {
  const cell = document.createElement("td");
  cell.setAttribute("data-label", label);
  if (className) cell.className = className;
  if (typeof textOrNode === "string") cell.textContent = textOrNode;
  else cell.replaceChildren(textOrNode);
  return cell;
}

function emptyRow(colspan, text) {
  const tr = document.createElement("tr");
  const cell = el("td", "empty-cell", text);
  cell.colSpan = colspan;
  tr.append(cell);
  return tr;
}

function makeButton(label, cls, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = cls;
  btn.textContent = label;
  btn.addEventListener("click", async () => {
    if (btn.getAttribute("aria-busy") === "true") return;
    btn.setAttribute("aria-busy", "true");
    try {
      await onClick();
    } finally {
      btn.removeAttribute("aria-busy");
    }
  });
  return btn;
}

async function runAction(errPrefix, work) {
  const epoch = sessionEpoch;
  try {
    await work(epoch);
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`${errPrefix}: ${err.message}`, "error");
  }
}

const STAGE_LABEL = {
  accepted: "Aceita",
  extracting: "Extraindo",
  indexed: "Indexada",
  not_modified_304: "Sem mudança",
  error: "Erro",
  cancelled_by_principal: "Cancelada",
};

function stageLabel(stage) {
  if (!stage) return "-";
  return STAGE_LABEL[stage] ?? stage;
}

const CLEAN_ROOM_LABEL = { strict_mit: "Estrita (MIT)", standard: "Padrão" };

function cleanRoomLabel(mode) {
  return CLEAN_ROOM_LABEL[mode] ?? mode;
}

function chip(text, tone = "quiet") {
  return el("span", `chip chip-${tone}`, text);
}

function emptyState(title, hint) {
  const box = el("div", "empty");
  box.append(el("p", "empty-title", title));
  if (hint) box.append(el("p", "", hint));
  return box;
}

function skeleton() {
  const box = el("div", "evidence-card");
  box.setAttribute("aria-hidden", "true");
  box.append(el("div", "skeleton"), el("div", "skeleton"));
  return box;
}

const MODALITY_LABEL = {
  agent_note: "Nota",
  web_article: "Artigo",
  link: "Link",
  video: "Vídeo",
  github_repo: "GitHub",
  local_doc: "Documento",
  pdf_paper: "PDF",
  refresh: "Revalidação",
};

const FRESHNESS = {
  fresh: ["Atualizado", "ok"],
  stale: ["Desatualizado", "warn"],
  superseded: ["Substituído", "warn"],
  unreachable: ["Inacessível", "alert"],
  archived_only: ["Só arquivo", "quiet"],
};

const JOB_STATE = {
  queued: ["Na fila", "quiet"],
  working: ["Processando", "warn"],
  input_required: ["Aguarda ação", "alert"],
  completed: ["Concluída", "ok"],
  failed: ["Falhou", "alert"],
  cancelled: ["Cancelada", "quiet"],
};

const FACT_STATUS = {
  proposed: ["Aguarda o dono", "warn"],
  accepted: ["Aprovado", "ok"],
  rejected: ["Rejeitado", "quiet"],
};

const DOSSIER_STATUS = {
  fresh: ["Atual", "ok"],
  stale: ["Desatualizado", "warn"],
  rebuilding: ["Recompilando", "quiet"],
  archived: ["Arquivado", "quiet"],
};

function labelled(map, key) {
  const entry = map[key];
  return entry ? chip(entry[0], entry[1]) : chip(String(key ?? "-"));
}

function modalityLabel(m) {
  return MODALITY_LABEL[m] || String(m || "-");
}

function shortDate(ms) {
  if (!ms) return "-";
  return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" }).format(new Date(ms));
}

function isActiveJob(j) {
  return j.state === "queued" || j.state === "working" || j.state === "input_required";
}

function setCount(id, n) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = String(n);
  node.hidden = !(n > 0);
}

// ---------------------------------------------------------------- Dialogs
const zoomDialog = document.getElementById("zoom-dialog");
const zoomBody = document.getElementById("zoom-dialog-body");
document.getElementById("zoom-close-btn")?.addEventListener("click", () => zoomDialog?.close());

const purgeDialog = document.getElementById("purge-dialog");
const purgeSummary = document.getElementById("purge-plan-summary");
const purgeTokenInput = document.getElementById("purge-token-input");
const errPurgeToken = document.getElementById("err-purge-token");
let pendingPurgeArtifactId = "";

document.getElementById("purge-cancel-btn")?.addEventListener("click", () => purgeDialog?.close());

async function openZoom(query) {
  const epoch = sessionEpoch;
  try {
    const qs = query.spanId
      ? `spanId=${encodeURIComponent(query.spanId)}&requestTicket=1`
      : `artifactId=${encodeURIComponent(query.artifactId)}&requestTicket=1`;
    const zoom = await apiFetch(`/api/zoom?${qs}`);
    if (!isSessionCurrent(epoch)) return;
    const nodes = [];

    const head = el("div", "evidence-meta");
    head.append(
      chip(zoom.artifact.scope),
      labelled(FRESHNESS, zoom.artifact.freshnessStatus),
      chip(`Licença: ${zoom.artifact.cleanRoomTier}`),
    );
    nodes.push(head, el("p", "cite", zoom.artifact.canonicalKey));

    for (const sp of zoom.spans) {
      const card = el("div", "evidence-card");
      card.append(el("p", "cite", sp.citation), el("p", "evidence-text", sp.text));
      nodes.push(card);
    }

    if (zoom.tickets && zoom.tickets.length > 0) {
      const ticket = zoom.tickets[0];
      const dlRow = el("div", "actions-row");
      dlRow.append(
        makeButton("Baixar anexo (uso único)", "btn-secondary", async () => {
          const dlEpoch = sessionEpoch;
          try {
            const resp = await fetch(`/tickets/${encodeURIComponent(ticket.ticketId)}`, {
              headers: { Authorization: `Bearer ${getToken()}` },
              signal: sessionAbortController.signal,
            });
            if (!isSessionCurrent(dlEpoch)) return;
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            if (!isSessionCurrent(dlEpoch)) return;
            const cd = resp.headers.get("Content-Disposition") || "";
            const match = /filename="?([^";\r\n]+)"?/i.exec(cd);
            const filename = match?.[1] || `anexo-${ticket.ticketId.slice(0, 12)}.bin`;
            const objectUrl = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = objectUrl;
            link.download = filename;
            link.rel = "noopener";
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
            announceStatus(
              `Anexo baixado (${blob.size} bytes). O link de uso único foi invalidado.`,
            );
          } catch (err) {
            if (!isSessionCurrent(dlEpoch)) return;
            announceStatus(`Não foi possível baixar o anexo: ${err.message}`, "error");
          }
        }),
      );
      nodes.push(dlRow);
    }

    zoomBody?.replaceChildren(...nodes);
    zoomDialog?.showModal();
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Não foi possível abrir a evidência: ${err.message}`, "error");
  }
}

async function openPurgePlan(artifactId) {
  const epoch = sessionEpoch;
  try {
    const out = await apiFetch("/api/purge/plan", {
      method: "POST",
      body: JSON.stringify({ artifactId }),
    });
    if (!isSessionCurrent(epoch)) return;
    const plan = out.plan;
    pendingPurgeArtifactId = artifactId;
    if (purgeSummary) {
      purgeSummary.textContent = `Vai apagar ${plan.canonicalKey}: ${plan.itemsCount} itens, ${plan.spansCount} trechos e ${plan.envelopesCount} envelopes cifrados. Não há como desfazer. Para confirmar, digite: ${plan.confirmToken}`;
    }
    if (purgeTokenInput) {
      purgeTokenInput.value = "";
      purgeTokenInput.removeAttribute("aria-invalid");
    }
    if (errPurgeToken) {
      errPurgeToken.textContent = "";
      errPurgeToken.hidden = true;
    }
    purgeDialog?.showModal();
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Não foi possível planejar o apagamento: ${err.message}`, "error");
  }
}

document.getElementById("purge-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const tokenVal = purgeTokenInput?.value.trim() || "";
  if (!tokenVal) {
    if (purgeTokenInput) purgeTokenInput.setAttribute("aria-invalid", "true");
    if (errPurgeToken) {
      errPurgeToken.textContent = "Digite o código de confirmação mostrado acima.";
      errPurgeToken.hidden = false;
    }
    purgeTokenInput?.focus();
    return;
  }
  const epoch = sessionEpoch;
  try {
    const out = await apiFetch("/api/purge/execute", {
      method: "POST",
      body: JSON.stringify({ artifactId: pendingPurgeArtifactId, confirmToken: tokenVal }),
    });
    if (!isSessionCurrent(epoch)) return;
    purgeDialog?.close();
    announceStatus(
      `Apagamento concluído (estado ${out.receipt.stateReached}; checkpoint do WAL ${JSON.stringify(out.receipt.walCheckpoint)}).`,
    );
    await refreshVisible();
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    if (purgeTokenInput) purgeTokenInput.setAttribute("aria-invalid", "true");
    if (errPurgeToken) {
      errPurgeToken.textContent = `Código inválido ou erro: ${err.message}`;
      errPurgeToken.hidden = false;
    }
    purgeTokenInput?.focus();
  }
});

// ---------------------------------------------------------------- Captura
async function loadInbox(read) {
  const epoch = sessionEpoch;
  const { jobs, artifacts } = await read("/api/inbox");
  if (!isSessionCurrent(epoch)) return;

  const jRows = jobs.map((j) => {
    const tr = document.createElement("tr");
    const state = labelled(JOB_STATE, j.state);
    if (isActiveJob(j) && j.progressPct > 0) state.textContent += ` · ${j.progressPct}%`;
    tr.append(
      td("Tarefa", j.taskId.slice(0, 12), "cell-mono"),
      td("Escopo", j.scope),
      td("Tipo", modalityLabel(j.modality)),
      td("Estado", state),
      td("Etapa", j.errorCode || stageLabel(j.stage)),
    );
    return tr;
  });
  document
    .getElementById("jobs-tbody")
    ?.replaceChildren(
      ...(jRows.length
        ? jRows
        : [
            emptyRow(
              5,
              "Nenhuma tarefa ainda. Capturas por URL aparecem aqui enquanto são processadas.",
            ),
          ]),
    );
  setCount("nav-count-jobs", jobs.filter(isActiveJob).length);

  const aRows = artifacts.map((a) => {
    const tr = document.createElement("tr");
    const acts = el("div", "actions-row");
    acts.append(makeButton("Abrir", "btn-secondary", () => openZoom({ artifactId: a.id })));
    if (canWrite(a.scope)) {
      acts.append(
        makeButton("Revalidar", "btn-ghost", () =>
          runAction("Não foi possível revalidar", async (btnEpoch) => {
            const ref = await apiFetch(`/api/artifacts/${encodeURIComponent(a.id)}/refresh`, {
              method: "POST",
            });
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus(
              `Revalidado: ${FRESHNESS[ref.refresh.freshnessStatus]?.[0] ?? ref.refresh.freshnessStatus}.`,
            );
            await refreshVisible();
          }),
        ),
      );
    }
    if (isOwner() && canOwn(a.scope)) {
      acts.append(makeButton("Apagar", "btn-danger", () => openPurgePlan(a.id)));
    }
    tr.append(
      td("Título", a.title || "Sem título", "cell-strong"),
      td("Chave", a.canonicalKey, "cell-mono"),
      td("Tipo", modalityLabel(a.modality)),
      td("Licença", a.license),
      td("Frescor", labelled(FRESHNESS, a.freshnessStatus)),
      td("Ações", acts),
    );
    return tr;
  });
  document
    .getElementById("artifacts-tbody")
    ?.replaceChildren(
      ...(aRows.length
        ? aRows
        : [emptyRow(6, "O acervo está vazio. Capture a primeira referência no formulário acima.")]),
    );
}

// ---------------------------------------------------------------- Pesquisa
function setChipCount(id, text) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
}

function renderSearchHits(res) {
  const container = document.getElementById("search-results-list");
  if (!container) return;
  if (res.abstained) {
    setChipCount("search-count", "");
    container.replaceChildren(
      emptyState(
        "Sem evidência suficiente para responder",
        `Motivo: ${res.abstainReason || "nenhum trecho passou do limite de confiança"}. Política clean-room: ${res.effectiveCleanRoomMode}.`,
      ),
    );
    return;
  }
  setChipCount("search-count", `${res.hits.length}`);
  if (res.hits.length === 0) {
    container.replaceChildren(
      emptyState("Nenhum trecho encontrado", "Tente outras palavras ou o modo híbrido."),
    );
    return;
  }

  const cards = res.hits.map((h) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(
      chip(h.scope),
      labelled(FRESHNESS, h.freshnessStatus),
      chip(`relevância ${h.score.toFixed(2)}`),
      chip(`confiança ${h.trust}`),
    );
    const body = el("p", "evidence-text is-clamped", h.text);
    const acts = el("div", "actions-row");
    acts.append(makeButton("Abrir trecho", "btn-secondary", () => openZoom({ spanId: h.spanId })));
    if (canWrite(h.scope)) {
      acts.append(
        makeButton("Propor como fato", "btn-ghost", () =>
          runAction("Não foi possível propor o fato", async (btnEpoch) => {
            await apiFetch("/api/facts", {
              method: "POST",
              body: JSON.stringify({
                scope: h.scope,
                itemId: h.itemId,
                spanId: h.spanId,
                proposedText: h.text.slice(0, 240),
              }),
            });
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus("Fato proposto. Ele aparece em Memória curada até o dono decidir.");
            await refreshResource(loadFacts, btnEpoch);
          }),
        ),
      );
    }
    card.append(meta, body, el("p", "cite", h.citation), acts);
    return card;
  });
  container.replaceChildren(...cards);
}

function renderRelembraHits(memRes) {
  const container = document.getElementById("relembra-results-list");
  if (!container) return;
  const results = Array.isArray(memRes?.results) ? memRes.results : [];
  setChipCount("memory-count", results.length ? String(results.length) : "");
  if (results.length === 0) {
    container.replaceChildren(
      emptyState(
        "Nenhuma memória curada para esta consulta",
        "Memórias entram aqui quando o dono aprova um fato.",
      ),
    );
    return;
  }
  const cards = results.map((m) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(chip(m.scope), chip(`confiança ${m.trust}`));
    if (m.pinned) meta.append(chip("Fixada", "ok"));
    if (m.notedAt) meta.append(chip(shortDate(m.notedAt)));
    card.append(
      meta,
      el("p", "evidence-text", m.text),
      el("p", "cite", `relembra://${m.scope}/${m.id}`),
    );
    return card;
  });
  container.replaceChildren(...cards);
}

// ---------------------------------------------------------------- Dossiês
async function loadDossiersAndMatrices(read) {
  const epoch = sessionEpoch;
  const [dRes, mRes] = await Promise.all([read("/api/dossiers"), read("/api/matrices")]);
  if (!isSessionCurrent(epoch)) return;

  const dNodes = dRes.dossiers.map((d) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(
      chip(d.scope),
      labelled(DOSSIER_STATUS, d.status),
      chip(`${d.claims?.length ?? 0} afirmações`),
    );
    card.append(meta, el("h3", "evidence-title", d.title));
    if (d.staleReason) card.append(el("p", "muted-text", `Motivo: ${d.staleReason}`));
    card.append(el("p", "evidence-text is-clamped", d.bodyMarkdown), el("p", "cite", d.slug));
    return card;
  });
  document
    .getElementById("dossiers-list")
    ?.replaceChildren(
      ...(dNodes.length
        ? dNodes
        : [
            emptyState(
              "Nenhum dossiê compilado",
              "Agentes compilam dossiês pela ferramenta MCP kb_dossier.",
            ),
          ]),
    );

  const mNodes = mRes.matrices.map((m) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(chip(m.scope ?? "-"), labelled(DOSSIER_STATUS, m.status));
    card.append(
      meta,
      el("h3", "evidence-title", m.title),
      el("p", "muted-text", `Critérios: ${m.criteria.join(", ")}`),
    );
    return card;
  });
  document
    .getElementById("matrices-list")
    ?.replaceChildren(
      ...(mNodes.length
        ? mNodes
        : [
            emptyState(
              "Nenhuma matriz comparativa",
              "Matrizes comparam opções por critério, com evidência em cada célula.",
            ),
          ]),
    );
}

// ---------------------------------------------------------------- Memória curada
async function loadFacts(read) {
  const epoch = sessionEpoch;
  const res = await read("/api/facts");
  if (!isSessionCurrent(epoch)) return;
  const nodes = res.facts.map((f) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(labelled(FACT_STATUS, f.status), chip(f.scope));
    if (f.subjectName) meta.append(chip(f.subjectName));
    const acts = el("div", "actions-row");
    if (f.status === "proposed" && isOwner()) {
      acts.append(
        makeButton("Aprovar e promover", "btn-primary", () =>
          runAction("Promoção recusada", async (btnEpoch) => {
            await apiFetch(`/api/facts/${encodeURIComponent(f.id)}/approve`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus("Fato aprovado e promovido à memória curada.");
            await refreshVisible();
          }),
        ),
        makeButton("Rejeitar", "btn-secondary", () =>
          runAction("Não foi possível rejeitar", async (btnEpoch) => {
            await apiFetch(`/api/facts/${encodeURIComponent(f.id)}/reject`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus("Fato rejeitado.");
            await refreshVisible();
          }),
        ),
      );
    }
    card.append(meta, el("p", "evidence-text", f.objectText));
    if (acts.childElementCount) card.append(acts);
    return card;
  });
  document
    .getElementById("facts-list")
    ?.replaceChildren(
      ...(nodes.length
        ? nodes
        : [
            emptyState(
              "Nenhum fato candidato",
              "Na Pesquisa, use “Propor como fato” num trecho que merece virar memória.",
            ),
          ]),
    );
  setCount(
    "nav-count-facts",
    isOwner() ? res.facts.filter((f) => f.status === "proposed").length : 0,
  );
}

async function loadWake(read) {
  const epoch = sessionEpoch;
  const box = document.getElementById("wake-output");
  try {
    const wake = await read("/api/relembra/wake");
    if (!isSessionCurrent(epoch)) return;
    if (box)
      box.textContent = wake.text || "Ainda não há memórias curadas para entregar aos agentes.";
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    if (box) box.textContent = `Não foi possível carregar: ${err.message}`;
  }
}

// ---------------------------------------------------------------- Governança
async function loadGovernance(read) {
  const epoch = sessionEpoch;
  const [polRes, audRes] = await Promise.all([read("/api/policies"), read("/api/audit")]);
  if (!isSessionCurrent(epoch)) return;
  const pRows = polRes.policies.map((p) => {
    const tr = document.createElement("tr");
    let action = el("span", "muted-text", isOwner() ? "-" : "Só o dono altera");
    if (isOwner() && canOwn(p.scope)) {
      const nextMode = p.cleanRoomMode === "strict_mit" ? "standard" : "strict_mit";
      action = makeButton(`Mudar para ${cleanRoomLabel(nextMode)}`, "btn-secondary", () =>
        runAction("Não foi possível alterar a política", async (btnEpoch) => {
          await apiFetch(`/api/policies/${encodeURIComponent(p.scope)}`, {
            method: "PUT",
            body: JSON.stringify({ cleanRoomMode: nextMode }),
          });
          if (!isSessionCurrent(btnEpoch)) return;
          announceStatus(`Política de ${p.scope} agora é ${cleanRoomLabel(nextMode)}.`);
          await refreshVisible();
        }),
      );
    }
    tr.append(
      td("Escopo", p.scope, "cell-strong"),
      td("Busca externa", p.allowExternalFetch ? chip("Permitida", "ok") : chip("Bloqueada")),
      td("APIs externas", p.allowExternalApis ? chip("Permitidas", "ok") : chip("Desligadas")),
      td(
        "Licenças",
        chip(cleanRoomLabel(p.cleanRoomMode), p.cleanRoomMode === "strict_mit" ? "ok" : "quiet"),
      ),
      td("Ação", action),
    );
    return tr;
  });
  document
    .getElementById("policies-tbody")
    ?.replaceChildren(
      ...(pRows.length ? pRows : [emptyRow(5, "Nenhum escopo visível para esta conta.")]),
    );

  const aRows = audRes.audit.map((a) => {
    const tr = document.createElement("tr");
    tr.append(
      td("Ação", a.action, "cell-strong"),
      td("Escopo", a.scope),
      td("Quem", a.actor),
      td("Resultados", a.resultCount === null ? "-" : String(a.resultCount)),
      td("Detalhe", a.detail || "-"),
    );
    return tr;
  });
  document
    .getElementById("audit-tbody")
    ?.replaceChildren(
      ...(aRows.length ? aRows : [emptyRow(5, "Nenhuma leitura registrada ainda.")]),
    );
}

// ---------------------------------------------------------------- Avaliação e reuso
function pct(v) {
  return typeof v === "number" ? `${(v * 100).toFixed(1)}%` : "-";
}

function renderEvalMetrics(report) {
  const strip = document.getElementById("eval-summary");
  if (!strip) return;
  const m = report || {};
  const items = [
    ["Perguntas", m.totalQuestions !== undefined ? String(m.totalQuestions) : "–"],
    ["Acerto do Hub", typeof m.bm25Accuracy === "number" ? pct(m.bm25Accuracy) : "–"],
    ["Baseline grep", typeof m.grepAccuracy === "number" ? pct(m.grepAccuracy) : "–"],
    [
      "Precisão de citação",
      typeof m.citationPrecision === "number" ? pct(m.citationPrecision) : "–",
    ],
    ["Abstenção F1", m.abstentionF1 !== undefined ? Number(m.abstentionF1).toFixed(3) : "–"],
    [
      "Injeções executadas",
      m.camelInjectionsExecuted !== undefined ? String(m.camelInjectionsExecuted) : "–",
    ],
    ["Vazamentos clean-room", m.cleanRoomLeaks !== undefined ? String(m.cleanRoomLeaks) : "–"],
    ["McNemar p", m.mcnemarPValue !== undefined ? String(m.mcnemarPValue) : "–"],
  ];
  strip.replaceChildren(
    ...items.map(([k, v]) => {
      const box = el("div", "metric-box");
      box.append(el("span", "metric-label", k), el("span", "metric-value", v));
      return box;
    }),
  );
}

async function loadEvalAndCemetery(read) {
  const epoch = sessionEpoch;
  const [evRes, cemRes] = await Promise.all([
    isOwner() ? read("/api/eval/runs") : Promise.resolve({ runs: [] }),
    read("/api/cemetery"),
  ]);
  if (!isSessionCurrent(epoch)) return;
  const runs = evRes.runs || [];
  renderEvalMetrics(runs[0]?.metrics ?? null);

  const rRows = runs.map((r) => {
    const m = r.metrics || {};
    const tr = document.createElement("tr");
    tr.append(
      td("Execução", r.id.slice(0, 12), "cell-mono"),
      td("Hub BM25", pct(m.bm25Accuracy)),
      td("Baseline grep", pct(m.grepAccuracy)),
      td("Precisão de citação", pct(m.citationPrecision)),
      td("Abstenção F1", m.abstentionF1 !== undefined ? Number(m.abstentionF1).toFixed(3) : "-"),
      td("McNemar p", m.mcnemarPValue !== undefined ? String(m.mcnemarPValue) : "-"),
    );
    return tr;
  });
  document
    .getElementById("eval-runs-tbody")
    ?.replaceChildren(
      ...(rRows.length
        ? rRows
        : [emptyRow(6, "Nenhuma execução ainda. Use “Executar avaliação”.")]),
    );

  const cRows = (cemRes.stats || []).map((c) => {
    const tr = document.createElement("tr");
    tr.append(
      td("Escopo", c.scope, "cell-strong"),
      td("Tipo", modalityLabel(c.modality)),
      td("Total", String(c.totalArtifacts)),
      td("Reutilizados", String(c.usedArtifacts)),
      td("Taxa de reuso", pct(c.reuseRate)),
    );
    return tr;
  });
  document
    .getElementById("cemetery-tbody")
    ?.replaceChildren(...(cRows.length ? cRows : [emptyRow(5, "Sem dados de reuso ainda.")]));
}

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

function setText(id, text) {
  const node = document.getElementById(id);
  if (node) node.textContent = text;
}

function renderFocus({ proposed, active, failed, job, fact, total }) {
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
    const initials = name
      .split(/[\s@._:-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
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
  "panel-inbox": [loadInbox],
  "panel-search": [],
  "panel-dossiers": [loadDossiersAndMatrices],
  "panel-promotion": [loadFacts, loadWake],
  "panel-governance": [loadGovernance],
  "panel-eval": [loadEvalAndCemetery],
};

// A write during a read needs a trailing snapshot. More events can share that snapshot.
const refreshing = new Map();
const coveredThrough = new Map();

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
          const seq = await loadSnapshot(load, requestJson);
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
  const me = await apiFetch("/api/me");
  if (!isSessionCurrent(epoch)) return;
  currentPrincipal = me;
  applySession(me);
  syncScopeOptions(me);
  showLoading();
  const tokInput = document.getElementById("bearer-token-input");
  if (tokInput) tokInput.value = "";
  announceStatus("");
  void connectSse(epoch);
  await refreshVisible(true);
}

// ---------------------------------------------------------------- Live updates
let sseController = null;
let sseRefreshTimer = 0;
let pendingSseSeq = 0;
let activeMutations = 0;

function scheduleRefresh(seq) {
  pendingSseSeq = Math.max(pendingSseSeq, seq);
  if (activeMutations > 0) return;
  clearTimeout(sseRefreshTimer);
  sseRefreshTimer = setTimeout(() => {
    void refreshVisible(true, pendingSseSeq);
    pendingSseSeq = 0;
  }, 250);
}

function clearProtectedViews() {
  refreshing.clear();
  currentPrincipal = null;
  bumpSessionEpoch();
  clearTimeout(sseRefreshTimer);
  coveredThrough.clear();
  document.querySelector("#ingest-form [aria-busy]")?.removeAttribute("aria-busy");
  pendingSseSeq = 0;
  activeMutations = 0;
  if (sseController) {
    sseController.abort();
    sseController = null;
  }
  if (sseIndicator) {
    sseIndicator.textContent = "Offline";
    sseIndicator.setAttribute("data-state", "offline");
  }
  for (const id of [
    "jobs-tbody",
    "artifacts-tbody",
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
  setChipCount("search-count", "");
  setChipCount("memory-count", "");
  renderEvalMetrics(null);
  zoomBody?.replaceChildren();
  pendingPurgeArtifactId = "";
  if (purgeSummary) purgeSummary.textContent = "";
  if (purgeTokenInput) {
    purgeTokenInput.value = "";
    purgeTokenInput.removeAttribute("aria-invalid");
  }
  if (errPurgeToken) {
    errPurgeToken.textContent = "";
    errPurgeToken.hidden = true;
  }
  const wakeBox = document.getElementById("wake-output");
  if (wakeBox) wakeBox.textContent = "";
  const tokInput = document.getElementById("bearer-token-input");
  if (tokInput) tokInput.value = "";
  zoomDialog?.close();
  purgeDialog?.close();
  const overviewTab = document.getElementById("tab-overview");
  if (overviewTab) activateTab(overviewTab);
}

async function connectSse(expectedEpoch = sessionEpoch) {
  if (sseController) sseController.abort();
  const token = getToken();
  if (!token || expectedEpoch !== sessionEpoch) return;
  sseController = new AbortController();
  try {
    const res = await fetch("/api/events?view=signals", {
      headers: { Authorization: `Bearer ${token}` },
      signal: sseController.signal,
    });
    if (!isSessionCurrent(expectedEpoch)) return;
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    if (sseIndicator) {
      sseIndicator.textContent = "Ao vivo";
      sseIndicator.setAttribute("data-state", "online");
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done || !isSessionCurrent(expectedEpoch)) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes("\n\n")) {
        const frames = buf.split("\n\n");
        buf = frames.pop() || "";
        for (const frame of frames) {
          if (!isSessionCurrent(expectedEpoch)) break;
          if (frame.includes("event: upsert") || frame.includes("event: purge")) {
            const idMatch = frame.match(/^id:\s*(\d+)$/m);
            const seq = idMatch ? Number(idMatch[1]) : Number.POSITIVE_INFINITY;
            scheduleRefresh(seq);
          }
        }
      }
    }
  } catch {
    // Network drop or server closed the stream; the indicator below says so.
  }
  if (sseIndicator && expectedEpoch === sessionEpoch) {
    sseIndicator.textContent = getToken() ? "Sem sinal" : "Offline";
    sseIndicator.setAttribute("data-state", "offline");
  }
}

// ---------------------------------------------------------------- Forms
function validateUrlBeforeSubmit(rawUrl) {
  if (!rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "Informe a URL completa com http ou https.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "Use apenas http ou https.";
  }
  const host = parsed.hostname.toLowerCase();
  if (host.startsWith("100.64.") || host === "169.254.169.254" || host.endsWith(".ts.net")) {
    return "Use um endereço público.";
  }
  return null;
}

function setFieldError(inputId, errId, message) {
  const input = document.getElementById(inputId);
  const errEl = document.getElementById(errId);
  if (message) {
    input?.setAttribute("aria-invalid", "true");
    if (errEl) {
      errEl.textContent = message;
      errEl.hidden = false;
    }
    return false;
  }
  input?.removeAttribute("aria-invalid");
  if (errEl) {
    errEl.textContent = "";
    errEl.hidden = true;
  }
  return true;
}

document.getElementById("ingest-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const scope = document.getElementById("ingest-scope").value;
  const modality = document.getElementById("ingest-modality").value || undefined;
  const url = document.getElementById("ingest-url").value.trim();
  const title = document.getElementById("ingest-title").value.trim();
  const text = document.getElementById("ingest-text").value;
  const whySaved = document.getElementById("ingest-why").value;

  const urlErr = validateUrlBeforeSubmit(url);
  setFieldError("ingest-url", "err-ingest-url", urlErr);

  const textErr = !url && !text.trim() ? "Informe uma URL ou escreva a nota." : null;
  setFieldError("ingest-text", "err-ingest-text", textErr);

  const meaningfulWhy = whySaved.replace(/[\s ​﻿]+/g, "");
  const whyErr = meaningfulWhy.length < 12 ? "Digite 12 caracteres sem contar espaços." : null;
  setFieldError("ingest-why", "err-ingest-why", whyErr);

  if (urlErr || textErr || whyErr) {
    announceStatus(urlErr || textErr || whyErr, "error");
    if (urlErr) document.getElementById("ingest-url")?.focus();
    else if (textErr) document.getElementById("ingest-text")?.focus();
    else document.getElementById("ingest-why")?.focus();
    return;
  }

  const submitBtn = ev.submitter instanceof HTMLButtonElement ? ev.submitter : null;
  submitBtn?.setAttribute("aria-busy", "true");
  const epoch = sessionEpoch;
  activeMutations++;
  clearTimeout(sseRefreshTimer);
  try {
    const out = await apiFetch("/api/ingest", {
      method: "POST",
      body: JSON.stringify({
        scope,
        modality,
        url: url || undefined,
        title: title || undefined,
        text: text.trim() ? text : undefined,
        whySaved,
      }),
    });
    if (!isSessionCurrent(epoch)) return;
    announceStatus(
      out.artifact
        ? `Salvo no acervo: ${out.artifact.canonicalKey}`
        : `Captura na fila (tarefa ${out.job.taskId.slice(0, 12)}). Acompanhe em Fila de tarefas.`,
    );
    document.getElementById("ingest-form")?.reset();
    document.getElementById("ingest-scope").value = scope;
    await refreshVisible(true);
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Captura recusada: ${err.message}`, "error");
  } finally {
    if (isSessionCurrent(epoch)) {
      activeMutations--;
      if (activeMutations === 0) {
        submitBtn?.removeAttribute("aria-busy");
        if (pendingSseSeq > 0) scheduleRefresh(pendingSseSeq);
      }
    }
  }
});

document.getElementById("search-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const query = document.getElementById("search-query").value.trim();
  if (!query) {
    setFieldError("search-query", "err-search-query", "Digite o que procura.");
    document.getElementById("search-query")?.focus();
    return;
  }
  setFieldError("search-query", "err-search-query", null);
  const scopeVal = document.getElementById("search-scope")?.value || "";
  const epoch = sessionEpoch;
  document.getElementById("search-results-list")?.replaceChildren(skeleton(), skeleton());
  document.getElementById("relembra-results-list")?.replaceChildren(skeleton());
  try {
    const [res, memRes] = await Promise.all([
      apiFetch("/api/search", {
        method: "POST",
        body: JSON.stringify({
          query,
          ...(scopeVal ? { scopes: [scopeVal] } : {}),
          mode: document.getElementById("search-mode").value,
          freshness: document.getElementById("search-freshness").value,
        }),
      }),
      apiFetch("/api/relembra/find", {
        method: "POST",
        body: JSON.stringify({
          query,
          ...(scopeVal ? { scope: scopeVal } : {}),
          includeText: false,
        }),
      }),
    ]);
    if (!isSessionCurrent(epoch)) return;
    renderSearchHits(res);
    renderRelembraHits(memRes);
    const memCount = Array.isArray(memRes?.results) ? memRes.results.length : 0;
    announceStatus(
      `${res.abstained ? "Sem evidência suficiente no acervo" : `${res.hits.length} ${res.hits.length === 1 ? "trecho" : "trechos"} no acervo`} · ${memCount} ${memCount === 1 ? "memória curada" : "memórias curadas"}.`,
    );
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    document.getElementById("search-results-list")?.replaceChildren();
    document.getElementById("relembra-results-list")?.replaceChildren();
    announceStatus(`Erro na pesquisa: ${err.message}`, "error");
  }
});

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
document.getElementById("btn-run-eval")?.addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  if (!(btn instanceof HTMLButtonElement) || btn.getAttribute("aria-busy") === "true") return;
  btn.setAttribute("aria-busy", "true");
  const epoch = sessionEpoch;
  announceStatus("Executando a suíte de 40 perguntas em 13 categorias…");
  try {
    const out = await apiFetch("/api/eval/run", { method: "POST", body: JSON.stringify({}) });
    if (!isSessionCurrent(epoch)) return;
    renderEvalMetrics(out.report);
    await refreshVisible();
    if (!isSessionCurrent(epoch)) return;
    announceStatus(
      `Avaliação concluída: Hub ${pct(out.report.bm25Accuracy)} contra grep ${pct(out.report.grepAccuracy)} (p=${out.report.mcnemarPValue}).`,
    );
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`A avaliação falhou: ${err.message}`, "error");
  } finally {
    btn.removeAttribute("aria-busy");
  }
});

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
  const epoch = sessionEpoch;
  void connectSession().catch((err) => {
    if (epoch !== sessionEpoch) return;
    setToken("");
    clearProtectedViews();
    announceStatus(`Token inválido ou expirado: ${err.message}`, "error");
  });
});

renderEvalMetrics(null);
if (!getToken()) applySession(null);
if (initialHandoff.refused) {
  announceStatus(
    "Link com token ignorado: fora desta máquina, cole o token na tela de entrada.",
    "error",
  );
}
if (getToken()) {
  const epoch = sessionEpoch;
  void connectSession().catch((err) => {
    if (epoch !== sessionEpoch) return;
    setToken("");
    clearProtectedViews();
    announceStatus(`Token inválido ou expirado: ${err.message}`, "error");
  });
}
