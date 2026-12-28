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
export function layoutAreas(nodes: readonly LayoutNode[], links: readonly LayoutLink[]): Map<string, Point> {
  const points = nodes.map((node, i) => {
    const angle = i * 2.399963; // the golden angle
    const distance = 130 * Math.sqrt(i);
    return { ...node, x: Math.cos(angle) * distance * STRETCH, y: Math.sin(angle) * distance };
  });
  const at = new Map(points.map((point) => [point.id, point]));
  for (let step = 0; step < STEPS; step++) {
    const heat = 1 - step / STEPS;
    for (const link of links) {
      const a = at.get(link.from); const b = at.get(link.to);
      if (!a || !b) continue;
      const dx = b.x - a.x; const dy = b.y - a.y;
      const length = Math.hypot(dx, dy) || 1;
      const pull = ((length - (a.radius + b.radius + GAP * 2)) / length) * 0.06 * link.strength * heat;
      a.x += dx * pull; a.y += dy * pull; b.x -= dx * pull; b.y -= dy * pull;
    }
    for (const point of points) { point.x *= 1 - 0.006 * heat; point.y *= 1 - 0.006 * STRETCH * heat; }
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i]; const b = points[j];
        const dx = b.x - a.x || 0.1; const dy = b.y - a.y || 0.1;
        const length = Math.hypot(dx, dy);
        const overlap = a.radius + b.radius + GAP - length;
        if (overlap <= 0) continue;
        const push = overlap / length / 2;
        a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push;
      }
    }
  }
  return new Map(points.map(({ id, x, y }) => [id, { x: Math.round(x), y: Math.round(y) }]));
}
