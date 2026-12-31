import { expect, test } from 'vitest';

import { WorkflowSlots } from '../../../src/services/workflow-slots.js';

test('a raised limit lets a waiting run in with no other run ending', async () => {
  let width = 1;
  const slots = new WorkflowSlots(10);
  const read = async () => width;
  await slots.take('c', read).granted;
  const second = slots.take('c', read);
  await second.ready;
  expect(second.waiting).toBe(true);
  width = 2;
  expect(await second.granted).toBe(true);
  slots.close();
});
