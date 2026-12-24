// DOM builders and labels without session state. The boot document and each on-demand module
// bundle their own copy.

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function td(label, textOrNode, className) {
  const cell = document.createElement("td");
  cell.setAttribute("data-label", label);
  if (className) cell.className = className;
  if (typeof textOrNode === "string") cell.textContent = textOrNode;
  else cell.replaceChildren(textOrNode);
  return cell;
}

export function emptyRow(colspan, text) {
  const tr = document.createElement("tr");
  const cell = el("td", "empty-cell", text);
  cell.colSpan = colspan;
  tr.append(cell);
  return tr;
}

export function makeButton(label, cls, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = cls;
  btn.textContent = label;
  btn.addEventListener("click", () => whileBusy(btn, onClick));
  return btn;
}

const busyTurn = new WeakMap();

/**
 * Marks the button until `work` ends, and ignores it meanwhile. Signing out clears every mark, so
 * work of the previous session must not clear the mark of the next one.
 */
export async function whileBusy(btn, work) {
  if (btn.getAttribute("aria-busy") === "true") return;
  const turn = {};
  busyTurn.set(btn, turn);
  btn.setAttribute("aria-busy", "true");
  try {
    await work();
  } finally {
    if (busyTurn.get(btn) === turn) btn.removeAttribute("aria-busy");
  }
}

export const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const JOB_ERROR = {
  SsrfBlockedError: "Endereço bloqueado: não é público",
  ExternalFetchBlockedError: "Busca externa desligada neste escopo",
  IngestRateLimitError: "Muitos envios seguidos; tente mais tarde",
  cancelled: "Cancelada",
};

/** What went wrong with a capture, in words. */
export const jobError = (job) => JOB_ERROR[job.errorCode] ?? job.errorDetail ?? job.errorCode;

export function chip(text, tone = "quiet") {
  return el("span", `chip chip-${tone}`, text);
}

export function emptyState(title, hint) {
  const box = el("div", "empty");
  box.append(el("p", "empty-title", title));
  if (hint) box.append(el("p", "", hint));
  return box;
}

export function skeleton() {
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

export const JOB_STATE = {
  queued: ["Na fila", "quiet"],
  working: ["Processando", "warn"],
  input_required: ["Aguarda ação", "alert"],
  completed: ["Concluída", "ok"],
  failed: ["Falhou", "alert"],
  cancelled: ["Cancelada", "quiet"],
};

export function labelled(map, key) {
  const entry = map[key];
  return entry ? chip(entry[0], entry[1]) : chip(String(key ?? "-"));
}

export function modalityLabel(m) {
  return MODALITY_LABEL[m] || String(m || "-");
}

export function shortDate(ms) {
  if (!ms) return "-";
  return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" }).format(new Date(ms));
}

export function setText(id, text) {
  const node = document.getElementById(id);
  if (node) node.textContent = text;
}

export function setCount(id, n) {
  const node = document.getElementById(id);
  if (!node) return;
  node.textContent = String(n);
  node.hidden = !(n > 0);
}

export function setFieldError(inputId, errId, message) {
  const input = document.getElementById(inputId);
  const errEl = document.getElementById(errId);
  if (message) {
    input?.setAttribute("aria-invalid", "true");
    if (errEl) {
      errEl.textContent = message;
      errEl.hidden = false;
    }
    return;
  }
  input?.removeAttribute("aria-invalid");
  if (errEl) {
    errEl.textContent = "";
    errEl.hidden = true;
  }
}
