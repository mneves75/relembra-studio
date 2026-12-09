import "@ui-sdk/web/dialog";
import "@ui-sdk/web/alert-dialog";

function getEl(id) {
  return document.getElementById(id);
}

export function closeZoomDialog() {
  const dlg = getEl("zoom-dialog");
  if (dlg) dlg.open = false;
}

export function closePurgeDialog() {
  const dlg = getEl("purge-dialog");
  if (dlg) dlg.open = false;
}

export function openZoomDialog(nodes) {
  const dlg = getEl("zoom-dialog");
  const body = getEl("zoom-dialog-body");
  if (!dlg || !body) return;
  body.replaceChildren(...nodes);
  dlg.open = true;
}

let activePurgeConfirm = null;
let purgeFormWired = false;

export function openPurgeDialog(opts) {
  const dlg = getEl("purge-dialog");
  const titleEl = getEl("purge-dialog-title");
  const summaryEl = getEl("purge-plan-summary");
  const tokenField = getEl("purge-token-field");
  const tokenInput = getEl("purge-token-input");
  const errEl = getEl("err-purge-token");
  const submitBtn = getEl("purge-submit-btn");

  if (!dlg) return;

  if (titleEl) titleEl.textContent = opts.title || "Confirmar apagamento verificável";
  if (summaryEl) summaryEl.textContent = opts.summaryText || "";
  if (tokenField) tokenField.hidden = !opts.requireTokenInput;
  if (tokenInput) {
    tokenInput.required = Boolean(opts.requireTokenInput);
    tokenInput.value = "";
    tokenInput.removeAttribute("aria-invalid");
  }
  if (errEl) {
    errEl.textContent = "";
    errEl.hidden = true;
  }
  if (submitBtn) submitBtn.textContent = opts.confirmLabel || "Executar purga";

  activePurgeConfirm = opts.onConfirm;

  if (!purgeFormWired) {
    purgeFormWired = true;
    getEl("purge-form")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!activePurgeConfirm) return;
      const tokenVal = tokenInput ? tokenInput.value.trim() : "";
      if (tokenField && !tokenField.hidden && !tokenVal) {
        tokenInput?.setAttribute("aria-invalid", "true");
        if (errEl) {
          errEl.textContent = "Digite o token de confirmação exibido acima.";
          errEl.hidden = false;
        }
        tokenInput?.focus();
        return;
      }
      try {
        await activePurgeConfirm(tokenVal);
        closePurgeDialog();
      } catch (err) {
        if (tokenField && !tokenField.hidden && tokenInput) {
          tokenInput.setAttribute("aria-invalid", "true");
          if (errEl) {
            errEl.textContent = err instanceof Error ? err.message : String(err);
            errEl.hidden = false;
          }
          tokenInput.focus();
        } else {
          closePurgeDialog();
        }
      }
    });
  }

  dlg.open = true;
}
