import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import StandaloneChat from "../src/components/StandaloneChat";
import { ConversationFilesDialog } from "../src/components/ConversationFiles";
import { ConversationArtifactWorkspace, useConversationTabs } from "../src/components/ConversationArtifacts";
import { TooltipProvider } from "../src/components/t3-ui/tooltip";
import { openMessage } from "../src/components/ConversationSearch";
import { TodoConversation } from "../src/components/TodoConversation";
import { AgentFormModal, AgentsView } from "../src/components/AgentsView";
import { conversationDraftKey, useConversationDraft } from "../src/lib/conversation-drafts";
import type { Session } from "../src/protocol";
import { AppProvider, useApp } from "../src/state";
import "../src/styles.css";
import "../src/theme.css";
import "../src/styles/t3-chat.css";

function MultiSessionFixture({ sessions }: { sessions: Session[] }) {
  const { eventsBySession, loadEvents } = useApp();
  const tabs = useConversationTabs(sessions[0].id);
  const activeSessionId = tabs.active && tabs.active.kind !== "draft" ? tabs.active.sessionId : undefined;
  const session = sessions.find((entry) => entry.id === activeSessionId) ?? sessions[0];
  const draft = useConversationDraft(conversationDraftKey("session", `multi:${session.id}`));
  useEffect(() => { void loadEvents(session.id).catch(() => {}); }, [session.id, loadEvents]);

  return (
    <ConversationArtifactWorkspace session={session} navigation={{ sessions, tabs }} heading={<h1>Todo conversation fixture</h1>}>
      <div className="detail-body todo-session-body">
        <TodoConversation session={session} events={eventsBySession[session.id]} emptyTitle="Conversation"
          pendingApprovalId={undefined} />
        <textarea aria-label="Session draft fixture" value={draft.draft.text} disabled={!draft.ready}
          onChange={(event) => draft.setDraft({ text: event.target.value })} />
      </div>
    </ConversationArtifactWorkspace>
  );
}

function Fixture() {
  const { bootstrap, toasts } = useApp();
  const [selected, select] = useState("project");
  const [target, setTarget] = useState<{ sessionId: string; seq: number; request: number }>();
  const [navigation, setNavigation] = useState("");
  useEffect(() => {
    function reveal(event: Event) {
      const { sessionId, seq } = (event as CustomEvent<{ sessionId: string; seq: number }>).detail;
      select(sessionId);
      setTarget((previous) => ({ sessionId, seq, request: (previous?.request ?? 0) + 1 }));
    }
    window.addEventListener("agenta:open-message", reveal);
    return () => window.removeEventListener("agenta:open-message", reveal);
  }, []);
  const draft = useConversationDraft(conversationDraftKey("session", selected));
  if (!bootstrap) return null;
  const session = bootstrap.sessions.find(({ id }) => id === selected);
  return (
    <>
      <nav>
        {["project", "other", "history", "draft", "files", "multi", "antigravity-agent", "antigravity-draft", "dsh-draft", "agents"].map((id) =>
          <button key={id} onClick={() => { select(id); setTarget(undefined); }}>{id}</button>)}
        <button onClick={() => openMessage({ sessionId: "project", seq: 1 })}>Find prompt</button>
        <button onClick={() => draft.setDraft({ context: [{ kind: "thread", sessionId: "other", label: "Other transcript" }] })}>Seed reference</button>
        <output id="navigation">{navigation}</output>
      </nav>
      <main style={{ height: "92vh", display: "flex", flexDirection: "column" }}>
        {selected === "files" ? <ConversationFilesDialog session={bootstrap.sessions[0]} close={() => select("project")} /> :
          selected === "antigravity-agent" ? <AgentFormModal agent={bootstrap.agents.find((agent) => agent.id === "antigravity-agent")}
            onClose={() => select("project")} onSaved={async () => select("antigravity-draft")} /> :
          selected === "agents" ? <AgentsView initialWorkerAgentId="dsh-agent" onOpenSession={() => {}} /> :
          selected === "multi" ? <MultiSessionFixture sessions={bootstrap.sessions.slice(0, 2)} /> : (
          <StandaloneChat key={selected} session={session} independent={!session?.todoId}
            workspaceId={session ? undefined : "repo"}
            groupId={session ? undefined : selected === "antigravity-draft" ? "antigravity-team" : selected === "dsh-draft" ? "dsh-team" : "team"}
            onStarted={(started) => setNavigation(`started:${started.id}`)}
            onOpenTodo={(todo, sessionId) => setNavigation(`todo:${todo.id}:${sessionId}`)}
            onProject={() => {}}
            messageTarget={target}
            onForkedConversation={(child) => setNavigation(`fork:${child.id}`)} />
        )}
      </main>
      {toasts.map((toast) => <div key={toast.id} data-toast={toast.level}>{toast.message}</div>)}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppProvider>
    <TooltipProvider delay={350}>
      <Fixture />
    </TooltipProvider>
  </AppProvider>,
);
