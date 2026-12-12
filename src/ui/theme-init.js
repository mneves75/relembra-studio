(() => {
  try {
    if (
      location.pathname !== "/manual.html" &&
      (location.hash.startsWith("#token=") || sessionStorage.getItem("studio-bearer-token"))
    ) {
      document.documentElement.dataset.restoring = "";
    }
    const saved = localStorage.getItem("studio-theme");
    if (saved === "light" || saved === "dark") {
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", saved);
    }
  } catch {
    // Ignore storage denial in restricted contexts
  }
})();
