import { useCallback, useEffect, useRef, useState } from 'react';

export type EditorMode = 'list' | 'create' | 'edit';

export interface EntityEditorOptions<T> {
  /** What an item is called in fallback messages: "connection", "MCP server". */
  noun: string;
  load: () => Promise<T[]>;
  create: (item: T) => Promise<unknown>;
  /** `key` is the one the item was opened under, so a rename updates it rather than adding another. */
  update: (key: string, item: T) => Promise<unknown>;
  remove: (key: string) => Promise<unknown>;
  duplicate?: (key: string) => Promise<unknown>;
  keyOf: (item: T) => string;
  /** After a save, deletion or copy is stored. */
  onChanged?: () => void;
  initialMode?: EditorMode;
}

export interface EntityEditor<T> {
  mode: EditorMode;
  /** The item open in the form; null when creating. */
  current: T | null;
  items: T[];
  loading: boolean;
  saving: boolean;
  /** A failed load or list action, shown as a banner over the list. */
  error: string | null;
  setError: (error: string | null) => void;
  startCreate: () => void;
  startEdit: (item: T) => void;
  /** Back to the list, or false when already there (the caller closes the editor). */
  cancel: () => boolean;
  /** Creates or updates; throws on failure so the form can show why. */
  save: (item: T) => Promise<void>;
  remove: (key: string) => Promise<void>;
  duplicate: (key: string) => Promise<void>;
  reload: () => Promise<void>;
  /** Runs a list action: a failure goes to the banner, a success clears it and reloads. */
  act: (work: () => Promise<unknown>, failure: string) => Promise<boolean>;
}

const messageOf = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

/**
 * The list / create / edit state of a registry editor (connections, MCP
 * servers, personas): the items, the one open in the form, and the load,
 * save, delete and copy calls with their errors. A save rethrows, so the
 * form shows the server's reason; an update goes to the key the item was
 * opened under, never to whatever the edited name now matches.
 */
export function useEntityEditor<T>(options: EntityEditorOptions<T>): EntityEditor<T> {
  const ops = useRef(options);
  useEffect(() => {
    ops.current = options;
  });

  const [mode, setMode] = useState<EditorMode>(options.initialMode ?? 'list');
  const [current, setCurrent] = useState<T | null>(null);
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await ops.current.load());
    } catch (err) {
      setError(messageOf(err, `Failed to load ${ops.current.noun}s`));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const startCreate = useCallback(() => {
    setCurrent(null);
    setMode('create');
    setError(null);
  }, []);

  const startEdit = useCallback((item: T) => {
    setCurrent(item);
    setMode('edit');
    setError(null);
  }, []);

  const cancel = useCallback((): boolean => {
    if (mode === 'list') return false;
    setMode('list');
    setCurrent(null);
    return true;
  }, [mode]);

  const save = useCallback(
    async (item: T) => {
      const { create, update, keyOf, noun, onChanged } = ops.current;
      setSaving(true);
      try {
        if (mode === 'edit' && current) await update(keyOf(current), item);
        else await create(item);
      } catch (err) {
        throw new Error(messageOf(err, `Failed to save the ${noun}`));
      } finally {
        setSaving(false);
      }
      setError(null);
      onChanged?.();
      await reload();
      setMode('list');
      setCurrent(null);
    },
    [mode, current, reload],
  );

  const act = useCallback(
    async (work: () => Promise<unknown>, failure: string): Promise<boolean> => {
      try {
        await work();
      } catch (err) {
        setError(messageOf(err, failure));
        return false;
      }
      setError(null);
      ops.current.onChanged?.();
      await reload();
      return true;
    },
    [reload],
  );

  const remove = useCallback(
    async (key: string) => {
      await act(() => ops.current.remove(key), `Failed to delete the ${ops.current.noun}`);
    },
    [act],
  );

  const duplicate = useCallback(
    async (key: string) => {
      const copy = ops.current.duplicate;
      if (!copy) return;
      await act(() => copy(key), `Failed to duplicate the ${ops.current.noun}`);
    },
    [act],
  );

  return {
    mode, current, items, loading, saving, error, setError,
    startCreate, startEdit, cancel, save, remove, duplicate, reload, act,
  };
}
