let purgeBound = false;
let purgeCtx = null;

export function openPurgeDialog(out, artifactId, ctx) {
  purgeCtx = ctx;
  const { purgeDialog, purgeSummary, purgeTokenInput, errPurgeToken } = ctx;
  if (!purgeBound) {
    purgeBound = true;
    document.getElementById("purge-form")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const cur = purgeCtx;
      if (!cur) return;
      const tokenVal = cur.purgeTokenInput?.value.trim() || "";
      if (!tokenVal) {
        if (cur.purgeTokenInput) cur.purgeTokenInput.setAttribute("aria-invalid", "true");
        if (cur.errPurgeToken) {
          cur.errPurgeToken.textContent = "Digite o código de confirmação mostrado acima.";
          cur.errPurgeToken.hidden = false;
        }
        cur.purgeTokenInput?.focus();
        return;
      }
      const epoch = cur.getSessionEpoch();
      try {
        const res = await cur.apiFetch("/api/purge/execute", {
          method: "POST",
          body: JSON.stringify({
            artifactId: cur.getPendingPurgeArtifactId(),
            confirmToken: tokenVal,
          }),
        });
        if (!cur.isSessionCurrent(epoch)) return;
        cur.purgeDialog?.close();
        cur.announceStatus(
          `Apagamento concluído (estado ${res.receipt.stateReached}; checkpoint do WAL ${JSON.stringify(res.receipt.walCheckpoint)}).`,
        );
        await cur.refreshVisible();
      } catch (err) {
        if (!cur.isSessionCurrent(epoch)) return;
        if (cur.purgeTokenInput) cur.purgeTokenInput.setAttribute("aria-invalid", "true");
        if (cur.errPurgeToken) {
          cur.errPurgeToken.textContent = `Código inválido ou erro: ${err.message}`;
          cur.errPurgeToken.hidden = false;
        }
        cur.purgeTokenInput?.focus();
      }
    });
  }
  const plan = out.plan;
  ctx.setPendingPurgeArtifactId(artifactId);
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
}

export function renderDraftRows(tbody, drafts, { el, td, chip, makeButton, openZoom }) {
  const rows = drafts.map((d) => {
    const tr = document.createElement("tr");
    const change = el("div", "actions-row");
    change.append(chip(`+${d.addedLines} -${d.removedLines}`, d.staleBase ? "alert" : "warn"));
    if (d.staleBase) change.append(chip("Base antiga", "alert"));
    tr.append(
      td("Caminho", d.path, "cell-mono"),
      td("Escopo", d.scope),
      td("Autor", d.proposedBy),
      td("Mudança", change),
      td(
        "Ações",
        makeButton("Revisar", "btn-secondary", () =>
          openZoom({ artifactId: d.artifactId, draftItemId: d.itemId }),
        ),
      ),
    );
    return tr;
  });
  tbody?.replaceChildren(...rows);
}

export function renderDiffView(diff, el) {
  const pre = el("div", "diff-view");
  if (!diff || (!diff.unified && diff.equal)) {
    pre.append(el("p", "diff-line diff-meta", "Sem diferenças."));
    return pre;
  }
  for (const raw of String(diff.unified || "").split("\n")) {
    const cls =
      raw.startsWith("+") && !raw.startsWith("+++")
        ? "diff-line diff-add"
        : raw.startsWith("-") && !raw.startsWith("---")
          ? "diff-line diff-del"
          : raw.startsWith("@@") || raw.startsWith("---") || raw.startsWith("+++")
            ? "diff-line diff-meta"
            : "diff-line";
    pre.append(el("div", cls, raw || " "));
  }
  return pre;
}

function renderDraftCard(d, art, artId, headRev, ctx) {
  const {
    el,
    makeButton,
    chip,
    focusDraftId,
    apiFetch,
    isSessionCurrent,
    runAction,
    announceStatus,
    refreshVisible,
    closeDialog,
    isOwner,
    canOwn,
    principalId,
  } = ctx;
  const card = el("div", "evidence-card");
  const meta = el("div", "evidence-meta");
  const authorChip = chip(d.proposedBy);
  authorChip.title = d.proposedBy;
  meta.append(
    chip(`v${d.draftRevision}`, "warn"),
    chip(`+${d.addedLines} -${d.removedLines}`, "quiet"),
    authorChip,
  );
  if (d.staleBase) meta.append(chip("Base antiga", "alert"));
  const diffBox = el("div", "");
  card.append(meta, el("p", "muted-text", d.whySaved), diffBox);
  const acts = el("div", "actions-row");
  const showDiff = () =>
    runAction("Erro ao abrir diff", async (e) => {
      const out = await apiFetch(
        `/api/artifacts/${artId}/diff?draftItemId=${encodeURIComponent(d.itemId)}`,
      );
      if (!isSessionCurrent(e)) return;
      diffBox.replaceChildren(renderDiffView(out.diff, el));
    });
  acts.append(makeButton("Ver diff", "btn-secondary", showDiff));
  const ownerCanAct = isOwner() && canOwn(art.scope);
  if (ownerCanAct) {
    acts.append(
      makeButton(d.staleBase ? "Publicar (forçar)" : "Publicar revisão", "btn-primary", () =>
        runAction("Não foi possível publicar", async (e) => {
          await apiFetch(`/api/drafts/${encodeURIComponent(d.itemId)}/publish`, {
            method: "POST",
            body: JSON.stringify({ expectedRevision: headRev, force: d.staleBase }),
          });
          if (!isSessionCurrent(e)) return;
          closeDialog();
          announceStatus("Rascunho publicado como nova revisão.");
          await refreshVisible(true);
        }),
      ),
    );
  }
  if (ownerCanAct || d.proposedBy === principalId) {
    acts.append(
      makeButton("Descartar", "btn-danger", () =>
        runAction("Não foi possível descartar", async (e) => {
          await apiFetch(`/api/drafts/${encodeURIComponent(d.itemId)}/discard`, {
            method: "POST",
            body: JSON.stringify({}),
          });
          if (!isSessionCurrent(e)) return;
          closeDialog();
          announceStatus("Rascunho descartado.");
          await refreshVisible(true);
        }),
      ),
    );
  }
  card.append(acts);
  if (focusDraftId && focusDraftId === d.itemId) void showDiff();
  return card;
}

function renderDraftSection(drafts, art, artId, headRev, ctx) {
  const box = ctx.el("section", "doc-section-box");
  box.append(
    ctx.el(
      "h3",
      "doc-subhead",
      drafts.length === 1 ? "Rascunho aberto" : `Rascunhos abertos (${drafts.length})`,
    ),
  );
  for (const d of drafts) box.append(renderDraftCard(d, art, artId, headRev, ctx));
  return box;
}

function renderHistoryRow(r, art, artId, headRev, diffSlot, ctx) {
  const {
    el,
    makeButton,
    chip,
    shortDate,
    apiFetch,
    isSessionCurrent,
    runAction,
    announceStatus,
    refreshVisible,
    closeDialog,
    isOwner,
    canOwn,
  } = ctx;
  const row = el("div", "rev-row");
  const meta = el("div", "evidence-meta");
  meta.append(
    chip(`v${r.revision}`, r.branchStatus === "canonical" ? "ok" : "quiet"),
    chip(shortDate(r.ingestedAt)),
  );
  if (r.whySaved) meta.append(el("span", "muted-text", r.whySaved));
  const acts = el("div", "actions-row");
  acts.append(
    makeButton("Diff", "btn-ghost", () =>
      runAction("Erro ao calcular diff", async (e) => {
        const out = await apiFetch(`/api/artifacts/${artId}/diff?to=${r.revision}`);
        if (!isSessionCurrent(e)) return;
        diffSlot.replaceChildren(renderDiffView(out.diff, el));
      }),
    ),
  );
  if (
    isOwner() &&
    canOwn(art.scope) &&
    art.canonicalKey.startsWith("doc:") &&
    r.branchStatus !== "canonical"
  ) {
    acts.append(
      makeButton("Restaurar", "btn-secondary", () =>
        runAction("Não foi possível restaurar", async (e) => {
          await apiFetch(`/api/artifacts/${artId}/rollback`, {
            method: "POST",
            body: JSON.stringify({
              toRevision: r.revision,
              expectedRevision: headRev,
              whySaved: `Restaurada a revisão v${r.revision} pelo console`,
            }),
          });
          if (!isSessionCurrent(e)) return;
          closeDialog();
          announceStatus(`Restaurada v${r.revision} como nova revisão.`);
          await refreshVisible(true);
        }),
      ),
    );
  }
  row.append(meta, acts);
  return row;
}

function renderHistorySection(canonicalRevs, art, artId, headRev, ctx) {
  const hist = ctx.el("details", "doc-details");
  hist.append(ctx.el("summary", "", `Histórico (${canonicalRevs.length})`));
  const diffSlot = ctx.el("div", "");
  for (const r of canonicalRevs)
    hist.append(renderHistoryRow(r, art, artId, headRev, diffSlot, ctx));
  hist.append(diffSlot);
  return hist;
}

function renderDocEditor(art, liveHead, headRev, ctx) {
  const {
    el,
    makeButton,
    apiFetch,
    isSessionCurrent,
    runAction,
    announceStatus,
    refreshVisible,
    closeDialog,
  } = ctx;
  const docPath = art.canonicalKey.slice(4);
  const editor = el("details", "doc-details");
  editor.append(el("summary", "", "Editar ou propor rascunho"));
  const form = el("form", "stack-form");
  form.addEventListener("submit", (ev) => ev.preventDefault());
  const ta = document.createElement("textarea");
  ta.rows = 5;
  ta.value = liveHead?.text ?? "";
  const why = document.createElement("input");
  why.type = "text";
  why.placeholder = "Motivo (>= 12 caracteres)";
  const submitEdit = (asDraft) =>
    runAction(asDraft ? "Rascunho recusado" : "Revisão recusada", async (e) => {
      await apiFetch("/api/ingest", {
        method: "POST",
        body: JSON.stringify({
          scope: art.scope,
          docPath,
          title: art.title || docPath,
          text: ta.value,
          whySaved: why.value,
          expectedRevision: headRev,
          asDraft,
        }),
      });
      if (!isSessionCurrent(e)) return;
      closeDialog();
      announceStatus(asDraft ? "Rascunho criado para revisão." : "Nova revisão publicada.");
      await refreshVisible(true);
    });
  const acts = el("div", "actions-row");
  acts.append(
    makeButton("Propor rascunho", "btn-secondary", () => submitEdit(true)),
    makeButton("Salvar revisão", "btn-primary", () => submitEdit(false)),
  );
  form.append(ta, why, acts);
  editor.append(form);
  return editor;
}

export function mountRevisionInspector(host, zoom, ctx) {
  if (!document.querySelector('link[href="/doc-inspector.css"]')) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/doc-inspector.css";
    document.head.append(link);
  }
  const art = zoom.artifact;
  const artId = encodeURIComponent(art.id);
  void Promise.all([
    ctx.apiFetch(`/api/artifacts/${artId}/revisions`).catch(() => ({ revisions: [] })),
    ctx.apiFetch(`/api/drafts?artifactId=${artId}`).catch(() => ({ drafts: [] })),
  ]).then(([revRes, draftRes]) => {
    if (!ctx.isSessionCurrent(ctx.sessionEpoch) || !host.isConnected) return;
    const revs = revRes.revisions || [];
    const drafts = draftRes.drafts || [];
    const liveHead = revs.find((r) => r.branchStatus === "canonical");
    const headRev = liveHead ? liveHead.revision : 0;
    const canonicalRevs = revs.filter((r) => r.branchStatus !== "draft");
    const parts = [];
    if (drafts.length > 0) parts.push(renderDraftSection(drafts, art, artId, headRev, ctx));
    if (canonicalRevs.length > 0)
      parts.push(renderHistorySection(canonicalRevs, art, artId, headRev, ctx));
    if (ctx.canWrite(art.scope) && art.canonicalKey.startsWith("doc:")) {
      parts.push(renderDocEditor(art, liveHead, headRev, ctx));
    }
    host.replaceChildren(...parts);
  });
}

export function renderZoomContent(zoomBody, zoomDialog, zoom, ctx) {
  const {
    el,
    makeButton,
    chip,
    labelled,
    freshnessMap,
    getToken,
    getSignal,
    isSessionCurrent,
    sessionEpoch,
    announceStatus,
  } = ctx;
  const nodes = [];
  const head = el("div", "evidence-meta");
  head.append(
    chip(zoom.artifact.scope),
    labelled(freshnessMap, zoom.artifact.freshnessStatus),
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
        try {
          const resp = await fetch(`/tickets/${encodeURIComponent(ticket.ticketId)}`, {
            headers: { Authorization: `Bearer ${getToken()}` },
            signal: getSignal(),
          });
          if (!isSessionCurrent(sessionEpoch)) return;
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          if (!isSessionCurrent(sessionEpoch)) return;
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
          announceStatus(`Anexo baixado (${blob.size} bytes). O link de uso único foi invalidado.`);
        } catch (err) {
          if (!isSessionCurrent(sessionEpoch)) return;
          announceStatus(`Não foi possível baixar o anexo: ${err.message}`, "error");
        }
      }),
    );
    nodes.push(dlRow);
  }

  if (zoom.artifact.modality === "local_doc" || zoom.artifact.modality === "agent_note") {
    const host = el("div", "doc-inspector");
    if (ctx.focusDraftId || zoom.artifact.canonicalKey.startsWith("doc:")) {
      mountRevisionInspector(host, zoom, ctx);
    } else {
      const row = el("div", "actions-row");
      row.append(
        makeButton("Histórico e revisões", "btn-ghost", () =>
          mountRevisionInspector(host, zoom, ctx),
        ),
      );
      host.append(row);
    }
    nodes.push(host);
  }
  zoomBody?.replaceChildren(...nodes);
  zoomDialog?.showModal();
}
