(() => {
  try {
    const saved = localStorage.getItem("relembra-studio-site-theme");
    if (saved === "light" || saved === "dark") {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", saved);
    }
  } catch {
    // Storage may be blocked in restricted browsing contexts.
  }
})();
