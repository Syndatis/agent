/** Where the research map draws its areas: circles sized by rank score, related ones near each other. */

export interface LayoutNode { id: string; radius: number }
export interface LayoutLink { from: string; to: string; strength: number }
export interface Point { x: number; y: number }

const MIN_RADIUS = 52;
const MAX_RADIUS = 105;
const GAP = 26;
const STEPS = 400;
/** The canvas is wider than it is high. */
const STRETCH = 1.45;

/** A circle's area, not its width, follows the score. */
export function radiusOf(score: number, largest: number): number {
  return Math.round(MIN_RADIUS + (MAX_RADIUS - MIN_RADIUS) * Math.sqrt(Math.max(0, score) / (largest || 1)));
}

/**
 * A small force layout without randomness, so the same map always looks the
 * same: the nodes start on a spiral in the order given (largest in the middle),
 * links pull, circles push each other apart.
 */
export function layoutAreas(nodes: readonly LayoutNode[], links: readonly LayoutLink[], { stretch = STRETCH, gap = GAP, gravity = 0.006 } = {}): Map<string, Point> {
  const points = nodes.map((node, i) => {
    const angle = i * 2.399963; // the golden angle
    const distance = 130 * Math.sqrt(i);
    return { ...node, x: Math.cos(angle) * distance * stretch, y: Math.sin(angle) * distance };
  });
  const at = new Map(points.map((point) => [point.id, point]));
  for (let step = 0; step < STEPS; step++) {
    const heat = 1 - step / STEPS;
    for (const link of links) {
      const a = at.get(link.from); const b = at.get(link.to);
      if (!a || !b) continue;
      const dx = b.x - a.x; const dy = b.y - a.y;
      const length = Math.hypot(dx, dy) || 1;
      const pull = ((length - (a.radius + b.radius + gap * 2)) / length) * 0.06 * link.strength * heat;
      a.x += dx * pull; a.y += dy * pull; b.x -= dx * pull; b.y -= dy * pull;
    }
    for (const point of points) { point.x *= 1 - gravity * heat; point.y *= 1 - gravity * stretch * heat; }
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i]; const b = points[j];
        const dx = b.x - a.x || 0.1; const dy = b.y - a.y || 0.1;
        const length = Math.hypot(dx, dy);
        const overlap = a.radius + b.radius + gap - length;
        if (overlap <= 0) continue;
        const push = overlap / length / 2;
        a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push;
      }
    }
  }
  return new Map(points.map(({ id, x, y }) => [id, { x: Math.round(x), y: Math.round(y) }]));
}

/** The part of an area's circle its subgroups may fill: the rest, at the top, holds its name. */
const INNER = 0.8;
const INNER_DOWN = 0.13;

/** Subgroups as circles inside their area's: offsets from its centre, and radii. */
export function packInside(groups: ReadonlyArray<{ id: string; score: number }>, links: readonly LayoutLink[], radius: number): Map<string, Point & { radius: number }> {
  if (groups.length === 0) return new Map();
  const largest = Math.max(...groups.map((group) => group.score));
  const nodes = groups.map((group) => ({ id: group.id, radius: radiusOf(group.score, largest) }));
  const points = layoutAreas(nodes, links, { stretch: 1, gap: 9, gravity: 0.03 });
  const at = nodes.map((node) => ({ ...node, ...points.get(node.id)! }));
  const middle = (axis: 'x' | 'y') => (Math.min(...at.map((node) => node[axis] - node.radius)) + Math.max(...at.map((node) => node[axis] + node.radius))) / 2;
  const [x, y] = [middle('x'), middle('y')];
  const reach = Math.max(...at.map((node) => Math.hypot(node.x - x, node.y - y) + node.radius));
  // Two circles alone would fill half the area each: no larger than this looks like a part of it.
  const scale = Math.min((radius * INNER) / reach, (radius * 0.42) / Math.max(...at.map((node) => node.radius)));
  return new Map(at.map((node) => [node.id, { x: (node.x - x) * scale, y: (node.y - y) * scale + radius * INNER_DOWN, radius: node.radius * scale }]));
}
