import "@ui-sdk/web/tabs";

const STORAGE_THEME_KEY = "studio-theme";
const STORAGE_TOKEN_KEY = "studio-bearer-token";

function getToken() {
  return sessionStorage.getItem(STORAGE_TOKEN_KEY) || "";
}

function setToken(tok) {
  if (tok) sessionStorage.setItem(STORAGE_TOKEN_KEY, tok);
  else sessionStorage.removeItem(STORAGE_TOKEN_KEY);
}

if (window.location.hash.startsWith("#token=")) {
  const rawToken = window.location.hash.slice("#token=".length);
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  try {
    setToken(decodeURIComponent(rawToken));
  } catch {
    setToken(rawToken);
  }
}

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
  const res = await fetch(path, { ...options, headers });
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

// ---------------------------------------------------------------- Lazy UI Chunks
let dialogsModPromise = null;
function loadDialogs() {
  if (!dialogsModPromise) {
    dialogsModPromise = import("./ui-dialogs.js");
  }
  return dialogsModPromise;
}

let agentModPromise = null;
function loadAgentBridge() {
  if (!agentModPromise) {
    agentModPromise = import("./ui-agent.js").then((m) => m.mountStudioAgent());
  }
  return agentModPromise;
}
Object.assign(window, { enableStudioAgent: loadAgentBridge });

if (
  document.modelContext ||
  navigator.modelContext ||
  new URLSearchParams(window.location.search).has("agent")
) {
  void loadAgentBridge();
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

const workspaceTabs = document.getElementById("workspace-tabs");
workspaceTabs?.addEventListener("valuechange", (ev) => {
  if (ev.detail?.value === "sessions" && getToken()) {
    void loadSessionsAndDescribe();
  }
});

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

function makeMetricBoxes(container, items) {
  if (!container) return;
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
  container.replaceChildren(...nodes);
}

// ---------------------------------------------------------------- Modal Launchers (Lazy @ui-sdk/web/dialog & alert-dialog)
async function openZoom(query) {
  try {
    const qs = query.spanId
      ? `spanId=${encodeURIComponent(query.spanId)}&requestTicket=1`
      : `artifactId=${encodeURIComponent(query.artifactId)}&requestTicket=1`;
    const [zoom, dialogs] = await Promise.all([apiFetch(`/api/zoom?${qs}`), loadDialogs()]);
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
            try {
              const resp = await fetch(`/tickets/${encodeURIComponent(ticket.ticketId)}`, {
                headers: { Authorization: `Bearer ${getToken()}` },
              });
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
              const blob = await resp.blob();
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
              announceStatus(`Anexo baixado (${blob.size} bytes). Ticket invalidado após leitura.`);
            } catch (err) {
              announceStatus(`Erro ao baixar ticket: ${err.message}`);
            }
          },
        ),
      );
      nodes.push(dlRow);
    }

    dialogs.openZoomDialog(nodes);
  } catch (err) {
    announceStatus(`Falha ao abrir Zoom: ${err.message}`);
  }
}

async function openPurgePlan(artifactId) {
  try {
    const [out, dialogs] = await Promise.all([
      apiFetch("/api/purge/plan", {
        method: "POST",
        body: JSON.stringify({ artifactId }),
      }),
      loadDialogs(),
    ]);
    const plan = out.plan;
    dialogs.openPurgeDialog({
      title: "Confirmar apagamento verificável",
      summaryText: `Artefato ${plan.canonicalKey} (${plan.itemsCount} itens, ${plan.spansCount} spans, ${plan.envelopesCount} envelopes criptografados). Digite exatamente: ${plan.confirmToken}`,
      confirmToken: plan.confirmToken,
      requireTokenInput: true,
      confirmLabel: "Executar purga 4-estados",
      onConfirm: async (tokenVal) => {
        const res = await apiFetch("/api/purge/execute", {
          method: "POST",
          body: JSON.stringify({ artifactId, confirmToken: tokenVal }),
        });
        announceStatus(
          `Purga concluída: estado=${res.receipt.stateReached}, checkpoint WAL=${JSON.stringify(res.receipt.walCheckpoint)}.`,
        );
        await refreshAll();
      },
    });
  } catch (err) {
    announceStatus(`Falha ao planejar purga: ${err.message}`);
  }
}

async function openSessionPurge(session) {
  try {
    const dialogs = await loadDialogs();
    dialogs.openPurgeDialog({
      title: "Purgar log de sessão L2",
      summaryText: `Apagar definitivamente a sessão "${session.externalSessionId}" (${session.scope}, ${session.turnCount} turnos) e todos os spans indexados?`,
      requireTokenInput: false,
      confirmLabel: "Purgar sessão L2",
      onConfirm: async () => {
        await apiFetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
        announceStatus(`Sessão ${session.externalSessionId} purgada do índice L2.`);
        document.getElementById("session-turns-list")?.replaceChildren();
        await loadSessionsAndDescribe();
      },
    });
  } catch (err) {
    announceStatus(`Falha ao purgar sessão: ${err.message}`);
  }
}

// ---------------------------------------------------------------- Data Loaders
async function loadInbox() {
  const [jobsRes, artRes] = await Promise.all([
    apiFetch("/api/jobs?limit=40"),
    apiFetch("/api/artifacts?limit=50"),
  ]);

  const jobRows = jobsRes.jobs.map((j) => {
    const tr = document.createElement("tr");
    tr.append(
      td("Tarefa", j.taskId.slice(0, 12)),
      td("Escopo", j.scope),
      td("Modalidade", j.modality),
      td("Estado", j.state),
      td("Estágio", j.stage || "-"),
    );
    return tr;
  });
  document.getElementById("jobs-tbody")?.replaceChildren(...jobRows);

  const artRows = artRes.artifacts.map((a) => {
    const acts = document.createElement("div");
    acts.className = "actions-row";
    acts.append(
      makeButton("Zoom", "btn-secondary", () => void openZoom({ artifactId: a.id })),
      makeButton("Purgar", "btn-danger", () => void openPurgePlan(a.id)),
    );
    const tr = document.createElement("tr");
    tr.append(
      td("Chave", a.canonicalKey),
      td("Título", a.title),
      td("Modalidade", a.modality),
      td("Licença", a.licenseSpdx || "-"),
      td("Estado", `${a.freshnessStatus} · ${a.cleanRoomTier}`),
      td("Ações", acts),
    );
    return tr;
  });
  document.getElementById("artifacts-tbody")?.replaceChildren(...artRows);
}

function renderSearchHits(res) {
  const container = document.getElementById("search-results-list");
  if (!container) return;
  if (!res.hits || res.hits.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted-text";
    empty.textContent = res.abstained
      ? `Abstenção segura acionada (${res.abstentionReason || "sem evidência suficiente"}).`
      : "Nenhum trecho encontrado no escopo autorizado.";
    container.replaceChildren(empty);
    return;
  }

  const cards = res.hits.map((h) => {
    const card = document.createElement("div");
    card.className = "evidence-card";
    const meta = document.createElement("div");
    meta.className = "evidence-meta";
    meta.textContent = `${h.citation} | score=${h.score.toFixed(3)} | ${h.freshnessStatus} | ${h.cleanRoomTier}`;
    const body = document.createElement("p");
    body.className = "evidence-text";
    body.textContent = h.text;
    const acts = document.createElement("div");
    acts.className = "actions-row";
    acts.append(
      makeButton("Zoom completo", "btn-secondary", () => void openZoom({ spanId: h.spanId })),
      makeButton("Propor candidato relembra", "btn-secondary", async () => {
        try {
          await apiFetch("/api/facts/propose", {
            method: "POST",
            body: JSON.stringify({
              scope: h.scope,
              subjectName: h.title.slice(0, 60),
              predicate: "noted_from_hub",
              objectText: h.text.replace(/\s+/g, " ").trim().slice(0, 220),
              supportingSpanIds: [h.spanId],
            }),
          });
          announceStatus("Candidato a fato enviado para fila de promoção.");
          await loadFacts();
        } catch (err) {
          announceStatus(`Erro ao propor fato: ${err.message}`);
        }
      }),
    );
    card.replaceChildren(meta, body, acts);
    return card;
  });
  container.replaceChildren(...cards);
}

async function loadSessionTurns(sessionId) {
  const container = document.getElementById("session-turns-list");
  if (!container) return;
  try {
    const out = await apiFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns?limit=60&budgetBytes=32000`,
    );
    if (!out.turns || out.turns.length === 0) {
      const p = document.createElement("p");
      p.className = "muted-text";
      p.textContent = "Sessão sem turnos dentro do orçamento atual.";
      container.replaceChildren(p);
      return;
    }
    const cards = out.turns.map((t) => {
      const card = document.createElement("div");
      card.className = "evidence-card";
      const meta = document.createElement("div");
      meta.className = "evidence-meta";
      meta.textContent = `#${t.turnIndex} · ${t.role} · escopo=${t.scope}`;
      const txt = document.createElement("p");
      txt.className = "evidence-text";
      txt.textContent = t.content;
      card.replaceChildren(meta, txt);
      return card;
    });
    container.replaceChildren(...cards);
  } catch (err) {
    announceStatus(`Falha ao ler turnos da sessão: ${err.message}`);
  }
}

async function loadSessionsAndDescribe() {
  const [desc, listRes] = await Promise.all([
    apiFetch("/api/describe"),
    apiFetch("/api/sessions?limit=40"),
  ]);

  const totals = desc.totals || {};
  makeMetricBoxes(document.getElementById("l0-describe-strip"), [
    ["Escopos legíveis", String((desc.scopes || []).length)],
    ["Artefatos", String(totals.artifactCount ?? 0)],
    ["Spans", String(totals.spanCount ?? 0)],
    ["Sessões L2", String(totals.sessionCount ?? 0)],
    ["Turnos L2", String(totals.turnCount ?? 0)],
  ]);

  const sRows = (listRes.sessions || []).map((s) => {
    const acts = document.createElement("div");
    acts.className = "actions-row";
    acts.append(
      makeButton("Turnos", "btn-secondary", () => void loadSessionTurns(s.id)),
      makeButton("Purgar", "btn-danger", () => void openSessionPurge(s)),
    );
    const tr = document.createElement("tr");
    tr.append(
      td("Sessão", s.externalSessionId),
      td("Escopo", s.scope),
      td("Agente", s.agentName || "-"),
      td("Turnos", String(s.turnCount)),
      td("Ações", acts),
    );
    return tr;
  });
  document.getElementById("sessions-tbody")?.replaceChildren(...sRows);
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
  const [dRes, mRes] = await Promise.all([apiFetch("/api/dossiers"), apiFetch("/api/matrices")]);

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
  const res = await apiFetch("/api/facts");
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
          try {
            await apiFetch(`/api/facts/${encodeURIComponent(f.id)}/approve`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            announceStatus("Fato aprovado pelo proprietário e promovido ao relembra.");
            await loadFacts();
            await loadWake();
          } catch (err) {
            announceStatus(`Promoção recusada: ${err.message}`);
          }
        }),
        makeButton("Rejeitar", "btn-secondary", async () => {
          await apiFetch(`/api/facts/${encodeURIComponent(f.id)}/reject`, {
            method: "POST",
            body: JSON.stringify({}),
          });
          await loadFacts();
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
  try {
    const wake = await apiFetch("/api/relembra/wake");
    const box = document.getElementById("wake-output");
    if (box) box.textContent = wake.text || "(vazio)";
  } catch (err) {
    const box = document.getElementById("wake-output");
    if (box) box.textContent = `Erro: ${err.message}`;
  }
}

async function loadGovernance() {
  const [polRes, audRes] = await Promise.all([apiFetch("/api/policies"), apiFetch("/api/audit")]);
  const pRows = polRes.policies.map((p) => {
    const tr = document.createElement("tr");
    const nextMode = p.cleanRoomMode === "strict_mit" ? "standard" : "strict_mit";
    const btn = makeButton(`Alternar (${nextMode})`, "btn-secondary", async () => {
      try {
        await apiFetch(`/api/policies/${encodeURIComponent(p.scope)}`, {
          method: "PUT",
          body: JSON.stringify({ cleanRoomMode: nextMode }),
        });
        announceStatus(`Política de ${p.scope} alterada para ${nextMode}.`);
        await loadGovernance();
      } catch (err) {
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
  if (!report) return;
  makeMetricBoxes(document.getElementById("eval-summary"), [
    ["Perguntas", String(report.totalQuestions)],
    ["Acurácia Hub", `${(report.bm25Accuracy * 100).toFixed(1)}%`],
    ["Baseline grep", `${(report.grepAccuracy * 100).toFixed(1)}%`],
    ["Precisão citação", `${(report.citationPrecision * 100).toFixed(1)}%`],
    ["Abstenção F1", report.abstentionF1.toFixed(3)],
    ["Injeções CaMeL", String(report.camelInjectionsExecuted)],
    ["Vazamentos clean-room", String(report.cleanRoomLeaks)],
    ["McNemar p", String(report.mcnemarPValue)],
  ]);
}

async function loadEvalAndCemetery() {
  const [evRes, cemRes] = await Promise.all([
    apiFetch("/api/eval/runs"),
    apiFetch("/api/cemetery"),
  ]);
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

async function refreshAll() {
  if (!getToken()) return;
  await Promise.all([
    loadInbox(),
    loadSessionsAndDescribe(),
    loadDossiersAndMatrices(),
    loadFacts(),
    loadWake(),
    loadGovernance(),
    loadEvalAndCemetery(),
  ]);
}

async function connectSession() {
  const [me, stats] = await Promise.all([
    apiFetch("/api/me"),
    apiFetch("/api/relembra/stats").catch(() => null),
  ]);
  syncScopeOptions(me);
  const memSummary = stats
    ? ` · ${stats.liveMemories} memórias Layer 3 (${stats.scopesCount} escopos)`
    : "";
  announceStatus(`Conectado como ${me.id} (${me.actorKind} · ${me.cleanRoomMode}${memSummary}).`);
  await refreshAll();
  void connectSse();
}

// ---------------------------------------------------------------- SSE Stream via Fetch
let sseController = null;

function clearProtectedViews() {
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
    "sessions-tbody",
    "session-hits-list",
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
  document.getElementById("l0-describe-strip")?.replaceChildren();
  const wakeBox = document.getElementById("wake-output");
  if (wakeBox) wakeBox.textContent = "Conecte um Bearer token para visualizar memórias.";
  if (dialogsModPromise) {
    void dialogsModPromise.then((d) => {
      d.closeZoomDialog();
      d.closePurgeDialog();
    });
  }
}

async function connectSse() {
  if (sseController) sseController.abort();
  const token = getToken();
  if (!token) return;
  sseController = new AbortController();
  try {
    const res = await fetch("/api/events", {
      headers: { Authorization: `Bearer ${token}` },
      signal: sseController.signal,
    });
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
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes("\n\n")) {
        const frames = buf.split("\n\n");
        buf = frames.pop() || "";
        for (const frame of frames) {
          if (frame.includes("event: upsert") || frame.includes("event: purge")) {
            void refreshAll();
          }
        }
      }
    }
  } catch {
    if (sseIndicator) {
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
    announceStatus(
      out.artifact
        ? `Artefato salvo: ${out.artifact.canonicalKey}`
        : `Tarefa ${out.job.taskId} em estado ${out.job.state}`,
    );
    document.getElementById("ingest-form")?.reset();
    document.getElementById("ingest-scope").value = scope;
    await refreshAll();
  } catch (err) {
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
    renderSearchHits(res);
    renderRelembraHits(memRes);
    const hubMsg = res.abstained
      ? "Hub absteve (sem evidência suficiente no Studio)"
      : `${res.hits.length} evidências do Hub`;
    const memCount = Array.isArray(memRes?.results) ? memRes.results.length : 0;
    announceStatus(`${hubMsg} · ${memCount} memórias Layer 3 no relembra.`);
  } catch (err) {
    announceStatus(`Erro na pesquisa: ${err.message}`);
  }
});

document.getElementById("session-search-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const query = document.getElementById("session-search-query").value.trim();
  if (!query) {
    setFieldError(
      "session-search-query",
      "err-session-query",
      "Informe palavras para buscar nos turnos L2.",
    );
    document.getElementById("session-search-query")?.focus();
    return;
  }
  setFieldError("session-search-query", "err-session-query", null);
  const scopeVal = document.getElementById("session-search-scope")?.value;
  try {
    const res = await apiFetch("/api/sessions/search", {
      method: "POST",
      body: JSON.stringify({
        query,
        scopes: scopeVal ? [scopeVal] : undefined,
        limit: 20,
      }),
    });
    const list = document.getElementById("session-hits-list");
    if (list) {
      const hits = res.hits || [];
      if (hits.length === 0) {
        const p = document.createElement("p");
        p.className = "muted-text";
        p.textContent = "Nenhum turno correspondente encontrado.";
        list.replaceChildren(p);
      } else {
        const cards = hits.map((h) => {
          const card = document.createElement("div");
          card.className = "evidence-card";
          const meta = document.createElement("div");
          meta.className = "evidence-meta";
          meta.textContent = `${h.externalSessionId} · turno #${h.turnIndex} (${h.role}) · score=${Number(h.score).toFixed(3)}`;
          const txt = document.createElement("p");
          txt.className = "evidence-text";
          txt.textContent = h.content;
          const acts = document.createElement("div");
          acts.className = "actions-row";
          acts.append(
            makeButton("Abrir sessão", "btn-secondary", () => void loadSessionTurns(h.sessionId)),
          );
          card.replaceChildren(meta, txt, acts);
          return card;
        });
        list.replaceChildren(...cards);
      }
    }
    announceStatus(`${(res.hits || []).length} turnos L2 encontrados.`);
  } catch (err) {
    announceStatus(`Erro na busca de sessões: ${err.message}`);
  }
});

document.getElementById("auth-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const tok = document.getElementById("bearer-token-input").value.trim();
  setToken(tok);
  if (!tok) {
    clearProtectedViews();
    announceStatus("Sessão desconectada.");
    return;
  }
  try {
    await connectSession();
  } catch (err) {
    setToken("");
    clearProtectedViews();
    announceStatus(`Falha de autenticação: ${err.message}`);
  }
});

document.getElementById("btn-refresh-inbox")?.addEventListener("click", () => void refreshAll());
document
  .getElementById("btn-reload-sessions")
  ?.addEventListener("click", () => void loadSessionsAndDescribe());
document
  .getElementById("btn-reload-dossiers")
  ?.addEventListener("click", () => void loadDossiersAndMatrices());
document.getElementById("btn-reload-facts")?.addEventListener("click", () => void loadFacts());
document.getElementById("btn-reload-wake")?.addEventListener("click", () => void loadWake());
document.getElementById("btn-run-eval")?.addEventListener("click", async () => {
  announceStatus("Executando suíte de 44 perguntas × 15 categorias...");
  try {
    const out = await apiFetch("/api/eval/run", { method: "POST", body: JSON.stringify({}) });
    renderEvalMetrics(out.report);
    await loadEvalAndCemetery();
    announceStatus(
      `Avaliação concluída: Hub ${(out.report.bm25Accuracy * 100).toFixed(1)}% vs grep ${(out.report.grepAccuracy * 100).toFixed(1)}% (p=${out.report.mcnemarPValue}).`,
    );
  } catch (err) {
    announceStatus(`Falha ao executar avaliação: ${err.message}`);
  }
});

if (getToken()) {
  void connectSession().catch((err) => {
    setToken("");
    clearProtectedViews();
    announceStatus(`Token inválido ou expirado: ${err.message}`);
  });
}
