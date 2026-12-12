import { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationChanges, type DiffFeedback } from "../src/components/ConversationChanges";
import { TooltipProvider } from "../src/components/t3-ui/tooltip";
import { sourceKey, type ConversationChangeSource } from "../src/lib/conversation-changes";
import { updatePreferences } from "../src/lib/preferences";
import "../src/styles.css";
import "../src/theme.css";
import "../src/components/ConversationFeatures.css";

const fixture = {
  patches: new Map<string, string>(),
  reviews: [] as DiffFeedback[],
  hold: false,
  release: undefined as (() => void) | undefined,
};

const loadSources = async () => ({ git: true, baseBranch: "main", branches: ["main"], commits: [], turns: [] });
const loadDiff = async (sessionId: string, source: ConversationChangeSource) => {
  const key = sourceKey(source);
  if (fixture.hold) {
    fixture.hold = false;
    await new Promise<void>((resolve) => { fixture.release = resolve; });
    fixture.release = undefined;
  }
  return { diff: fixture.patches.get(`${sessionId}:${key}`) ?? "", stat: "" };
};

function Fixture() {
  const [mounted, mount] = useState(false);
  const [shown, show] = useState(true);
  const [sessionId, session] = useState("first");
  const [readOnly, setReadOnly] = useState(false);
  useLayoutEffect(() => {
    Object.assign(window, { diffFixture: { fixture, mount, show, session, setReadOnly } });
  }, []);

  return (
    <main id="diff-outer" style={{ height: 580, overflow: "auto" }}>
      <div style={{ height: 100 }} />
      <div style={{ display: shown ? "block" : "none" }}>
        <div className="conversation-changes-dialog" style={{ width: 710, height: 435 }}>
          {mounted ? <ConversationChanges
            sessionId={sessionId}
            loadSources={loadSources}
            loadDiff={loadDiff}
            onFeedback={readOnly ? undefined : (feedback) => fixture.reviews.push(feedback)}
          /> : null}
        </div>
      </div>
      <div style={{ height: 300 }} />
    </main>
  );
}

updatePreferences({ language: "en" });
createRoot(document.getElementById("root")!).render(<TooltipProvider><Fixture /></TooltipProvider>);
