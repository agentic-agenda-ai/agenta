import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { compileDocument } from "../src/lib/markdown-document";
import { Markdown } from "../src/components/Markdown";
import { updatePreferences } from "../src/lib/preferences";
import { collectThreadFindMatches } from "../src/lib/thread-find";
import "../src/styles.css";
import "../src/theme.css";
import "../src/components/conversation-files.css";
import "../src/components/conversation-interaction.css";
import "../src/components/session-transcript.css";

const root = createRoot(document.getElementById("root")!);
const opened: string[] = [];
const clipboard: string[] = [];
const openFile = (path: string) => opened.push(path);
let submissions = 0;

updatePreferences({ language: "en" });
Object.defineProperty(navigator, "clipboard", {
  configurable: true, value: { async writeText(value: string) { clipboard.push(value); } },
});

Object.assign(window, {
  markdownFixture: {
    compileDocument,
    opened,
    clipboard,
    submissions: () => submissions,
    find: (query: string) =>
      collectThreadFindMatches(document.body, query).map((match) => match.range.toString()),
    render(text: string, options: { streaming?: boolean; second?: string; plain?: boolean } = {}) {
      flushSync(() => root.render(
        <main className="t3-chat-scope" style={{ width: 370 }}>
          <form onSubmit={(event) => { event.preventDefault(); submissions++; }}>
            <article id="first" className="question-markdown" data-thread-find-text>
              <Markdown text={text} streaming={options.streaming} onOpenFile={options.plain ? undefined : openFile} />
            </article>
            {options.second ? <article id="second" data-thread-find-text><Markdown text={options.second} /></article> : null}
          </form>
        </main>,
      ));
    },
  },
});
