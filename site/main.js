// Language toggle, copy button and a single place to set the repository URL.
(() => {
  // Change this once the public repository exists; every GitHub link follows it.
  const REPO = document.documentElement.dataset.repo || "https://github.com/agenta-dev/agenta";
  for (const link of document.querySelectorAll("[data-repo]")) link.href = REPO;
  for (const link of document.querySelectorAll("[data-repo-path]")) link.href = REPO + link.dataset.repoPath;

  const root = document.documentElement;
  const titles = {
    zh: "Agenta — 把待办交给 Agent，把决定留给自己",
    en: "Agenta — Hand the work to agents. Keep the decisions.",
  };
  const apply = (lang) => {
    root.dataset.lang = lang;
    root.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = titles[lang];
  };
  const params = new URLSearchParams(location.search);
  let saved = null;
  try { saved = localStorage.getItem("agenta-site-lang"); } catch { /* file:// in some browsers */ }
  const initial = params.get("lang") || saved || (navigator.language?.toLowerCase().startsWith("zh") ? "zh" : "en");
  apply(initial === "en" ? "en" : "zh");

  document.querySelector(".lang-toggle")?.addEventListener("click", () => {
    const next = root.dataset.lang === "zh" ? "en" : "zh";
    apply(next);
    try { localStorage.setItem("agenta-site-lang", next); } catch { /* ignore */ }
  });

  for (const button of document.querySelectorAll("[data-copy]")) {
    button.addEventListener("click", async () => {
      const text = document.querySelector(button.dataset.copy)?.innerText ?? "";
      const commands = text.split("\n").filter((line) => !line.startsWith("#")).join("\n").trim();
      try {
        await navigator.clipboard.writeText(commands);
        button.dataset.state = "done";
        const label = root.dataset.lang === "zh" ? "已复制" : "Copied";
        const original = button.innerHTML;
        button.textContent = label;
        setTimeout(() => { button.innerHTML = original; }, 1400);
      } catch { /* clipboard blocked: leave the text selectable */ }
    });
  }
})();
