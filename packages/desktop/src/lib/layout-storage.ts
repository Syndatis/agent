/**
 * Storage for react-resizable-panels' saved layouts. Node 22 has a
 * localStorage global whose methods are undefined unless the process was
 * started with --localstorage-file, so a `typeof localStorage` check passes
 * and the library then fails on `storage.getItem`. The method is probed, and
 * a store that keeps nothing stands in (tests, server rendering).
 */
export const layoutStorage: Pick<Storage, 'getItem' | 'setItem'> =
  typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
    ? localStorage
    : { getItem: () => null, setItem: () => {} };
