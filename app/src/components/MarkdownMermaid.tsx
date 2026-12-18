import { useEffect, useState, type ReactNode } from "react";
import mermaid from "mermaid";

mermaid.initialize({
  startOnLoad: false, securityLevel: "strict",
  maxTextSize: 30_000, maxEdges: 300,
});

let chart = 0;
export default function MarkdownMermaid({ code, fallback }: { code: string; fallback: ReactNode }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    let url: string | undefined;
    setSrc(undefined);
    // No per-document overrides or actions. Never insert the result as live DOM.
    if (code.length > 30_000 || /%%\s*\{|^\s*---|\bclick\b|<\s*(?:img|image)\b/im.test(code)) return;
    void mermaid.render(`agentaDiagram${++chart}`, code).then(({ svg }) => {
      if (cancelled) return;
      url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
      setSrc(url);
    }).catch(() => { /* Keep the original copyable fence for invalid diagrams. */ });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [code]);
  return src ? <figure className="md-mermaid"><img alt="Mermaid" src={src} /></figure> : fallback;
}
