const EXACT = new Map([
  ["Manual do usuário", "User manual"],
  ["Ir para o conteúdo", "Skip to content"],
  ["Sumário", "Contents"],
  ["Começar", "Get started"],
  ["O que é o Studio", "What Studio is"],
  ["Primeiro acesso", "First sign-in"],
  ["Conhecendo a tela", "Tour the screen"],
  ["Usar", "Use"],
  ["Capturar", "Capture"],
  ["Pesquisar", "Search"],
  ["Dossiês e matrizes", "Dossiers & matrices"],
  ["Memória curada", "Curated memory"],
  ["Controlar", "Control"],
  ["Governança", "Governance"],
  ["Avaliação e reuso", "Evaluation & reuse"],
  ["Apagar de forma verificável", "Verifiable purge"],
  ["Papéis e permissões", "Roles & permissions"],
  ["Integrar e administrar", "Integrate & manage"],
  ["Conectar agentes (MCP)", "Connect agents (MCP)"],
  ["Modo Empresa", "Company Mode"],
  ["Acesso remoto", "Remote access"],
  ["Referência", "Reference"],
  ["Atalhos e acessibilidade", "Shortcuts & accessibility"],
  ["Problemas comuns", "Troubleshooting"],
  ["Linha de comando", "Command line"],
  ["Glossário", "Glossary"],
  ["Voltar ao Studio", "Back to Studio"],
  ["Tema de cores", "Color theme"],
  ["Tema do sistema", "System theme"],
  ["Tema claro", "Light theme"],
  ["Tema escuro", "Dark theme"],
  ["Idioma", "Language"],
  ["Sou o dono", "I’m the owner"],
  [
    "Instalei o Studio na minha máquina e quero usar e administrar.",
    "I installed Studio locally and want to operate and manage it.",
  ],
  ["Sou membro da empresa", "I’m a company member"],
  [
    "Recebi um token e um endereço; quero pesquisar e contribuir.",
    "I received a token and URL; I want to search and contribute.",
  ],
  [
    "Como capturar, pesquisar e curar conhecimento no Relembra Studio, para quem opera a própria instância e para quem entra como membro de uma empresa.",
    "How to capture, search, and curate knowledge in Relembra Studio, for local owners and company members.",
  ],
  ["Se você é o dono", "If you are the owner"],
  ["Se você é membro da empresa", "If you are a company member"],
  ["Barra lateral", "Sidebar"],
  ["Topo", "Top bar"],
  ["Visão geral", "Overview"],
  ["Quando a URL é recusada", "When a URL is refused"],
  ["Fila de tarefas", "Job queue"],
  ["Artefatos capturados", "Captured artifacts"],
  ["Como ler um resultado", "How to read a result"],
  ["Propor um fato", "Propose a fact"],
  ["Políticas por escopo", "Scope policies"],
  ["Auditoria recente", "Recent audit"],
  ["Na máquina do dono", "On the owner’s machine"],
  ["Como membro", "As a member"],
  ["Modo Empresa (para quem administra)", "Company Mode (for admins)"],
  ["Conferir e desligar", "Verify and offboard"],
  ["Acesso remoto (origem pública)", "Remote access (public origin)"],
  ["Confira o proxy antes de divulgar", "Check the proxy before sharing"],
]);

const originals = new WeakMap();

export function applyManualLang(lang) {
  const isEn = lang === "en";
  document.documentElement.lang = isEn ? "en" : "pt-BR";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const raw = node.nodeValue;
    if (!raw) continue;
    const trimmed = raw.trim().replace(/\s+/g, " ");
    if (!trimmed) continue;
    if (isEn) {
      const hit = EXACT.get(trimmed);
      if (hit && !originals.has(node)) {
        originals.set(node, raw);
        node.nodeValue = hit;
      }
    } else if (originals.has(node)) {
      node.nodeValue = originals.get(node);
      originals.delete(node);
    }
  }
  document.title = isEn ? "User manual · Relembra Studio" : "Manual do usuário · Relembra Studio";
}
