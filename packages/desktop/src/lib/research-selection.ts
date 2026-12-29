/**
 * What is chosen on the research map: ids of whole areas and of single
 * subgroups. A chosen area stands for all of itself, so its subgroups are
 * never listed beside it.
 */
interface Area { id: string; subgroups?: ReadonlyArray<{ id: string }> }

export type PickState = 'all' | 'some' | 'none';

export function areaPick(picked: readonly string[], area: Area): PickState {
  if (picked.includes(area.id)) return 'all';
  return area.subgroups?.some((group) => picked.includes(group.id)) ? 'some' : 'none';
}

export const groupPicked = (picked: readonly string[], area: Area, group: string): boolean => picked.includes(area.id) || picked.includes(group);

/** Tick or untick an area or subgroup. Unticking a subgroup of a chosen area leaves the area's others chosen. */
export function togglePick(picked: readonly string[], id: string, areas: readonly Area[]): string[] {
  const inside = (area: Area) => (area.subgroups ?? []).map((group) => group.id);
  const parent = areas.find((area) => inside(area).includes(id));
  if (parent && picked.includes(parent.id)) return picked.flatMap((other) => (other === parent.id ? inside(parent).filter((group) => group !== id) : [other]));
  if (picked.includes(id)) return picked.filter((other) => other !== id);
  const own = areas.find((area) => area.id === id);
  const covered = new Set(own ? inside(own) : []);
  return [...picked.filter((other) => !covered.has(other)), id];
}
