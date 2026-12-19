const EXACT = new Map([
  ["Segundo cérebro local", "Local second brain"],
  ["Abrir menu de áreas", "Open areas menu"],
  ["Acervo", "Library"],
  ["Visão geral", "Overview"],
  ["Captura", "Capture"],
  ["Pesquisa", "Search"],
  ["Dossiês e matrizes", "Dossiers & matrices"],
  ["Curadoria", "Curation"],
  ["Memória curada", "Curated memory"],
  ["Controle", "Control"],
  ["Governança", "Governance"],
  ["Avaliação e reuso", "Evaluation & reuse"],
  ["Manual do usuário", "User manual"],
  ["Sair desta sessão", "Sign out"],
  ["Pesquisar no acervo", "Search library"],
  ["Tema de cores", "Color theme"],
  ["Tema do sistema", "System theme"],
  ["Tema claro", "Light theme"],
  ["Tema escuro", "Dark theme"],
  ["Idioma", "Language"],
  ["Capturar", "Capture"],
  ["Entre no Studio", "Sign in to Studio"],
  ["Acervo agora", "Library now"],
  ["Últimas capturas", "Latest captures"],
  ["Em foco", "In focus"],
  ["Seus escopos", "Your scopes"],
  ["Nova referência ou nota", "New source or note"],
  ["Fila de tarefas", "Job queue"],
  ["Artefatos capturados", "Captured artifacts"],
  ["Rascunhos", "Drafts"],
  ["Consulta", "Query"],
  ["Trechos do acervo", "Library spans"],
  ["Memórias curadas", "Curated memories"],
  ["Dossiês", "Dossiers"],
  ["Matrizes comparativas", "Comparison matrices"],
  ["Fatos candidatos", "Candidate facts"],
  ["O que os agentes recebem ao acordar", "What agents receive on wake"],
  ["Políticas por escopo", "Scope policies"],
  ["Auditoria recente", "Recent audit"],
  ["Suíte de avaliação", "Evaluation suite"],
  ["Reuso do acervo", "Library reuse"],
  ["Evidência completa", "Full evidence"],
  ["Apagar de forma verificável", "Verifiable purge"],
  ["Dono do Studio", "Studio owner"],
  ["Membro da empresa", "Company member"],
  ["Agente MCP", "MCP agent"],
  ["Ao vivo", "Live"],
  ["Conectando", "Connecting"],
  ["Offline", "Offline"],
  ["Entrar", "Sign in"],
  ["Atualizar", "Refresh"],
  ["Cancelar", "Cancel"],
  ["Fechar", "Close"],
  ["Executar avaliação", "Run evaluation"],
  ["Apagar", "Purge"],
  ["Buscar", "Search"],
  ["Publicar", "Publish"],
  ["Descartar", "Discard"],
]);

const ATTRS = [
  [
    "aria-label",
    new Map([
      ["Áreas de trabalho", "Work areas"],
      ["Áreas do Relembra Studio", "Relembra Studio areas"],
      ["Pesquisar no acervo (atalho: barra)", "Search library (shortcut: slash)"],
      ["Idioma", "Language"],
    ]),
  ],
  [
    "placeholder",
    new Map([
      ["rsm_… ou token do dono", "rsm_… or owner token"],
      ["rsm_… (token de membro)", "rsm_… (member token)"],
      ["https://exemplo.com/artigo", "https://example.com/article"],
      ["editorial/newsletter.md", "editorial/newsletter.md"],
      ["Ex.: política de reajuste anual", "e.g. annual adjustment policy"],
    ]),
  ],
];

const originals = new WeakMap();
const attrOriginals = new WeakMap();

export function applyConsoleLang(lang) {
  const isEn = lang === "en";
  document.documentElement.lang = isEn ? "en" : "pt-BR";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const raw = node.nodeValue;
    if (!raw) continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (isEn) {
      const hit = EXACT.get(trimmed);
      if (hit && !originals.has(node)) {
        originals.set(node, raw);
        node.nodeValue = raw.replace(trimmed, hit);
      }
    } else if (originals.has(node)) {
      node.nodeValue = originals.get(node);
      originals.delete(node);
    }
  }
  for (const [attr, map] of ATTRS) {
    for (const el of document.querySelectorAll(`[${attr}]`)) {
      let saved = attrOriginals.get(el);
      const cur = el.getAttribute(attr) || "";
      if (isEn) {
        const hit = map.get(cur);
        if (hit && !saved?.has(attr)) {
          if (!saved) {
            saved = new Map();
            attrOriginals.set(el, saved);
          }
          saved.set(attr, cur);
          el.setAttribute(attr, hit);
        }
      } else if (saved?.has(attr)) {
        el.setAttribute(attr, saved.get(attr));
        saved.delete(attr);
      }
    }
  }
  document.title = isEn ? "Relembra Studio · Local Second Brain" : "Relembra Studio";
}
