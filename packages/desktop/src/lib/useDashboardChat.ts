import { useEffect, useState } from 'react';

import { getDashboardChat, restartDashboardChat } from './api';
import { errorText } from './error-text';

export function useDashboardChat(enabled = true) {
  const [chatId, setChatId] = useState<string>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setError('');
    getDashboardChat()
      .then((id) => { if (current) setChatId(id); })
      .catch((err: unknown) => { if (current) setError(errorText(err)); });
    return () => { current = false; };
  }, [attempt, enabled]);

  const restart = async () => {
    if (!chatId || restarting || !window.confirm('Start a fresh coordinator chat? The previous conversation stays in history. Any turn running in it will stop.')) return;
    setRestarting(true);
    setError('');
    try {
      setChatId(await restartDashboardChat(chatId));
    } catch (err) {
      setError(`Could not restart the chat. ${errorText(err)}`);
    } finally {
      setRestarting(false);
    }
  };

  return { chatId, error, restarting, restart, retry: () => setAttempt((n) => n + 1) };
}
