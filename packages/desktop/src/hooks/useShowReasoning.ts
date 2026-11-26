import { useCallback, useEffect, useState } from 'react';

import { readSetting, writeSetting } from '../lib/local-setting';

const STORAGE_KEY = 'syndatis.showReasoning';

function read(): boolean {
  return readSetting(STORAGE_KEY) !== 'false';
}

/**
 * Local-storage backed preference for whether reasoning / thinking
 * content should be visible. Shared across AgentSessionView and the
 * desktop WorkflowEditor so toggling once persists everywhere.
 *
 * The hook also subscribes to the browser `storage` event so a toggle
 * in one window is reflected in another (matters for multi-window
 * Tauri sessions).
 */
export function useShowReasoning(): [boolean, (value: boolean) => void] {
  const [show, setShow] = useState<boolean>(read);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) setShow(read());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const update = useCallback((value: boolean) => {
    setShow(value);
    writeSetting(STORAGE_KEY, value ? 'true' : 'false');
  }, []);

  return [show, update];
}
