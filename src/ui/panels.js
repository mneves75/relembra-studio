import {
  chip,
  count,
  el,
  emptyRow,
  emptyState,
  JOB_STATE,
  jobError,
  labelled,
  makeButton,
  modalityLabel,
  setCount,
  setFieldError,
  shortDate,
  skeleton,
  td,
} from "./dom.js";

// Everything outside the overview. The boot document is an inline script and cannot be imported,
// so it hands its session functions to `connectPanels`.
let app;
const zoomDialog = document.getElementById("zoom-dialog");
const zoomBody = document.getElementById("zoom-dialog-body");
const purgeDialog = document.getElementById("purge-dialog");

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

const FRESHNESS = {
  fresh: ["Atualizado", "ok"],
  stale: ["Desatualizado", "warn"],
  superseded: ["Substituído", "warn"],
  unreachable: ["Inacessível", "alert"],
  archived_only: ["Só arquivo", "quiet"],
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

function isActiveJob(j) {
  return j.state === "queued" || j.state === "working" || j.state === "input_required";
}

function setChipCount(id, text) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = text;
  node.hidden = !text;
}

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

/** The inspector needs the same session functions and builders as this module. */
function inspectorContext(epoch) {
  return {
    ...app,
    el,
    makeButton,
    chip,
    labelled,
    shortDate,
    freshnessMap: FRESHNESS,
    sessionEpoch: epoch,
    closeDialog: () => zoomDialog.close(),
  };
}

function openZoom(query) {
  return app.runAction("Não foi possível abrir a evidência", async (epoch) => {
    const target = query.spanId
      ? `spanId=${encodeURIComponent(query.spanId)}`
      : `artifactId=${encodeURIComponent(query.artifactId)}`;
    const [zoom, inspector] = await Promise.all([
      app.apiFetch(`/api/zoom?${target}&requestTicket=1`),
      import("/doc-inspector.js"),
    ]);
    if (!app.isSessionCurrent(epoch)) return;
    inspector.renderZoomContent(zoomBody, zoomDialog, zoom, {
      ...inspectorContext(epoch),
      focusDraftId: query.draftItemId,
    });
  });
}

function openPurgePlan(artifactId) {
  return app.runAction("Não foi possível planejar o apagamento", async (epoch) => {
    const [out, inspector] = await Promise.all([
      app.apiFetch("/api/purge/plan", { method: "POST", body: JSON.stringify({ artifactId }) }),
      import("/doc-inspector.js"),
    ]);
    if (app.isSessionCurrent(epoch)) inspector.openPurgeDialog(out.plan, artifactId, app);
  });
}

async function loadInbox(read) {
  const epoch = app.epoch();
  const { jobs, artifacts, drafts = [] } = await read("/api/inbox");
  if (!app.isSessionCurrent(epoch)) return;

  const jRows = jobs.map((j) => {
    const tr = document.createElement("tr");
    const state = labelled(JOB_STATE, j.state);
    if (isActiveJob(j) && j.progressPct > 0) state.textContent += ` · ${j.progressPct}%`;
    tr.append(
      td("Tarefa", j.taskId.slice(0, 12), "cell-mono"),
      td("Escopo", j.scope),
      td("Tipo", modalityLabel(j.modality)),
      td("Estado", state),
      td("Etapa", jobError(j) || stageLabel(j.stage)),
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
    if (app.canWrite(a.scope)) {
      acts.append(
        makeButton("Revalidar", "btn-ghost", () =>
          app.runAction("Não foi possível revalidar", async (btnEpoch) => {
            const ref = await app.apiFetch(`/api/artifacts/${encodeURIComponent(a.id)}/refresh`, {
              method: "POST",
            });
            if (!app.isSessionCurrent(btnEpoch)) return;
            app.announceStatus(
              `Revalidado: ${FRESHNESS[ref.refresh.freshnessStatus]?.[0] ?? ref.refresh.freshnessStatus}.`,
            );
            await app.refreshVisible();
          }),
        ),
      );
    }
    if (app.isOwner() && app.canOwn(a.scope)) {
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

  setChipCount("drafts-count", drafts.length ? String(drafts.length) : "");
  const dBody = document.getElementById("drafts-tbody");
  if (drafts.length) {
    const mod = await import("/doc-inspector.js");
    if (!app.isSessionCurrent(epoch)) return;
    mod.renderDraftRows(dBody, drafts, { el, td, chip, makeButton, openZoom });
  } else {
    dBody?.replaceChildren(emptyRow(5, "Nenhum rascunho aguardando revisão."));
  }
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
    if (app.canWrite(h.scope)) {
      acts.append(
        makeButton("Propor como fato", "btn-ghost", () =>
          app.runAction("Não foi possível propor o fato", async (btnEpoch) => {
            await app.apiFetch("/api/facts", {
              method: "POST",
              body: JSON.stringify({
                scope: h.scope,
                itemId: h.itemId,
                spanId: h.spanId,
                proposedText: h.text.slice(0, 240),
              }),
            });
            if (!app.isSessionCurrent(btnEpoch)) return;
            app.announceStatus("Fato proposto. Ele aparece em Memória curada até o dono decidir.");
            await app.refreshFacts(btnEpoch);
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

async function loadDossiersAndMatrices(read) {
  const epoch = app.epoch();
  const [dRes, mRes] = await Promise.all([read("/api/dossiers"), read("/api/matrices")]);
  if (!app.isSessionCurrent(epoch)) return;

  const dNodes = dRes.dossiers.map((d) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(
      chip(d.scope),
      labelled(DOSSIER_STATUS, d.status),
      chip(count(d.claims?.length ?? 0, "afirmação", "afirmações")),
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

async function loadFacts(read) {
  const epoch = app.epoch();
  const res = await read("/api/facts");
  if (!app.isSessionCurrent(epoch)) return;
  const nodes = res.facts.map((f) => {
    const card = el("article", "evidence-card");
    const meta = el("div", "evidence-meta");
    meta.append(labelled(FACT_STATUS, f.status), chip(f.scope));
    if (f.subjectName) meta.append(chip(f.subjectName));
    const acts = el("div", "actions-row");
    if (f.status === "proposed" && app.isOwner()) {
      acts.append(
        makeButton("Aprovar e promover", "btn-primary", () =>
          app.runAction("Promoção recusada", async (btnEpoch) => {
            await app.apiFetch(`/api/facts/${encodeURIComponent(f.id)}/approve`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (!app.isSessionCurrent(btnEpoch)) return;
            app.announceStatus("Fato aprovado e promovido à memória curada.");
            await app.refreshVisible();
          }),
        ),
        makeButton("Rejeitar", "btn-secondary", () =>
          app.runAction("Não foi possível rejeitar", async (btnEpoch) => {
            await app.apiFetch(`/api/facts/${encodeURIComponent(f.id)}/reject`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (!app.isSessionCurrent(btnEpoch)) return;
            app.announceStatus("Fato rejeitado.");
            await app.refreshVisible();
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
    app.isOwner() ? res.facts.filter((f) => f.status === "proposed").length : 0,
  );
}

async function loadWake(read) {
  const epoch = app.epoch();
  const box = document.getElementById("wake-output");
  try {
    const wake = await read("/api/relembra/wake");
    if (!app.isSessionCurrent(epoch)) return;
    if (box)
      box.textContent = wake.text || "Ainda não há memórias curadas para entregar aos agentes.";
  } catch (err) {
    if (!app.isSessionCurrent(epoch)) return;
    if (box) box.textContent = `Não foi possível carregar: ${err.message}`;
  }
}

async function loadGovernance(read) {
  const epoch = app.epoch();
  const [polRes, audRes] = await Promise.all([read("/api/policies"), read("/api/audit")]);
  if (!app.isSessionCurrent(epoch)) return;
  const pRows = polRes.policies.map((p) => {
    const tr = document.createElement("tr");
    let action = el("span", "muted-text", app.isOwner() ? "-" : "Só o dono altera");
    if (app.isOwner() && app.canOwn(p.scope)) {
      const nextMode = p.cleanRoomMode === "strict_mit" ? "standard" : "strict_mit";
      action = makeButton(`Mudar para ${cleanRoomLabel(nextMode)}`, "btn-secondary", () =>
        app.runAction("Não foi possível alterar a política", async (btnEpoch) => {
          await app.apiFetch(`/api/policies/${encodeURIComponent(p.scope)}`, {
            method: "PUT",
            body: JSON.stringify({ cleanRoomMode: nextMode }),
          });
          if (!app.isSessionCurrent(btnEpoch)) return;
          app.announceStatus(`Política de ${p.scope} agora é ${cleanRoomLabel(nextMode)}.`);
          await app.refreshVisible();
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

async function loadEvalAndCemetery(read) {
  const epoch = app.epoch();
  const [evRes, cemRes] = await Promise.all([
    app.isOwner() ? read("/api/eval/runs") : Promise.resolve({ runs: [] }),
    read("/api/cemetery"),
  ]);
  if (!app.isSessionCurrent(epoch)) return;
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

async function submitCapture(submitBtn) {
  if (submitBtn?.getAttribute("aria-busy") === "true") return;
  const scope = document.getElementById("ingest-scope").value;
  const modality = document.getElementById("ingest-modality").value || undefined;
  const url = document.getElementById("ingest-url").value.trim();
  const docPath = document.getElementById("ingest-doc-path").value.trim();
  const asDraft = Boolean(document.getElementById("ingest-as-draft").checked);
  const title = document.getElementById("ingest-title").value.trim();
  const text = document.getElementById("ingest-text").value;
  const whySaved = document.getElementById("ingest-why").value;

  const urlErr = validateUrlBeforeSubmit(url);
  setFieldError("ingest-url", "err-ingest-url", urlErr);

  const pathErr =
    asDraft && !docPath
      ? "Informe o caminho para propor rascunho."
      : docPath && url
        ? "Não combine caminho com URL."
        : null;
  setFieldError("ingest-doc-path", "err-ingest-doc-path", pathErr);

  const textErr = !url && !text.trim() ? "Informe uma URL ou escreva a nota." : null;
  setFieldError("ingest-text", "err-ingest-text", textErr);

  const meaningfulWhy = whySaved.replace(/[\s ​﻿]+/g, "");
  const whyErr = meaningfulWhy.length < 12 ? "Digite 12 caracteres sem contar espaços." : null;
  setFieldError("ingest-why", "err-ingest-why", whyErr);

  if (urlErr || pathErr || textErr || whyErr) {
    app.announceStatus(urlErr || pathErr || textErr || whyErr, "error");
    if (urlErr) document.getElementById("ingest-url")?.focus();
    else if (pathErr) document.getElementById("ingest-doc-path")?.focus();
    else if (textErr) document.getElementById("ingest-text")?.focus();
    else document.getElementById("ingest-why")?.focus();
    return;
  }

  submitBtn?.setAttribute("aria-busy", "true");
  const epoch = app.epoch();
  const releaseLiveRefresh = app.holdLiveRefresh();
  try {
    const out = await app.apiFetch("/api/ingest", {
      method: "POST",
      body: JSON.stringify({
        scope,
        modality,
        docPath: docPath || undefined,
        asDraft: asDraft || undefined,
        url: url || undefined,
        title: title || undefined,
        text: text.trim() ? text : undefined,
        whySaved,
      }),
    });
    if (!app.isSessionCurrent(epoch)) return;
    app.announceStatus(
      out.draft
        ? `Rascunho proposto: ${out.draft.path || out.artifact.canonicalKey}`
        : out.artifact
          ? `Salvo no acervo: ${out.artifact.canonicalKey}`
          : `Captura na fila (tarefa ${out.job.taskId.slice(0, 12)}). Acompanhe em Fila de tarefas.`,
    );
    document.getElementById("ingest-form")?.reset();
    document.getElementById("ingest-scope").value = scope;
    await app.refreshVisible(true);
  } catch (err) {
    if (!app.isSessionCurrent(epoch)) return;
    app.announceStatus(`Captura recusada: ${err.message}`, "error");
  } finally {
    submitBtn?.removeAttribute("aria-busy");
    releaseLiveRefresh();
  }
}

async function submitSearch() {
  const query = document.getElementById("search-query").value.trim();
  if (!query) {
    setFieldError("search-query", "err-search-query", "Digite o que procura.");
    document.getElementById("search-query")?.focus();
    return;
  }
  setFieldError("search-query", "err-search-query", null);
  const scopeVal = document.getElementById("search-scope")?.value || "";
  const epoch = app.epoch();
  document.getElementById("search-results-list")?.replaceChildren(skeleton(), skeleton());
  document.getElementById("relembra-results-list")?.replaceChildren(skeleton());
  try {
    const [res, memRes] = await Promise.all([
      app.apiFetch("/api/search", {
        method: "POST",
        body: JSON.stringify({
          query,
          ...(scopeVal ? { scopes: [scopeVal] } : {}),
          mode: document.getElementById("search-mode").value,
          freshness: document.getElementById("search-freshness").value,
        }),
      }),
      app.apiFetch("/api/relembra/find", {
        method: "POST",
        body: JSON.stringify({
          query,
          ...(scopeVal ? { scope: scopeVal } : {}),
          includeText: false,
        }),
      }),
    ]);
    if (!app.isSessionCurrent(epoch)) return;
    renderSearchHits(res);
    renderRelembraHits(memRes);
    const memCount = Array.isArray(memRes?.results) ? memRes.results.length : 0;
    app.announceStatus(
      `${res.abstained ? "Sem evidência suficiente no acervo" : `${count(res.hits.length, "trecho", "trechos")} no acervo`} · ${count(memCount, "memória curada", "memórias curadas")}.`,
    );
  } catch (err) {
    if (!app.isSessionCurrent(epoch)) return;
    document.getElementById("search-results-list")?.replaceChildren();
    document.getElementById("relembra-results-list")?.replaceChildren();
    app.announceStatus(`Erro na pesquisa: ${err.message}`, "error");
  }
}

async function runEvaluation(btn) {
  if (btn.getAttribute("aria-busy") === "true") return;
  btn.setAttribute("aria-busy", "true");
  const epoch = app.epoch();
  app.announceStatus("Executando a suíte de 40 perguntas em 13 categorias…");
  try {
    const out = await app.apiFetch("/api/eval/run", { method: "POST", body: JSON.stringify({}) });
    if (!app.isSessionCurrent(epoch)) return;
    renderEvalMetrics(out.report);
    await app.refreshVisible();
    if (!app.isSessionCurrent(epoch)) return;
    app.announceStatus(
      `Avaliação concluída: Hub ${pct(out.report.bm25Accuracy)} contra grep ${pct(out.report.grepAccuracy)} (p=${out.report.mcnemarPValue}).`,
    );
  } catch (err) {
    if (!app.isSessionCurrent(epoch)) return;
    app.announceStatus(`A avaliação falhou: ${err.message}`, "error");
  } finally {
    btn.removeAttribute("aria-busy");
  }
}

/** Drop everything the previous session could see. */
function reset() {
  zoomBody.replaceChildren();
  document.getElementById("purge-plan-summary").textContent = "";
  document.getElementById("purge-token-input").value = "";
  setFieldError("purge-token-input", "err-purge-token", null);
  zoomDialog.close();
  purgeDialog.close();
  renderEvalMetrics(null);
}

export function connectPanels(context) {
  app = context;
  document.getElementById("zoom-close-btn").addEventListener("click", () => zoomDialog.close());
  document.getElementById("purge-cancel-btn").addEventListener("click", () => purgeDialog.close());
  return {
    loadInbox,
    loadDossiersAndMatrices,
    loadFacts,
    loadWake,
    loadGovernance,
    loadEvalAndCemetery,
    openZoom,
    submitCapture,
    submitSearch,
    runEvaluation,
    reset,
  };
}
