(() => {
  // biome-ignore lint/suspicious/noRedundantUseStrict: classic non-module script for file:// compatibility
  "use strict";

  const THEME_KEY = "relembra-studio-site-theme";
  const metaScheme = document.querySelector('meta[name="color-scheme"]');
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

  function getStoredTheme() {
    try {
      const value = localStorage.getItem(THEME_KEY);
      return value === "light" || value === "dark" ? value : null;
    } catch {
      return null;
    }
  }

  function applyThemeMeta(value) {
    if (metaScheme) metaScheme.setAttribute("content", value ?? "light dark");
  }

  const themeToggle = document.getElementById("theme-toggle");
  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      const systemScheme = darkQuery.matches ? "dark" : "light";
      const renderedScheme = getStoredTheme() ?? systemScheme;
      const target = renderedScheme === "dark" ? "light" : "dark";
      try {
        if (target === systemScheme) {
          localStorage.removeItem(THEME_KEY);
          applyThemeMeta(null);
        } else {
          localStorage.setItem(THEME_KEY, target);
          applyThemeMeta(target);
        }
      } catch {
        applyThemeMeta(target === systemScheme ? null : target);
      }
    });
  }

  window.addEventListener("storage", (event) => {
    if (event.key === THEME_KEY) {
      applyThemeMeta(event.newValue === "light" || event.newValue === "dark" ? event.newValue : null);
    }
  });

  // Invoker Commands (--copy, --toggle-all) with single-path fallback
  const copyTimers = new WeakMap();
  let lastAnnouncement = "";

  function reportCopy(button, ok) {
    const tip = button.nextElementSibling;
    if (!tip) return;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    let message = ok ? "Copiado" : "Falha ao copiar";
    if (message === lastAnnouncement) message += "\u00A0";
    lastAnnouncement = message;
    tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    requestAnimationFrame(() => {
      tip.textContent = message;
    });
    copyTimers.set(
      button,
      setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        tip.textContent = "";
      }, 2000),
    );
  }

  function legacyCopy(text) {
    const previousFocus = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.className = "sr-only";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === "function") {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  async function runCopy(button, target) {
    const text = target.matches("input, textarea") ? target.value : target.innerText.trim();
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error("clipboard_unavailable");
      }
      reportCopy(button, true);
    } catch {
      try {
        if (legacyCopy(text)) {
          reportCopy(button, true);
          return;
        }
      } catch {
        // Fall through to visible failure feedback.
      }
      reportCopy(button, false);
    }
  }

  function runToggleAll(source, container) {
    const expand = source.getAttribute("aria-expanded") !== "true";
    for (const item of container.querySelectorAll(":scope > details")) {
      item.open = expand;
    }
    source.setAttribute("aria-expanded", String(expand));
  }

  function handleCommand(event) {
    const command = event.command;
    const source = event.source;
    const target = event.target;
    if (!source || !target) return;
    if (command === "--copy") {
      runCopy(source, target);
    } else if (command === "--toggle-all") {
      runToggleAll(source, target);
    }
  }

  if ("CommandEvent" in window) {
    document.addEventListener("command", handleCommand, { capture: true });
  } else {
    document.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      const button = event.target.closest("button[command][commandfor]");
      if (!button) return;
      const target = document.getElementById(button.getAttribute("commandfor") || "");
      if (!target) return;
      handleCommand({
        command: button.getAttribute("command"),
        source: button,
        target,
      });
    });
  }

  document.addEventListener(
    "toggle",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      const container = target.parentElement;
      if (!container || !container.id) return;
      const button = document.querySelector(
        `[command="--toggle-all"][commandfor="${CSS.escape(container.id)}"]`,
      );
      if (!button) return;
      const items = Array.from(container.querySelectorAll(":scope > details"));
      button.setAttribute("aria-expanded", String(items.every((item) => item.open)));
    },
    { capture: true },
  );

  // Mobile navigation disclosure: close on link click or Escape
  const mobileNav = document.getElementById("mobile-nav");
  if (mobileNav instanceof HTMLDetailsElement) {
    mobileNav.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest("a")) {
        mobileNav.open = false;
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && mobileNav.open) {
        mobileNav.open = false;
        mobileNav.querySelector("summary")?.focus();
      }
    });
  }

  // Hero 3-layer architecture explorer
  const LAYER_DATA = {
    "1": {
      title: "Camada 1: Evidência bruta e documentos vivos",
      summary:
        "Guarda artigos web, PDFs/arXiv, vídeos com transcrição, repositórios GitHub e documentos versionados doc:* com motivo obrigatório (--why >= 12 caracteres).",
      guard: "Proxy anti-SSRF, firewall SPDX fail-closed e cofre AES-256-GCM (0700)",
      surfaces: "add, doc put/propose, kb_ingest, kb_doc, export/import-dir",
      storage: "SQLite WAL (synchronous=FULL, secure_delete=ON) + snapshots cifrados",
    },
    "2": {
      title: "Camada 2: Busca escopada, dossiês e matrizes",
      summary:
        "Recupera trechos (spans) exatos com BM25 + trigram (e RRF híbrida opcional), mantendo rascunhos fora do índice e marcando dossiês como desatualizados via triggers SQL.",
      guard: "Filtro de escopo e licença antes do ranking; dossiês auto-stale",
      surfaces: "search, brief, kb_search, kb_brief, kb_zoom, kb_compare, kb_dossier",
      storage: "span_fts + triggers relacionais de frescor e revisão imutável",
    },
    "3": {
      title: "Camada 3: Memória curada no relembra",
      summary:
        "Apenas o dono humano promove candidatos da pesquisa (trust: owner), fixa notas ou executa supersede; agentes podem gravar apenas note (trust: agent).",
      guard: "Reserva única por promoção; membros/agentes só propõem candidatos",
      surfaces: "wake, find, brief, note, retract, supersede, kb_promote_candidate",
      storage: "Tabelas Layer 3 do relembra@1.0.0-beta.15 no mesmo arquivo SQLite",
    },
  };

  const layerButtons = Array.from(document.querySelectorAll("[data-layer]"));
  const layerTitle = document.getElementById("layer-readout-title");
  const layerSummary = document.getElementById("layer-readout-summary");
  const layerGuard = document.getElementById("layer-readout-guard");
  const layerSurfaces = document.getElementById("layer-readout-surfaces");
  const layerStorage = document.getElementById("layer-readout-storage");

  function setLayer(id) {
    const info = LAYER_DATA[id];
    if (!info) return;
    for (const btn of layerButtons) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-layer") === id));
    }
    if (layerTitle) layerTitle.textContent = info.title;
    if (layerSummary) layerSummary.textContent = info.summary;
    if (layerGuard) layerGuard.textContent = info.guard;
    if (layerSurfaces) layerSurfaces.textContent = info.surfaces;
    if (layerStorage) layerStorage.textContent = info.storage;
  }

  for (const btn of layerButtons) {
    btn.addEventListener("click", () => {
      setLayer(btn.getAttribute("data-layer") || "1");
    });
  }

  // Workflow tabs (#como-usar)
  const tablist = document.getElementById("workflow-tablist");
  const tabs = tablist ? Array.from(tablist.querySelectorAll('[role="tab"]')) : [];
  const panels = Array.from(document.querySelectorAll(".tab-panels > [role='tabpanel']"));
  const hasFocusGroup = Object.hasOwn(HTMLElement.prototype, "focusGroup");

  function selectTab(selectedTab, shouldScroll = true) {
    const targetId = selectedTab.id;
    for (const tab of tabs) {
      const isSelected = tab === selectedTab;
      tab.setAttribute("aria-selected", String(isSelected));
      tab.toggleAttribute("focusgroupstart", isSelected);
      if (!hasFocusGroup) tab.tabIndex = isSelected ? 0 : -1;
    }
    for (const panel of panels) {
      const isMatch = panel.getAttribute("aria-labelledby") === targetId;
      panel.hidden = isMatch ? false : "until-found";
    }
    if (shouldScroll) {
      selectedTab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  for (const tab of tabs) {
    if (!hasFocusGroup) {
      tab.tabIndex = tab.getAttribute("aria-selected") === "true" ? 0 : -1;
    }
    tab.addEventListener("click", () => selectTab(tab));
    tab.addEventListener("keydown", (event) => {
      const index = tabs.indexOf(tab);
      let nextIndex = -1;
      if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
      else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = tabs.length - 1;
      if (nextIndex >= 0) {
        event.preventDefault();
        const nextTab = tabs[nextIndex];
        selectTab(nextTab);
        nextTab.focus();
      }
    });
  }

  for (const panel of panels) {
    panel.addEventListener("beforematch", () => {
      const ownerId = panel.getAttribute("aria-labelledby");
      const ownerTab = tabs.find((t) => t.id === ownerId);
      if (ownerTab) selectTab(ownerTab, false);
    });
  }

  // Interactive local Second Brain simulator (client-only, zero network calls)
  const PERMISSIVE_SPDX = new Set([
    "MIT",
    "MIT-0",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "BSD-3-Clause-Clear",
    "ISC",
    "0BSD",
    "UNLICENSE",
    "CC0-1.0",
    "Zlib",
    "BSL-1.0",
  ]);

  function initialRecords() {
    return [
      {
        id: "art_fts5",
        kind: "Artigo web",
        title: "SQLite FTS5 e trigram em índices locais",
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
        promoted: false,
      },
      {
        id: "art_doc_mcp",
        kind: "Documento vivo (doc:*)",
        title: "doc:guia-mcp.md",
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
        promoted: false,
      },
      {
        id: "art_acme",
        kind: "Nota local",
        title: "Reunião confidencial: contrato Acme",
        source: "doc:acme/escopo.md",
        scope: "cliente/acme",
        license: "MIT",
        tier: "strict_mit",
        revision: 2,
        status: "live",
        spans: 3,
        why: "Registro isolado fora do escopo research/ia do agente",
        excerpt: "Requisitos contratuais exclusivos do escopo cliente/acme; invisíveis para research/ia.",
        promoted: false,
      },
    ];
  }

  let records = initialRecords();
  let principal = "owner";
  let nextSeq = 1;

  const form = document.getElementById("sim-capture-form");
  const kindInput = document.getElementById("sim-kind");
  const sourceInput = document.getElementById("sim-source");
  const licenseInput = document.getElementById("sim-license");
  const scopeInput = document.getElementById("sim-scope");
  const whyInput = document.getElementById("sim-why");
  const draftInput = document.getElementById("sim-as-draft");
  const verdictBox = document.getElementById("sim-capture-verdict");
  const verdictTitle = document.getElementById("sim-verdict-title");
  const verdictDetail = document.getElementById("sim-verdict-detail");
  const searchInput = document.getElementById("sim-search");
  const resultsList = document.getElementById("sim-results");
  const resultsMeta = document.getElementById("sim-results-meta");
  const receiptTitle = document.getElementById("sim-receipt-title");
  const receiptBody = document.getElementById("sim-receipt-body");
  const principalButtons = Array.from(document.querySelectorAll("[data-principal]"));
  const resetBtn = document.getElementById("sim-reset");

  function setVerdict(state, title, detail) {
    if (!verdictBox || !verdictTitle || !verdictDetail) return;
    verdictBox.setAttribute("data-state", state);
    verdictTitle.textContent = title;
    verdictDetail.textContent = detail;
  }

  function setReceipt(title, body) {
    if (receiptTitle) receiptTitle.textContent = title;
    if (receiptBody) receiptBody.textContent = body;
  }

  function isBlockedIpv4(host) {
    const parts = host.split(".");
    if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
    const nums = parts.map(Number);
    if (nums.some((n) => n < 0 || n > 255)) return "IP inválido";
    const [a, b] = nums;
    if (a === 127) return "loopback 127.0.0.0/8";
    if (a === 10) return "rede privada RFC1918 10.0.0.0/8";
    if (a === 172 && b >= 16 && b <= 31) return "rede privada RFC1918 172.16.0.0/12";
    if (a === 192 && b === 168) return "rede privada RFC1918 192.168.0.0/16";
    if (a === 100 && b >= 64 && b <= 127) return "Tailscale CGNAT 100.64.0.0/10";
    if (a === 169 && b === 254) return "link-local 169.254.0.0/16";
    if (a === 0) return "rede não roteável 0.0.0.0/8";
    return null;
  }

  function checkUrlSsrf(raw) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return "URL inválida. Informe http:// ou https:// com host público.";
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `Esquema bloqueado (${parsed.protocol}). Apenas http: e https: passam pelo proxy.`;
    }
    if (parsed.username || parsed.password) {
      return "URL com userinfo (@) bloqueada pelo guarda anti-SSRF.";
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".ts.net")) {
      return `Host interno bloqueado (${host}).`;
    }
    if (host.startsWith("[") || host.includes(":")) {
      return "Endereço IPv6 literal recusado nesta simulação (loopback/ULA/NAT64 bloqueados no proxy).";
    }
    const ipReason = isBlockedIpv4(host);
    if (ipReason) {
      return `IP bloqueado pelo resolveAndPinFetch: ${ipReason}.`;
    }
    return null;
  }

  function checkDocPath(raw) {
    const cleaned = raw.startsWith("doc:") ? raw.slice(4) : raw;
    if (!cleaned || cleaned.length > 240) {
      return "Caminho doc:* vazio ou acima de 240 caracteres.";
    }
    if (cleaned.startsWith("/") || cleaned.endsWith("/") || cleaned.includes("//")) {
      return "Caminho doc:* não pode iniciar, terminar ou conter barras duplas (/).";
    }
    if (cleaned.includes("\\") || cleaned.includes(":")) {
      return "Caminho doc:* não aceita '\\' nem ':' após o prefixo.";
    }
    const segments = cleaned.split("/");
    if (segments.some((s) => !s || s === "." || s === ".." || s === ".git")) {
      return "Segmento proibido em doc:* (., .., .git ou vazio).";
    }
    return null;
  }

  function visibleRecords() {
    const query = (searchInput?.value || "").trim().toLowerCase();
    return records.filter((rec) => {
      if (rec.status === "purged") return false;
      if (principal === "agent" && rec.scope !== "research/ia") return false;
      if (query) {
        if (rec.status === "draft") return false;
        const hay = `${rec.title} ${rec.source} ${rec.scope} ${rec.excerpt} ${rec.why}`.toLowerCase();
        return hay.includes(query);
      }
      return true;
    });
  }

  function makeEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function hexReceipt(seed) {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `${(h >>> 0).toString(16).padStart(8, "0")}${(Math.imul(h, 2654435761) >>> 0).toString(16).padStart(8, "0")}`;
  }

  function renderResults() {
    if (!resultsList || !resultsMeta) return;
    const query = (searchInput?.value || "").trim();
    const list = visibleRecords();
    const hiddenDraftCount = records.filter(
      (r) =>
        r.status === "draft" && (principal === "owner" || r.scope === "research/ia"),
    ).length;
    const hiddenScopeCount =
      principal === "agent"
        ? records.filter((r) => r.status !== "purged" && r.scope !== "research/ia").length
        : 0;

    let meta = `${list.length} registro(s) visível(is) como ${principal === "owner" ? "Dono" : "Agente (research/ia)"}`;
    if (query && hiddenDraftCount > 0) {
      meta += ` · ${hiddenDraftCount} rascunho(s) com 0 spans fora da busca`;
    }
    if (hiddenScopeCount > 0) {
      meta += ` · ${hiddenScopeCount} oculto(s) por isolamento de escopo`;
    }
    resultsMeta.textContent = meta;

    resultsList.textContent = "";
    if (list.length === 0) {
      resultsList.append(
        makeEl(
          "li",
          "sim-empty",
          query
            ? "Nenhum trecho publicado corresponde à busca nesse escopo. Rascunhos (0 spans) não aparecem na pesquisa."
            : "Nenhum artefato ativo visível neste escopo.",
        ),
      );
      return;
    }

    for (const rec of list) {
      const li = makeEl("li", "sim-item");
      const head = makeEl("div", "sim-item-head");
      head.append(makeEl("span", "sim-item-title", rec.title));
      const statusLabel =
        rec.status === "draft" ? "draft · 0 spans" : `live · ${rec.spans} spans`;
      const statusClass = rec.status === "draft" ? "sim-tag sim-tag-warn" : "sim-tag sim-tag-ok";
      head.append(makeEl("span", statusClass, statusLabel));
      li.append(head);

      const metaLine = makeEl("div", "sim-meta-line");
      metaLine.append(makeEl("span", "", `${rec.id} · rev ${rec.revision}`));
      metaLine.append(makeEl("span", "", `escopo: ${rec.scope}`));
      metaLine.append(makeEl("span", "", `SPDX: ${rec.license} (${rec.tier})`));
      if (rec.promoted) metaLine.append(makeEl("span", "sim-tag-ok", "promovido Camada 3"));
      li.append(metaLine);

      li.append(makeEl("p", "sim-item-excerpt", rec.excerpt));

      const acts = makeEl("div", "sim-item-acts");
      if (rec.status === "draft") {
        const pubBtn = makeEl("button", "btn btn-primary", "Publicar rascunho");
        pubBtn.type = "button";
        pubBtn.addEventListener("click", () => {
          if (principal !== "owner") {
            setReceipt(
              "Ação bloqueada (403 · owner_only)",
              "Somente o proprietário humano pode publicar rascunhos doc:* e indexar seus spans na busca.",
            );
            return;
          }
          rec.status = "live";
          rec.revision += 1;
          rec.spans = 3;
          setReceipt(
            `Rascunho publicado (${rec.id} · rev ${rec.revision})`,
            `Revisão principal atualizada com ${rec.spans} spans indexados em span_fts. Agora aparece na busca.`,
          );
          renderResults();
        });
        acts.append(pubBtn);
      } else {
        const promoBtn = makeEl(
          "button",
          "btn",
          rec.promoted ? "Já promovido" : "Aprovar fato para Camada 3",
        );
        promoBtn.type = "button";
        if (rec.promoted) promoBtn.disabled = true;
        promoBtn.addEventListener("click", () => {
          if (principal !== "owner") {
            setReceipt(
              "Ação bloqueada (403 · owner_only)",
              "A promoção de fatos candidatos para a Camada 3 (trust: owner) exige token de dono. Agentes usam apenas note (trust: agent) ou propõem candidatos.",
            );
            return;
          }
          rec.promoted = true;
          const shortText = rec.excerpt.slice(0, 140);
          setReceipt(
            "Memória curada gravada na Camada 3 (relembra)",
            `<memory id="mem_${rec.id}" scope="${rec.scope}" rev="1" trust="owner">${shortText}</memory>`,
          );
          renderResults();
        });
        acts.append(promoBtn);
      }

      const purgeBtn = makeEl("button", "btn btn-danger", "Purgar em 4 etapas");
      purgeBtn.type = "button";
      purgeBtn.addEventListener("click", () => {
        if (principal !== "owner") {
          setReceipt(
            "Ação bloqueada (403 · owner_only)",
            "Purga verificável em 4 etapas é exclusiva do dono do escopo.",
          );
          return;
        }
        rec.status = "purged";
        const token = hexReceipt(`${rec.id}:${rec.revision}:${rec.scope}`);
        setReceipt(
          `Recibo de purga verificável: ${rec.id}`,
          [
            `1. Plano emitido e consumido: token ${token}`,
            `2. Redação na Camada 3 + limpeza de dossiês dependentes`,
            `3. Shred pós-commit do envelope AES-256-GCM no cofre`,
            `4. VACUUM + wal_checkpoint(TRUNCATE) → [0, 0, 0]`,
          ].join("\n"),
        );
        renderResults();
      });
      acts.append(purgeBtn);
      li.append(acts);
      resultsList.append(li);
    }
  }

  for (const btn of principalButtons) {
    btn.addEventListener("click", () => {
      principal = btn.getAttribute("data-principal") === "agent" ? "agent" : "owner";
      for (const b of principalButtons) {
        b.setAttribute("aria-pressed", String(b === btn));
      }
      renderResults();
    });
  }

  if (searchInput) {
    searchInput.addEventListener("input", renderResults);
  }

  const PRESETS = {
    ok: {
      kind: "Artigo web",
      source: "https://example.org/mcp-2026-guia",
      license: "MIT",
      scope: "research/ia",
      why: "Referência técnica sobre transporte Streamable HTTP no MCP 2026",
      draft: false,
    },
    ssrf: {
      kind: "Artigo web",
      source: "http://100.64.0.42:8080/internal",
      license: "MIT",
      scope: "research/ia",
      why: "Teste de captura apontando para faixa CGNAT Tailscale",
      draft: false,
    },
    agpl: {
      kind: "Repositório GitHub",
      source: "https://github.com/example/copyleft-engine",
      license: "AGPL-3.0-only",
      scope: "research/ia",
      why: "Testar bloqueio do firewall clean-room strict_mit",
      draft: false,
    },
    draft: {
      kind: "Documento vivo (doc:*)",
      source: "doc:notas/checklist-release.md",
      license: "MIT",
      scope: "research/ia",
      why: "Rascunho proposto por agente para revisão humana",
      draft: true,
    },
  };

  function submitSimulation() {
    if (!kindInput || !sourceInput || !licenseInput || !scopeInput || !whyInput || !draftInput) {
      return;
    }
    const kind = kindInput.value;
    const source = sourceInput.value.trim();
    const license = licenseInput.value;
    const scope = scopeInput.value;
    const why = whyInput.value.trim();
    const isDraft = draftInput.checked;

    if (why.length < 12) {
      setVerdict(
        "blocked",
        "Bloqueado · motivo insuficiente (--why)",
        `Forneça pelo menos 12 caracteres explicando por que salvar (atual: ${why.length}).`,
      );
      return;
    }

    if (isDraft && kind !== "Documento vivo (doc:*)") {
      setVerdict(
        "blocked",
        "Bloqueado · rascunho exige doc:*",
        "No Studio, rascunhos (--draft) exigem o tipo Documento vivo (doc:*). Troque o tipo ou desmarque a opção.",
      );
      return;
    }

    if (kind === "Documento vivo (doc:*)") {
      const pathError = checkDocPath(source);
      if (pathError) {
        setVerdict("blocked", "Bloqueado · docPath inválido", pathError);
        return;
      }
    } else {
      const ssrfError = checkUrlSsrf(source);
      if (ssrfError) {
        setVerdict("blocked", "Bloqueado · Anti-SSRF", ssrfError);
        return;
      }
    }

    if (!PERMISSIVE_SPDX.has(license)) {
      const label =
        license === "unknown" ? "unknown (fail-closed)" : `${license} (strong_copyleft)`;
      setVerdict(
        "blocked",
        `Bloqueado · Firewall SPDX (${label})`,
        "No modo strict_mit, apenas licenças permissivas da allowlist ficam visíveis (e repos GitHub com expectedLicenseSpdx são recusados antes do clone).",
      );
      return;
    }

    const docPath = source.startsWith("doc:") ? source : `doc:${source}`;
    const newId = `art_sim_${nextSeq++}`;
    records.unshift({
      id: newId,
      kind,
      title: kind === "Documento vivo (doc:*)" ? docPath : source.replace(/^https?:\/\//, ""),
      source: kind === "Documento vivo (doc:*)" ? docPath : source,
      scope,
      license,
      tier: "strict_mit",
      revision: 1,
      status: isDraft ? "draft" : "live",
      spans: isDraft ? 0 : 2,
      why,
      excerpt: why,
      promoted: false,
    });

    if (isDraft) {
      setVerdict(
        "draft",
        `Rascunho salvo (${newId}) · 0 spans na busca`,
        "Gravado como branch_status='draft'. Fica invisível na pesquisa até o dono clicar em Publicar rascunho.",
      );
    } else {
      setVerdict(
        "ok",
        `Capturado (${newId}) · strict_mit`,
        `Aceito no escopo ${scope} com 2 spans indexados e licença ${license} gravada na revisão 1.`,
      );
    }
    renderResults();
  }

  for (const presetBtn of document.querySelectorAll("[data-preset]")) {
    presetBtn.addEventListener("click", () => {
      const p = PRESETS[presetBtn.getAttribute("data-preset") || ""];
      if (!p || !kindInput || !sourceInput || !licenseInput || !scopeInput || !whyInput || !draftInput) {
        return;
      }
      kindInput.value = p.kind;
      sourceInput.value = p.source;
      licenseInput.value = p.license;
      scopeInput.value = p.scope;
      whyInput.value = p.why;
      draftInput.checked = p.draft;
      submitSimulation();
    });
  }

  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submitSimulation();
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      records = initialRecords();
      if (searchInput) searchInput.value = "";
      setVerdict(
        "idle",
        "Pronto para testar",
        "Escolha um cenário acima ou preencha os campos para validar anti-SSRF, SPDX, --why e rascunhos.",
      );
      setReceipt(
        "Recibo e ações do dono",
        "Use os botões de cada registro para publicar rascunhos, promover fatos à Camada 3 ou executar purga em 4 etapas.",
      );
      renderResults();
    });
  }

  renderResults();
})();
