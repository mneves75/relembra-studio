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
  return sessionStorage.getItem(STORAGE_TOKEN_KEY) || "";
}

function setToken(tok) {
  const normalized = typeof tok === "string" ? tok.trim() : "";
  if (normalized) sessionStorage.setItem(STORAGE_TOKEN_KEY, normalized);
  else sessionStorage.removeItem(STORAGE_TOKEN_KEY);
  bumpSessionEpoch();
}

// Allow local loopback launch via #token=<tok>, then strip fragment immediately from URL
function consumeTokenFromHash() {
  if (!window.location.hash.startsWith("#token=")) {
    return { found: false, hasToken: Boolean(getToken()) };
  }
  const rawToken = window.location.hash.slice("#token=".length);
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  let decoded = rawToken;
  try {
    decoded = decodeURIComponent(rawToken);
  } catch {
    decoded = rawToken;
  }
  setToken(decoded);
  return { found: true, hasToken: Boolean(getToken()) };
}

consumeTokenFromHash();

const liveStatus = document.getElementById("live-status");
const sseIndicator = document.getElementById("sse-indicator");

function announceStatus(msg) {
  if (liveStatus) liveStatus.textContent = msg;
}

async function apiFetch(path, options = {}) {
  const token = getToken();
  if (!token) {
    throw new Error("Token Bearer ausente. Informe o token no topo.");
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
  return parsed;
}

// ---------------------------------------------------------------- Theme Toggle
const themeButtons = [...document.querySelectorAll("[data-theme-choice]")];
const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');

function applyTheme(choice) {
  const valid = choice === "light" || choice === "dark" ? choice : "system";
  if (valid === "system") {
    localStorage.removeItem(STORAGE_THEME_KEY);
    colorSchemeMeta?.setAttribute("content", "light dark");
  } else {
    localStorage.setItem(STORAGE_THEME_KEY, valid);
    colorSchemeMeta?.setAttribute("content", valid);
  }
  for (const btn of themeButtons) {
    btn.setAttribute("aria-pressed", btn.dataset.themeChoice === valid ? "true" : "false");
  }
}

applyTheme(localStorage.getItem(STORAGE_THEME_KEY) || "system");
for (const btn of themeButtons) {
  btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice || "system"));
}
window.addEventListener("storage", (ev) => {
  if (ev.key === STORAGE_THEME_KEY) applyTheme(ev.newValue || "system");
});

// ---------------------------------------------------------------- Tabs Navigation
const tabs = [...document.querySelectorAll('[role="tab"]')];
const panels = [...document.querySelectorAll('[role="tabpanel"]')];

function activateTab(tab) {
  if (tab.getAttribute("aria-selected") === "true") return;
  const targetId = tab.getAttribute("aria-controls");
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute("aria-selected", selected ? "true" : "false");
    t.tabIndex = selected ? 0 : -1;
  }
  for (const p of panels) {
    if (p.id === targetId) p.removeAttribute("hidden");
    else p.setAttribute("hidden", "until-found");
  }
  void refreshVisible();
}

for (const tab of tabs) {
  tab.addEventListener("click", () => activateTab(tab));
  tab.addEventListener("keydown", (ev) => {
    const idx = tabs.indexOf(tab);
    let next = -1;
    if (ev.key === "ArrowRight") next = (idx + 1) % tabs.length;
    else if (ev.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = tabs.length - 1;
    if (next !== -1) {
      ev.preventDefault();
      tabs[next]?.focus();
      if (tabs[next]) activateTab(tabs[next]);
    }
  });
}

for (const panel of panels) {
  panel.addEventListener("beforematch", () => {
    const matchingTab = tabs.find((t) => t.getAttribute("aria-controls") === panel.id);
    if (matchingTab) activateTab(matchingTab);
  });
}

// ---------------------------------------------------------------- Safe DOM Builders
function td(label, textOrNode) {
  const cell = document.createElement("td");
  cell.setAttribute("data-label", label);
  if (typeof textOrNode === "string") cell.textContent = textOrNode;
  else cell.replaceChildren(textOrNode);
  return cell;
}

function makeButton(label, cls, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = cls;
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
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

    const meta = document.createElement("p");
    meta.className = "muted-text";
    meta.textContent = `${zoom.artifact.canonicalKey} • escopo ${zoom.artifact.scope} • frescor ${zoom.artifact.freshnessStatus} • camada ${zoom.artifact.cleanRoomTier}`;
    nodes.push(meta);

    for (const sp of zoom.spans) {
      const card = document.createElement("div");
      card.className = "evidence-card";
      const head = document.createElement("div");
      head.className = "evidence-meta";
      head.textContent = sp.citation;
      const body = document.createElement("p");
      body.className = "evidence-text";
      body.textContent = sp.text;
      card.replaceChildren(head, body);
      nodes.push(card);
    }

    if (zoom.tickets && zoom.tickets.length > 0) {
      const ticket = zoom.tickets[0];
      const dlRow = document.createElement("div");
      dlRow.className = "actions-row";
      dlRow.append(
        makeButton(
          `Baixar anexo one-shot (${ticket.ticketId.slice(0, 12)}…)`,
          "btn-secondary",
          async () => {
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
              const msg = `Anexo baixado (${blob.size} bytes). Ticket invalidado após leitura.`;
              announceStatus(msg);
            } catch (err) {
              if (!isSessionCurrent(dlEpoch)) return;
              announceStatus(`Erro ao baixar ticket: ${err.message}`);
            }
          },
        ),
      );
      nodes.push(dlRow);
    }

    zoomBody?.replaceChildren(...nodes);
    zoomDialog?.showModal();
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Falha ao abrir Zoom: ${err.message}`);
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
      purgeSummary.textContent = `Artefato ${plan.canonicalKey} (${plan.itemsCount} itens, ${plan.spansCount} spans, ${plan.envelopesCount} envelopes criptografados). Para confirmar, digite exatamente: ${plan.confirmToken}`;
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
    announceStatus(`Falha ao planejar purga: ${err.message}`);
  }
}

document.getElementById("purge-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const tokenVal = purgeTokenInput?.value.trim() || "";
  if (!tokenVal) {
    if (purgeTokenInput) purgeTokenInput.setAttribute("aria-invalid", "true");
    if (errPurgeToken) {
      errPurgeToken.textContent = "Digite o token de confirmação exibido acima.";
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
      `Purga concluída: estado=${out.receipt.stateReached}, checkpoint WAL=${JSON.stringify(out.receipt.walCheckpoint)}.`,
    );
    await refreshVisible();
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    if (purgeTokenInput) purgeTokenInput.setAttribute("aria-invalid", "true");
    if (errPurgeToken) {
      errPurgeToken.textContent = `Token inválido ou erro: ${err.message}`;
      errPurgeToken.hidden = false;
    }
    purgeTokenInput?.focus();
  }
});

// ---------------------------------------------------------------- Renderers
async function loadInbox() {
  const epoch = sessionEpoch;
  const [jobsRes, artRes] = await Promise.all([apiFetch("/api/jobs"), apiFetch("/api/artifacts")]);
  if (!isSessionCurrent(epoch)) return;

  const jRows = jobsRes.jobs.map((j) => {
    const tr = document.createElement("tr");
    tr.append(
      td("Tarefa", j.taskId.slice(0, 12)),
      td("Escopo", j.scope),
      td("Modalidade", j.modality),
      td("Estado", `${j.state} (${j.progressPct}%)`),
      td("Estágio", j.stage || j.errorCode || "-"),
    );
    return tr;
  });
  document.getElementById("jobs-tbody")?.replaceChildren(...jRows);

  const aRows = artRes.artifacts.map((a) => {
    const tr = document.createElement("tr");
    const acts = document.createElement("div");
    acts.className = "actions-row";
    acts.append(
      makeButton("Zoom", "btn-secondary", () => openZoom({ artifactId: a.id })),
      makeButton("Revalidar", "btn-secondary", async () => {
        const btnEpoch = sessionEpoch;
        try {
          const ref = await apiFetch(`/api/artifacts/${encodeURIComponent(a.id)}/refresh`, {
            method: "POST",
          });
          if (!isSessionCurrent(btnEpoch)) return;
          announceStatus(`Frescor: ${ref.refresh.freshnessStatus}`);
          await refreshVisible();
        } catch (err) {
          if (!isSessionCurrent(btnEpoch)) return;
          announceStatus(`Erro ao revalidar: ${err.message}`);
        }
      }),
      makeButton("Purgar", "btn-danger", () => openPurgePlan(a.id)),
    );
    tr.append(
      td("Chave", a.canonicalKey),
      td("Título", a.title || "-"),
      td("Modalidade", a.modality),
      td("Licença", a.licenseSpdx || a.cleanRoomTier),
      td("Estado", a.freshnessStatus),
      td("Ações", acts),
    );
    return tr;
  });
  document.getElementById("artifacts-tbody")?.replaceChildren(...aRows);
}

function renderSearchHits(res) {
  const container = document.getElementById("search-results-list");
  if (!container) return;
  if (res.abstained) {
    const emptyCard = document.createElement("div");
    emptyCard.className = "evidence-card";
    const msg = document.createElement("p");
    msg.className = "evidence-text";
    msg.textContent = `Sistema absteve (${res.abstainReason || "sem evidência suficiente"}). Política clean-room ativa: ${res.effectiveCleanRoomMode}.`;
    emptyCard.replaceChildren(msg);
    container.replaceChildren(emptyCard);
    return;
  }

  const cards = res.hits.map((h) => {
    const card = document.createElement("article");
    card.className = "evidence-card";
    const meta = document.createElement("div");
    meta.className = "evidence-meta";
    meta.textContent = `${h.citation} | score=${h.score.toFixed(3)} | frescor=${h.freshnessStatus} | trust=${h.trust}`;
    const body = document.createElement("p");
    body.className = "evidence-text";
    body.textContent = h.text;
    const acts = document.createElement("div");
    acts.className = "actions-row";
    acts.append(
      makeButton("Zoom", "btn-secondary", () => openZoom({ spanId: h.spanId })),
      makeButton("Propor fato", "btn-secondary", async () => {
        const btnEpoch = sessionEpoch;
        try {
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
          announceStatus("Candidato a fato enviado para fila de promoção.");
        } catch (err) {
          if (!isSessionCurrent(btnEpoch)) return;
          announceStatus(`Erro ao propor fato: ${err.message}`);
        }
      }),
    );
    card.replaceChildren(meta, body, acts);
    return card;
  });
  container.replaceChildren(...cards);
}

function renderRelembraHits(memRes) {
  const container = document.getElementById("relembra-results-list");
  if (!container) return;
  const results = Array.isArray(memRes?.results) ? memRes.results : [];
  if (results.length === 0) {
    const emptyCard = document.createElement("div");
    emptyCard.className = "evidence-card";
    const msg = document.createElement("p");
    msg.className = "evidence-text";
    msg.textContent = "Nenhuma memória Layer 3 encontrada no relembra para esta consulta.";
    emptyCard.replaceChildren(msg);
    container.replaceChildren(emptyCard);
    return;
  }

  const cards = results.map((m) => {
    const card = document.createElement("article");
    card.className = "evidence-card";
    const meta = document.createElement("div");
    meta.className = "evidence-meta";
    const dateStr = m.notedAt ? new Date(m.notedAt).toISOString().slice(0, 10) : "-";
    const pinStr = m.pinned ? " · fixada" : "";
    meta.textContent = `relembra://${m.scope}/${m.id} | score=${Number(m.score ?? 0).toFixed(3)} | trust=${m.trust} | data=${dateStr}${pinStr}`;
    const body = document.createElement("p");
    body.className = "evidence-text";
    body.textContent = m.text;
    card.replaceChildren(meta, body);
    return card;
  });
  container.replaceChildren(...cards);
}

async function loadDossiersAndMatrices() {
  const epoch = sessionEpoch;
  const [dRes, mRes] = await Promise.all([apiFetch("/api/dossiers"), apiFetch("/api/matrices")]);
  if (!isSessionCurrent(epoch)) return;

  const dNodes = dRes.dossiers.map((d) => {
    const card = document.createElement("div");
    card.className = "evidence-card";
    const meta = document.createElement("div");
    meta.className = "evidence-meta";
    meta.textContent = `${d.slug} | status=${d.status} | escopo=${d.scope}${d.staleReason ? ` | motivo=${d.staleReason}` : ""}`;
    const title = document.createElement("strong");
    title.textContent = d.title;
    const body = document.createElement("p");
    body.className = "evidence-text";
    body.textContent = d.bodyMarkdown;
    card.replaceChildren(meta, title, body);
    return card;
  });
  if (dNodes.length === 0) {
    const p = document.createElement("p");
    p.className = "muted-text";
    p.textContent = "Nenhum dossiê compilado ainda.";
    dNodes.push(p);
  }
  document.getElementById("dossiers-list")?.replaceChildren(...dNodes);

  const mNodes = mRes.matrices.map((m) => {
    const card = document.createElement("div");
    card.className = "evidence-card";
    const meta = document.createElement("div");
    meta.className = "evidence-meta";
    meta.textContent = `${m.slug} | status=${m.status} | critérios=${m.criteria.join(", ")}`;
    const title = document.createElement("strong");
    title.textContent = m.title;
    card.replaceChildren(meta, title);
    return card;
  });
  if (mNodes.length === 0) {
    const p = document.createElement("p");
    p.className = "muted-text";
    p.textContent = "Nenhuma matriz comparativa registrada.";
    mNodes.push(p);
  }
  document.getElementById("matrices-list")?.replaceChildren(...mNodes);
}

async function loadFacts() {
  const epoch = sessionEpoch;
  const res = await apiFetch("/api/facts");
  if (!isSessionCurrent(epoch)) return;
  const nodes = res.facts.map((f) => {
    const card = document.createElement("div");
    card.className = "evidence-card";
    const meta = document.createElement("div");
    meta.className = "evidence-meta";
    meta.textContent = `${f.status} | ${f.scope} | ${f.subjectName}`;
    const txt = document.createElement("p");
    txt.className = "evidence-text";
    txt.textContent = f.objectText;
    const acts = document.createElement("div");
    acts.className = "actions-row";
    if (f.status === "proposed") {
      acts.append(
        makeButton("Aprovar para relembra", "btn-primary", async () => {
          const btnEpoch = sessionEpoch;
          try {
            await apiFetch(`/api/facts/${encodeURIComponent(f.id)}/approve`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus("Fato aprovado pelo proprietário e promovido ao relembra.");
            await refreshVisible();
          } catch (err) {
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus(`Promoção recusada: ${err.message}`);
          }
        }),
        makeButton("Rejeitar", "btn-secondary", async () => {
          const btnEpoch = sessionEpoch;
          try {
            await apiFetch(`/api/facts/${encodeURIComponent(f.id)}/reject`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (!isSessionCurrent(btnEpoch)) return;
            await refreshVisible();
          } catch (err) {
            if (!isSessionCurrent(btnEpoch)) return;
            announceStatus(`Erro ao rejeitar fato: ${err.message}`);
          }
        }),
      );
    }
    card.replaceChildren(meta, txt, acts);
    return card;
  });
  if (nodes.length === 0) {
    const p = document.createElement("p");
    p.className = "muted-text";
    p.textContent = "Sem fatos candidatos pendentes.";
    nodes.push(p);
  }
  document.getElementById("facts-list")?.replaceChildren(...nodes);
}

async function loadWake() {
  const epoch = sessionEpoch;
  try {
    const wake = await apiFetch("/api/relembra/wake");
    if (!isSessionCurrent(epoch)) return;
    const box = document.getElementById("wake-output");
    if (box) box.textContent = wake.text || "(vazio)";
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    const box = document.getElementById("wake-output");
    if (box) box.textContent = `Erro: ${err.message}`;
  }
}

async function loadGovernance() {
  const epoch = sessionEpoch;
  const [polRes, audRes] = await Promise.all([apiFetch("/api/policies"), apiFetch("/api/audit")]);
  if (!isSessionCurrent(epoch)) return;
  const pRows = polRes.policies.map((p) => {
    const tr = document.createElement("tr");
    const nextMode = p.cleanRoomMode === "strict_mit" ? "standard" : "strict_mit";
    const btn = makeButton(`Alternar (${nextMode})`, "btn-secondary", async () => {
      const btnEpoch = sessionEpoch;
      try {
        await apiFetch(`/api/policies/${encodeURIComponent(p.scope)}`, {
          method: "PUT",
          body: JSON.stringify({ cleanRoomMode: nextMode }),
        });
        if (!isSessionCurrent(btnEpoch)) return;
        announceStatus(`Política de ${p.scope} alterada para ${nextMode}.`);
        await refreshVisible();
      } catch (err) {
        if (!isSessionCurrent(btnEpoch)) return;
        announceStatus(`Erro ao alterar política: ${err.message}`);
      }
    });
    tr.append(
      td("Escopo", p.scope),
      td("Fetch externo", p.allowExternalFetch ? "Permitido" : "Bloqueado"),
      td("APIs externas", p.allowExternalApis ? "Permitidas" : "Desabilitadas"),
      td("Clean-room", p.cleanRoomMode),
      td("Ação", btn),
    );
    return tr;
  });
  document.getElementById("policies-tbody")?.replaceChildren(...pRows);

  const aRows = audRes.audit.map((a) => {
    const tr = document.createElement("tr");
    tr.append(
      td("Ação", a.action),
      td("Escopo", a.scope),
      td("Ator", a.actor),
      td("Resultados", a.resultCount === null ? "-" : String(a.resultCount)),
      td("Detalhe", a.detail || "-"),
    );
    return tr;
  });
  document.getElementById("audit-tbody")?.replaceChildren(...aRows);
}

function renderEvalMetrics(report) {
  const strip = document.getElementById("eval-summary");
  if (!strip || !report) return;
  const items = [
    ["Perguntas", String(report.totalQuestions)],
    ["Acurácia Hub", `${(report.bm25Accuracy * 100).toFixed(1)}%`],
    ["Baseline grep", `${(report.grepAccuracy * 100).toFixed(1)}%`],
    ["Precisão citação", `${(report.citationPrecision * 100).toFixed(1)}%`],
    ["Abstenção F1", report.abstentionF1.toFixed(3)],
    ["Injeções CaMeL", String(report.camelInjectionsExecuted)],
    ["Vazamentos clean-room", String(report.cleanRoomLeaks)],
    ["McNemar p", String(report.mcnemarPValue)],
  ];
  const nodes = items.map(([k, v]) => {
    const box = document.createElement("div");
    box.className = "metric-box";
    const lbl = document.createElement("span");
    lbl.className = "metric-label";
    lbl.textContent = k;
    const val = document.createElement("span");
    val.className = "metric-value";
    val.textContent = v;
    box.replaceChildren(lbl, val);
    return box;
  });
  strip.replaceChildren(...nodes);
}

async function loadEvalAndCemetery() {
  const epoch = sessionEpoch;
  const isOwner =
    currentPrincipal?.actorKind === "human" && currentPrincipal?.trustCeiling === "owner";
  const [evRes, cemRes] = await Promise.all([
    isOwner ? apiFetch("/api/eval/runs") : Promise.resolve({ runs: [] }),
    apiFetch("/api/cemetery"),
  ]);
  if (!isSessionCurrent(epoch)) return;
  const runs = evRes.runs || [];
  if (runs[0]?.metrics) renderEvalMetrics(runs[0].metrics);

  const rRows = runs.map((r) => {
    const m = r.metrics || {};
    const tr = document.createElement("tr");
    tr.append(
      td("Execução", r.id.slice(0, 12)),
      td("Hub BM25", m.bm25Accuracy !== undefined ? `${(m.bm25Accuracy * 100).toFixed(1)}%` : "-"),
      td(
        "Baseline grep",
        m.grepAccuracy !== undefined ? `${(m.grepAccuracy * 100).toFixed(1)}%` : "-",
      ),
      td("Precisão citação", m.citationPrecision !== undefined ? String(m.citationPrecision) : "-"),
      td("Abstenção F1", m.abstentionF1 !== undefined ? String(m.abstentionF1) : "-"),
      td("McNemar p", m.mcnemarPValue !== undefined ? String(m.mcnemarPValue) : "-"),
    );
    return tr;
  });
  document.getElementById("eval-runs-tbody")?.replaceChildren(...rRows);

  const cRows = (cemRes.stats || []).map((c) => {
    const tr = document.createElement("tr");
    tr.append(
      td("Escopo", c.scope),
      td("Modalidade", c.modality),
      td("Total", String(c.totalArtifacts)),
      td("Reutilizados", String(c.usedArtifacts)),
      td("Taxa de reuso", `${(c.reuseRate * 100).toFixed(1)}%`),
    );
    return tr;
  });
  document.getElementById("cemetery-tbody")?.replaceChildren(...cRows);
}

function syncScopeOptions(me) {
  const select = document.getElementById("search-scope");
  if (!select) return;
  const prev = select.value;
  const firstOpt = document.createElement("option");
  firstOpt.value = "";
  firstOpt.textContent = "Todos os escopos autorizados";
  const opts = [firstOpt];
  const readable = Array.isArray(me?.readable) ? me.readable : [];
  for (const s of readable) {
    const opt = document.createElement("option");
    opt.value = s;
    opt.textContent = s;
    opts.push(opt);
  }
  select.replaceChildren(...opts);
  if (prev && readable.includes(prev)) {
    select.value = prev;
  }
}

const panelLoaders = new Map([
  ["panel-inbox", loadInbox],
  ["panel-dossiers", loadDossiersAndMatrices],
  ["panel-promotion", () => Promise.all([loadFacts(), loadWake()])],
  ["panel-governance", loadGovernance],
  ["panel-eval", loadEvalAndCemetery],
]);

// A write during a read needs a trailing snapshot. More events can share that snapshot.
const refreshing = new Map();

async function refreshVisible() {
  const panel = panels.find((p) => !p.hidden);
  const load = panelLoaders.get(panel?.id);
  if (!currentPrincipal || !load) return;
  const pending = refreshing.get(panel);
  if (pending) {
    pending.dirty = true;
    return;
  }
  const epoch = sessionEpoch;
  const state = { dirty: false };
  refreshing.set(panel, state);
  panel.setAttribute("aria-busy", "true");
  try {
    do {
      state.dirty = false;
      await load();
    } while (state.dirty && isSessionCurrent(epoch) && !panel.hidden);
  } catch (err) {
    if (isSessionCurrent(epoch) && !panel.hidden)
      announceStatus(`Erro ao atualizar: ${err.message}`);
  } finally {
    if (refreshing.get(panel) === state) {
      refreshing.delete(panel);
      panel.removeAttribute("aria-busy");
    }
  }
}

async function connectSession() {
  const epoch = sessionEpoch;
  if (!getToken()) return;
  const [me, stats] = await Promise.all([
    apiFetch("/api/me"),
    apiFetch("/api/relembra/stats").catch(() => null),
  ]);
  if (!isSessionCurrent(epoch)) return;
  currentPrincipal = me;
  syncScopeOptions(me);
  const memWord = stats?.liveMemories === 1 ? "memória" : "memórias";
  const scopeWord = stats?.scopesCount === 1 ? "escopo" : "escopos";
  const memSummary = stats
    ? ` · ${stats.liveMemories} ${memWord} Layer 3 (${stats.scopesCount} ${scopeWord})`
    : "";
  announceStatus(`Conectado como ${me.id} (${me.actorKind} · ${me.cleanRoomMode}${memSummary}).`);
  await refreshVisible();
  if (!isSessionCurrent(epoch)) return;
  void connectSse(epoch);
}

// ---------------------------------------------------------------- SSE Stream via Fetch
let sseController = null;

function clearProtectedViews() {
  currentPrincipal = null;
  for (const panel of refreshing.keys()) panel.removeAttribute("aria-busy");
  refreshing.clear();
  bumpSessionEpoch();
  if (sseController) {
    sseController.abort();
    sseController = null;
  }
  if (sseIndicator) {
    sseIndicator.textContent = "Desconectado";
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
  ]) {
    document.getElementById(id)?.replaceChildren();
  }
  syncScopeOptions({ readable: [] });
  document.getElementById("eval-summary")?.replaceChildren();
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
  if (wakeBox) wakeBox.textContent = "Conecte um Bearer token para visualizar memórias.";
  const tokInput = document.getElementById("bearer-token-input");
  if (tokInput) tokInput.value = "";
  zoomDialog?.close();
  purgeDialog?.close();
}

async function connectSse(expectedEpoch = sessionEpoch) {
  if (sseController) sseController.abort();
  const token = getToken();
  if (!token || expectedEpoch !== sessionEpoch) return;
  sseController = new AbortController();
  try {
    const res = await fetch("/api/events", {
      headers: { Authorization: `Bearer ${token}` },
      signal: sseController.signal,
    });
    if (!isSessionCurrent(expectedEpoch)) return;
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    if (sseIndicator) {
      sseIndicator.textContent = "Conectado (SSE)";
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
            void refreshVisible();
          }
        }
      }
    }
  } catch {
    if (sseIndicator && (!getToken() || expectedEpoch === sessionEpoch)) {
      sseIndicator.textContent = "Desconectado";
      sseIndicator.setAttribute("data-state", "offline");
    }
  }
}

// ---------------------------------------------------------------- Form Validation & Submit
function validateUrlBeforeSubmit(rawUrl) {
  if (!rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "URL inválida. Informe endereço completo http:// ou https://.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `Protocolo proibido (${parsed.protocol}). Apenas http/https é permitido.`;
  }
  const host = parsed.hostname.toLowerCase();
  if (host.startsWith("100.64.") || host === "169.254.169.254" || host.endsWith(".ts.net")) {
    return `Endereço privado/SSRF bloqueado (${host}).`;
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

  let textErr = null;
  if (!url && !text.trim()) {
    textErr = "Informe uma URL pública ou um texto/nota para capturar.";
  }
  setFieldError("ingest-text", "err-ingest-text", textErr);

  const meaningfulWhy = whySaved.replace(/[\s\u00a0\u200b\ufeff]+/g, "");
  const whyErr =
    meaningfulWhy.length < 12
      ? "Descreva o motivo com pelo menos 12 caracteres válidos (regra anti-firehose)."
      : null;
  setFieldError("ingest-why", "err-ingest-why", whyErr);

  if (urlErr || textErr || whyErr) {
    announceStatus(urlErr || textErr || whyErr);
    if (urlErr) document.getElementById("ingest-url")?.focus();
    else if (textErr) document.getElementById("ingest-text")?.focus();
    else document.getElementById("ingest-why")?.focus();
    return;
  }

  const epoch = sessionEpoch;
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
        ? `Artefato salvo: ${out.artifact.canonicalKey}`
        : `Tarefa ${out.job.taskId} em estado ${out.job.state}`,
    );
    const formEl = document.getElementById("ingest-form");
    formEl?.reset();
    document.getElementById("ingest-scope").value = scope;
    await refreshVisible();
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Captura recusada: ${err.message}`);
  }
});

document.getElementById("search-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const query = document.getElementById("search-query").value.trim();
  if (!query) {
    setFieldError("search-query", "err-search-query", "Digite um termo para pesquisar.");
    document.getElementById("search-query")?.focus();
    return;
  }
  setFieldError("search-query", "err-search-query", null);
  const scopeVal = document.getElementById("search-scope")?.value || "";
  const epoch = sessionEpoch;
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
        }),
      }),
    ]);
    if (!isSessionCurrent(epoch)) return;
    renderSearchHits(res);
    renderRelembraHits(memRes);
    const hubMsg = res.abstained
      ? "Hub absteve (sem evidência suficiente no Studio)"
      : `${res.hits.length} evidências do Hub`;
    const memCount = Array.isArray(memRes?.results) ? memRes.results.length : 0;
    announceStatus(`${hubMsg} · ${memCount} memórias Layer 3 no relembra.`);
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Erro na pesquisa: ${err.message}`);
  }
});

document.getElementById("auth-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const tok = document.getElementById("bearer-token-input").value.trim();
  clearProtectedViews();
  setToken(tok);
  if (!tok) {
    announceStatus("Sessão desconectada.");
    return;
  }
  const epoch = sessionEpoch;
  try {
    await connectSession();
  } catch (err) {
    if (epoch !== sessionEpoch) return;
    setToken("");
    clearProtectedViews();
    announceStatus(`Falha de autenticação: ${err.message}`);
  }
});

for (const id of [
  "btn-refresh-inbox",
  "btn-reload-dossiers",
  "btn-reload-facts",
  "btn-reload-wake",
]) {
  document.getElementById(id)?.addEventListener("click", refreshVisible);
}
document.getElementById("btn-run-eval")?.addEventListener("click", async () => {
  const epoch = sessionEpoch;
  announceStatus("Executando suíte de 40 perguntas × 13 categorias...");
  try {
    const out = await apiFetch("/api/eval/run", { method: "POST", body: JSON.stringify({}) });
    if (!isSessionCurrent(epoch)) return;
    renderEvalMetrics(out.report);
    await refreshVisible();
    if (!isSessionCurrent(epoch)) return;
    announceStatus(
      `Avaliação concluída: Hub ${(out.report.bm25Accuracy * 100).toFixed(1)}% vs grep ${(out.report.grepAccuracy * 100).toFixed(1)}% (p=${out.report.mcnemarPValue}).`,
    );
  } catch (err) {
    if (!isSessionCurrent(epoch)) return;
    announceStatus(`Falha ao executar avaliação: ${err.message}`);
  }
});

window.addEventListener("hashchange", () => {
  if (!window.location.hash.startsWith("#token=")) return;
  clearProtectedViews();
  const hashState = consumeTokenFromHash();
  if (!hashState.found) return;
  if (!hashState.hasToken) {
    announceStatus("Sessão desconectada.");
    return;
  }
  const epoch = sessionEpoch;
  void connectSession().catch((err) => {
    if (epoch !== sessionEpoch) return;
    setToken("");
    clearProtectedViews();
    announceStatus(`Token inválido ou expirado: ${err.message}`);
  });
});

if (getToken()) {
  const epoch = sessionEpoch;
  void connectSession().catch((err) => {
    if (epoch !== sessionEpoch) return;
    setToken("");
    clearProtectedViews();
    announceStatus(`Token inválido ou expirado: ${err.message}`);
  });
}
