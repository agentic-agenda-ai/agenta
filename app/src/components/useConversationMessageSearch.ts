import { useEffect, useMemo, useState } from "react";
import type { ConversationSearchHit } from "../protocol";
import { useApp } from "../state";

export function useConversationMessageSearch(query: string, scope: string | undefined) {
  const { connection, rpc } = useApp();
  // The same text can be re-entered or searched in another list while an earlier request is in flight.
  const request = useMemo(() => query && scope && connection === "online" ? { query, scope } : undefined,
    [query, scope, connection]);
  const [response, setResponse] = useState<{ request: NonNullable<typeof request>; hits: ConversationSearchHit[] | null }>();

  useEffect(() => {
    if (!request) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void rpc<ConversationSearchHit[]>("session.search", { query: request.query }, { quiet: true }).then(
        (hits) => { if (current) setResponse({ request, hits }); },
        () => { if (current) setResponse({ request, hits: null }); },
      );
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [request, rpc]);

  return request && response?.request === request ? response.hits : undefined;
}
