// Apply the saved theme before the first paint so startup never
// flashes the wrong colours while the app bundle loads.
(() => {
  try {
    var d = document.documentElement;
    // Resolve the boot-splash light/dark. Prefer the current `mode`
    // (light | dark | system), falling back to the legacy `theme` key,
    // and default to "system" for a fresh install. "system" follows the
    // OS via prefers-color-scheme so a dark-OS user never flashes light.
    var mode =
      localStorage.getItem("mode") ||
      localStorage.getItem("theme") ||
      "system";
    var dark =
      mode === "dark" ||
      (mode === "system" &&
        !!window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
    d.dataset.theme = dark ? "dark" : "light";
    d.dataset.density = localStorage.getItem("density") || "cozy";
    var lng = localStorage.getItem("language");
    if (lng) d.lang = lng;
  } catch (e) {}
})();
