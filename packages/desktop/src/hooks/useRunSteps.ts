import { projectRun, type Entry, type SessionEventLike, type ViewState } from '@syndatis-agent/session-view';
import { useCallback, useEffect, useRef, useState } from 'react';

import { getRunEvents } from '../lib/api';
import { errorText } from '../lib/error-text';

export interface RunSteps {
  /** The run's steps projected on their own, once loaded; `omitted` counts the earlier ones the server left out. */
  run: { state: ViewState; omitted: number } | null;
  loading: boolean;
  /** Why the last load failed; empty otherwise. */
  error: string;
  /** Loads the steps unless they are loaded or on their way; after a failure it asks again. */
  load: () => void;
}

/**
 * The steps of a subagent run the outline replay left closed
 * (`GET /:id/runs/:runId/events`), read when its box is opened, for the
 * desktop transcript and the phone's.
 */
export function useRunSteps(
  sessionId: string | undefined,
  entry: Pick<Extract<Entry, { kind: 'collapsed' }>, 'runId' | 'fromSeq' | 'toSeq'>,
): RunSteps {
  const [run, setRun] = useState<RunSteps['run']>(null);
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
  const { runId, fromSeq, toSeq } = entry;

  const load = useCallback(() => {
    if (run || inFlight.current || !sessionId) return;
    inFlight.current = true;
    setLoading(true);
    setError('');
    getRunEvents(sessionId, runId, fromSeq, toSeq)
      .then(({ events, omitted }) => {
        if (mounted.current) setRun({ state: projectRun(events as Array<{ seq: number; event: SessionEventLike }>), omitted });
      })
      .catch((err: unknown) => {
        if (mounted.current) setError(errorText(err));
      })
      .finally(() => {
        inFlight.current = false;
        if (mounted.current) setLoading(false);
      });
  }, [run, sessionId, runId, fromSeq, toSeq]);

  return { run, loading, error, load };
}
