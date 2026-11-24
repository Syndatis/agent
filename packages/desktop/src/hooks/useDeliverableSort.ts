import { useCallback, useState } from 'react';

import {
  readDeliverableSort,
  writeDeliverableSort,
  type DeliverableSort,
  type DeliverableSurface,
} from '../lib/deliverable-sort';

/**
 * The sort of one surface's deliverables list, kept in local storage
 * (`syndatis.deliverables.<surface>.sort`) so the next list there opens the
 * same way. The filter text is component state and is not kept.
 */
export function useDeliverableSort(surface: DeliverableSurface): [DeliverableSort, (sort: DeliverableSort) => void] {
  const [sort, setSort] = useState<DeliverableSort>(() => readDeliverableSort(surface));

  const update = useCallback((next: DeliverableSort) => {
    setSort(next);
    writeDeliverableSort(surface, next);
  }, [surface]);

  return [sort, update];
}
