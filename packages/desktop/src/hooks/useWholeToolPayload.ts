import { wholePayloadOf, type ToolCallEntry } from '@syndatis-agent/session-view';
import { useCallback, useEffect, useRef, useState } from 'react';

import { getSessionEvent } from '../lib/api';
import { errorText } from '../lib/error-text';

export interface WholeToolPayload {
  /** The call's arguments or its result read whole, once loaded. */
  whole: { args?: unknown; result?: unknown } | null;
  loading: boolean;
  /** Why the last load failed; empty otherwise. */
  error: string;
  /** Whether there is more to load: the replay cut this call and nothing whole is loaded yet. */
  canLoad: boolean;
  load: () => void;
}

/**
 * A tool call the replay sent cut (`call.truncated`), read whole from its
 * stored event (`GET /:id/events/:seq`) when asked, for the desktop and the
 * phone.
 */
export function useWholeToolPayload(sessionId: string | undefined, call: Pick<ToolCallEntry, 'truncated'>): WholeToolPayload {
  const [whole, setWhole] = useState<WholeToolPayload['whole']>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const seq = call.truncated?.seq;

  const load = useCallback(() => {
    if (!sessionId || seq === undefined || inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setError('');
    getSessionEvent(sessionId, seq)
      .then(({ event }) => {
        if (mounted.current) setWhole(wholePayloadOf(event));
      })
      .catch((err: unknown) => {
        if (mounted.current) setError(errorText(err));
      })
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setLoading(false);
      });
  }, [sessionId, seq]);

  return { whole, loading, error, canLoad: !!sessionId && seq !== undefined && !whole, load };
}
