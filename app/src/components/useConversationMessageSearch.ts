import { useEffect, useMemo, useState } from "react";
import type { ConversationSearchHit } from "../protocol";
import { useApp } from "../state";

const noSearchHits: ConversationSearchHit[] = [];

export function conversationSearchPhrase(query: string) {
  const trimmed = query.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

export function useConversationMessageSearch(query: string, scope: string | undefined, attempt = 0) {
  const { connection, rpc } = useApp();
  const phrase = conversationSearchPhrase(query);
  // Re-entering a query, changing scope or reconnecting starts a new request.
  const request = useMemo(() => phrase && scope && connection === "online" ? { phrase } : undefined,
    [phrase, scope, connection, rpc, attempt]);
  const [response, setResponse] = useState<{ request: NonNullable<typeof request>; hits: ConversationSearchHit[] | null }>();

  useEffect(() => {
    if (!request) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void rpc<ConversationSearchHit[]>("session.search", { query: request.phrase }, { quiet: true }).then(
        (hits) => { if (current) setResponse({ request, hits }); },
        () => { if (current) setResponse({ request, hits: null }); },
      );
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [request, rpc]);

  if (scope && connection === "online" && query.trim() && !phrase) return noSearchHits;
  return request && response?.request === request ? response.hits : undefined;
}
