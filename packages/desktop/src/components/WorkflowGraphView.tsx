/**
 * WorkflowGraphView - read-only ReactFlow view of a workflow graph. The run
 * view highlights the current and visited states; the workflow editor opens
 * a state's properties when one is clicked.
 */

import {
  getOutgoingEdges,
  normalizeHumanOption,
  STATE_TYPE_COLORS,
  type OutgoingEdge,
} from '@syndatis-agent/core/services/workflow-graph';
import type { HumanOption, StateConfig, StateType } from '@syndatis-agent/core/types/state-machine';
import React, { useEffect, useRef, useState, useMemo } from 'react';
import ReactFlow, {
  Background,
  Controls,
  Edge,
  EdgeLabelRenderer,
  EdgeProps,
  MarkerType,
  Node,
  Position,
  type ReactFlowInstance,
} from 'reactflow';

import 'reactflow/dist/style.css';
import styles from './WorkflowGraphView.module.css';

// ----------------------------------------------------------------------------
// SideRouteEdge — custom edge for long & back-edges that would otherwise
// cut straight through intermediate nodes. Draws an axis-aligned path that
// exits the source on its right, swings out to a per-edge side lane past
// the widest rank, runs vertically, then re-enters the target on its right.
// Each long edge gets its own lane (different X) so multiple side-routed
// edges don't stack on top of each other.
// ----------------------------------------------------------------------------
interface SideRouteData {
  srcX: number;
  srcY: number;
  laneX: number;
  tgtX: number;
  tgtY: number;
}

const SideRouteEdge: React.FC<EdgeProps> = ({
  id,
  data,
  style,
  label,
  markerEnd,
  labelStyle,
  labelBgStyle,
}) => {
  const d = data as SideRouteData;
  const r = 8; // corner radius
  // laneX is always to the right of both source and target (we picked it
  // past the widest rank), so dirOut = +1 always.
  const vertDir = d.tgtY >= d.srcY ? 1 : -1;
  const rr = Math.min(r, Math.abs(d.tgtY - d.srcY) / 2, Math.abs(d.laneX - d.srcX) / 2, Math.abs(d.laneX - d.tgtX) / 2);
  // Path: src → lane (horizontal), lane (vertical), lane → tgt (horizontal),
  // with rounded corners at the two lane bends.
  const path = [
    `M ${d.srcX} ${d.srcY}`,
    `L ${d.laneX - rr} ${d.srcY}`,
    `Q ${d.laneX} ${d.srcY} ${d.laneX} ${d.srcY + vertDir * rr}`,
    `L ${d.laneX} ${d.tgtY - vertDir * rr}`,
    `Q ${d.laneX} ${d.tgtY} ${d.laneX - rr} ${d.tgtY}`,
    `L ${d.tgtX} ${d.tgtY}`,
  ].join(' ');

  const labelY = (d.srcY + d.tgtY) / 2;

  return (
    <>
      <path
        id={id}
        d={path}
        fill="none"
        style={style as React.CSSProperties}
        markerEnd={markerEnd}
        className="react-flow__edge-path"
      />
      {label && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${d.laneX}px, ${labelY}px)`,
              fontSize: '10px',
              color: 'var(--text-secondary)',
              background: 'var(--bg-primary)',
              border: '1px solid var(--border-color)',
              padding: '1px 4px',
              borderRadius: '3px',
              pointerEvents: 'all',
              ...(labelStyle ?? {}),
              ...(labelBgStyle ?? {}),
            }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
};

const EDGE_TYPES = { sideRoute: SideRouteEdge };

interface WorkflowGraphViewProps {
  config: any | null;
  currentState: string | null;
  visitedStates: Set<string>;
  /** When provided, single-clicking a node fires this callback with the state name. */
  onStateClick?: (stateName: string) => void;
}


/** Edge strokes by kind of edge, idle and leaving the active state. */
const EDGE_STROKES: Record<OutgoingEdge['source'], { idle: string; active: string }> = {
  transition: { idle: 'var(--text-secondary)', active: '#48bb78' },
  option: { idle: '#48bb78', active: '#68d391' },
  targetState: { idle: '#ed64a6', active: '#f687b3' },
  foreachRepeat: { idle: '#9f7aea', active: '#b794f4' },
  foreachFinish: { idle: '#9f7aea', active: '#b794f4' },
  errorTransition: { idle: '#e53e3e', active: '#e53e3e' },
};

/**
 * A state's edges as core reads them, so the graph shows the edges the
 * runtime follows. A HumanInTheLoop option is read the loose ways a model
 * writes one (`target` for `transition`) and labelled with what the user sees.
 */
export function graphEdges(state: StateConfig): OutgoingEdge[] {
  if (state.type !== 'HumanInTheLoop' || !Array.isArray(state.options)) return getOutgoingEdges(state);
  const options = state.options.map((option: HumanOption) => {
    const { transition, name } = normalizeHumanOption(option);
    return { ...option, transition, name: option.label || name };
  });
  return getOutgoingEdges({ ...state, options });
}

/** The label drawn on an edge: Foreach edges and an Operation's exit read as the run does. */
function edgeLabel(state: StateConfig, edge: OutgoingEdge): string {
  switch (edge.source) {
    case 'foreachRepeat':
      return 'each';
    case 'foreachFinish':
      return 'done';
    case 'targetState':
      return (state as { requiredTransition?: string }).requiredTransition || 'complete';
    default:
      return edge.label;
  }
}

const WorkflowGraphView: React.FC<WorkflowGraphViewProps> = ({
  config,
  currentState,
  visitedStates,
  onStateClick,
}) => {
  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);

  useEffect(() => {
    if (!config?.states) {
      setNodes([]);
      setEdges([]);
      return;
    }

    // ------------------------------------------------------------------
    // Topological-ish layout.
    //
    // Rank each state by its longest path from `initialState` along
    // forward edges (transitions, HITL options, Operation targets,
    // Subagent targets, error transitions). Cyclic back-edges
    // (e.g. `check_iteration_limit → optimize`) don't bump the rank
    // past the cycle entry, so the graph reads left-to-right as a
    // pipeline with loops bending back rather than as a jumbled grid.
    //
    // After ranking, group nodes by rank and lay each rank out
    // vertically centred on the column. States unreachable from
    // `initialState` get placed in their own rightmost column so they
    // remain visible without distorting the main flow.
    // ------------------------------------------------------------------
    const states = config.states as StateConfig[];
    const edgesOf = new Map<string, OutgoingEdge[]>();
    for (const s of states) edgesOf.set(s.name, graphEdges(s));
    const outgoing = new Map<string, string[]>();
    for (const [name, list] of edgesOf) outgoing.set(name, list.map((e) => e.target));

    const start = config.initialState ?? config.states[0]?.name;

    // Classify edges by DFS from `start`: any edge into a GRAY (on the
    // current DFS stack) node is a back-edge — ignoring those flattens
    // the graph into a DAG without breaking any forward structure.
    // Without this, Bellman-Ford-style relaxation on a cyclic graph
    // keeps incrementing cycle-node depths until the |V| pass cap,
    // producing the giant gaps between cluster columns we saw.
    const color = new Map<string, 'white' | 'gray' | 'black'>();
    for (const s of config.states) color.set(s.name, 'white');
    const backEdges = new Set<string>();
    const edgeKey = (u: string, v: string) => `${u}${v}`;

    if (start && color.has(start)) {
      // Iterative DFS so deep workflows don't blow the JS stack.
      const stack: Array<{ node: string; iter: number }> = [{ node: start, iter: 0 }];
      color.set(start, 'gray');
      while (stack.length) {
        const frame = stack[stack.length - 1];
        const succs = outgoing.get(frame.node) ?? [];
        if (frame.iter >= succs.length) {
          color.set(frame.node, 'black');
          stack.pop();
          continue;
        }
        const next = succs[frame.iter++];
        const c = color.get(next);
        if (c === 'gray') {
          backEdges.add(edgeKey(frame.node, next));
        } else if (c === 'white') {
          color.set(next, 'gray');
          stack.push({ node: next, iter: 0 });
        }
        // 'black' → forward/cross edge; keep it.
      }
    }

    // Longest-path on the DAG (back-edges removed) via Kahn's
    // topological sort. Each node's depth is the longest forward path
    // length from `start`, which is exactly what we want for column
    // assignment.
    const depth = new Map<string, number>();
    for (const s of config.states) depth.set(s.name, -1);
    if (start) depth.set(start, 0);

    const inDeg = new Map<string, number>();
    for (const s of config.states) inDeg.set(s.name, 0);
    for (const [u, vs] of outgoing.entries()) {
      for (const v of vs) {
        if (backEdges.has(edgeKey(u, v))) continue;
        if (!inDeg.has(v)) continue;
        inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
      }
    }

    const ready: string[] = [];
    for (const [n, d] of inDeg.entries()) if (d === 0) ready.push(n);
    while (ready.length) {
      const u = ready.shift()!;
      const du = depth.get(u) ?? -1;
      for (const v of outgoing.get(u) ?? []) {
        if (backEdges.has(edgeKey(u, v))) continue;
        if (du >= 0) {
          const dv = depth.get(v) ?? -1;
          if (du + 1 > dv) depth.set(v, du + 1);
        }
        const remaining = (inDeg.get(v) ?? 0) - 1;
        inDeg.set(v, remaining);
        if (remaining === 0) ready.push(v);
      }
    }

    let maxDepth = 0;
    for (const d of depth.values()) maxDepth = Math.max(maxDepth, d);
    for (const s of config.states) {
      if ((depth.get(s.name) ?? -1) < 0) {
        // Unreachable — park it in its own column past the rest.
        depth.set(s.name, maxDepth + 1);
      }
    }

    // Group nodes by rank and assign within-rank slots in input order
    // so the layout is stable across re-renders.
    const ranks = new Map<number, string[]>();
    for (const s of config.states) {
      const d = depth.get(s.name) ?? 0;
      if (!ranks.has(d)) ranks.set(d, []);
      ranks.get(d)!.push(s.name);
    }
    const rankIndex = new Map<string, number>();
    const rankSize = new Map<number, number>();
    for (const [d, names] of ranks.entries()) {
      rankSize.set(d, names.length);
      names.forEach((n, i) => rankIndex.set(n, i));
    }
    const tallestRank = Math.max(1, ...Array.from(rankSize.values()));

    // Top-to-bottom layout: depth (rank) advances down the Y axis;
    // sibling slots within a rank spread across the X axis. This fits
    // the new 3-column shell (graph | log | inspector) where the graph
    // is a tall narrow strip — a horizontal pipeline would scroll off
    // the side immediately.
    const horizontalSpacing = 200; // gap between siblings within a rank (along X)
    const verticalSpacing = 130;   // gap between successive ranks (along Y)
    const nodeWidth = 170;
    const nodeHeight = 78;         // approx — drives side-route Y anchors
    const nodePos = new Map<string, { x: number; y: number }>();

    const newNodes: Node[] = config.states.map((state: any) => {
      const typeColor = STATE_TYPE_COLORS[state.type as StateType] ?? STATE_TYPE_COLORS.SimpleTask;
      const isActive = currentState === state.name;
      const isVisited = visitedStates.has(state.name);
      const d = depth.get(state.name) ?? 0;
      const slot = rankIndex.get(state.name) ?? 0;
      const slots = rankSize.get(d) ?? 1;
      // Center each rank horizontally against the widest one so the
      // overall pipeline reads as a centred column with the broader
      // fan-in/out ranks bulging symmetrically.
      const leftOffset = ((tallestRank - slots) * horizontalSpacing) / 2;

      const x = leftOffset + slot * horizontalSpacing + 20;
      const y = d * verticalSpacing + 20;
      nodePos.set(state.name, { x, y });
      return {
        id: state.name,
        type: 'default',
        position: { x, y },
        data: {
          label: (
            <div
              className={`${styles.nodeContent} ${isActive ? styles.active : ''} ${isVisited ? styles.visited : ''}`}
            >
              <div className={styles.nodeHeader}>
                <span className={styles.nodeName}>{state.name}</span>
                {isVisited && !isActive && <span className={styles.checkmark}>&#10003;</span>}
                <span
                  className={styles.typeBadge}
                  style={{ backgroundColor: typeColor }}
                >
                  {state.type}
                </span>
              </div>
              {state.description && (
                <div className={styles.nodeDescription}>
                  {String(state.description).substring(0, 60)}
                  {String(state.description).length > 60 ? '…' : ''}
                </div>
              )}
            </div>
          ),
        },
        style: {
          background: isActive ? 'var(--success-bg)' : 'var(--bg-primary)',
          border: `${isActive ? '3px' : '2px'} solid ${isActive ? '#48bb78' : typeColor}`,
          borderRadius: '8px',
          padding: 0,
          width: nodeWidth,
          // Glow on the active node so it pops even in a dense pipeline
          // (3px green border alone is easy to miss when 10+ siblings
          // share the same screen).
          boxShadow: isActive
            ? '0 0 0 2px rgba(72, 187, 120, 0.35), 0 0 18px rgba(72, 187, 120, 0.55)'
            : undefined,
        },
        sourcePosition: Position.Bottom,
        targetPosition: Position.Top,
      };
    });

    // Every edge gets an arrowhead so direction is unambiguous, even
    // when ReactFlow's auto-routing bends a back-edge through the
    // graph. Colour the marker to match the stroke so it doesn't look
    // pasted on.
    const arrow = (stroke: string) => ({
      type: MarkerType.ArrowClosed,
      color: stroke,
      width: 18,
      height: 18,
    });

    // ---------------------------------------------------------------
    // Edge collection + side-route lane assignment.
    //
    // An edge is "long" when its source and target are not in
    // adjacent ranks (rankDelta !== 1). That covers:
    //   - back-edges (rankDelta <= 0) — e.g. `check_iteration_limit →
    //     optimize` looping back
    //   - skip-forward edges (rankDelta >= 2) — e.g. an error
    //     transition that jumps across several ranks
    //   - same-rank edges (rankDelta === 0)
    //
    // Long edges get routed through their own side lane (a vertical
    // column past the widest rank) so they don't slice through the
    // intermediate nodes between source and target. Each long edge
    // gets its OWN lane X so multiple side-routed edges don't stack.
    // ---------------------------------------------------------------
    interface RawEdge {
      id: string;
      source: string;
      target: string;
      label?: string;
      stroke: string;
      strokeWidth: number;
      animated: boolean;
      dashed?: boolean;
    }
    const raw: RawEdge[] = [];
    for (const state of states) {
      const isFromActive = currentState === state.name;
      (edgesOf.get(state.name) ?? []).forEach((edge, index) => {
        const error = edge.source === 'errorTransition';
        const strokes = EDGE_STROKES[edge.source];
        raw.push({
          id: `${state.name}-${edge.target}-${edge.source}-${index}`,
          source: state.name,
          target: edge.target,
          label: edgeLabel(state, edge),
          stroke: isFromActive ? strokes.active : strokes.idle,
          strokeWidth: isFromActive && !error ? 2 : 1.5,
          animated: isFromActive && !error,
          dashed: error,
        });
      });
    }

    // Rightmost X any node occupies, used as the inner edge of the
    // side-lane column. Add a generous margin so the first lane
    // doesn't run flush against the rightmost node.
    let maxNodeRight = 0;
    for (const { x } of nodePos.values()) {
      maxNodeRight = Math.max(maxNodeRight, x + nodeWidth);
    }
    const laneBase = maxNodeRight + 60;
    const laneSpacing = 28;

    // ---------------------------------------------------------------
    // Per-node right-edge slot assignment for long edges.
    //
    // Multiple long edges entering OR exiting the same node would all
    // anchor at the node's right-middle and the arrowheads would
    // stack. To prevent that, each long edge gets a slot index along
    // the right edge of its source and target node, and slots are
    // spread evenly through the node's vertical extent so they don't
    // overlap and don't fall outside the node body either.
    //
    // Slots use the band [0.2 * nodeHeight, 0.8 * nodeHeight] from
    // the node top — wide enough for half a dozen siblings, tight
    // enough that no slot lands outside the visible node body.
    // ---------------------------------------------------------------
    const longEdgeIdx = new Set<number>();
    raw.forEach((e, i) => {
      const sd = depth.get(e.source);
      const td = depth.get(e.target);
      if (sd === undefined || td === undefined) return;
      if (td - sd !== 1) longEdgeIdx.add(i);
    });

    // First pass: count per-node siblings; second pass: assign slots.
    const exitCount = new Map<string, number>();
    const enterCount = new Map<string, number>();
    raw.forEach((e, i) => {
      if (!longEdgeIdx.has(i)) return;
      exitCount.set(e.source, (exitCount.get(e.source) ?? 0) + 1);
      enterCount.set(e.target, (enterCount.get(e.target) ?? 0) + 1);
    });
    const exitSlotNext = new Map<string, number>();
    const enterSlotNext = new Map<string, number>();
    const exitSlot = new Map<number, number>();
    const enterSlot = new Map<number, number>();
    raw.forEach((e, i) => {
      if (!longEdgeIdx.has(i)) return;
      const sN = exitSlotNext.get(e.source) ?? 0;
      const tN = enterSlotNext.get(e.target) ?? 0;
      exitSlot.set(i, sN);
      enterSlot.set(i, tN);
      exitSlotNext.set(e.source, sN + 1);
      enterSlotNext.set(e.target, tN + 1);
    });

    // Map (slotIndex, totalSlots) → Y offset from node top, clamped
    // to the [0.2, 0.8] band. With totalSlots === 1 the slot lands at
    // mid-height (the visual default). With more, slots spread evenly
    // across the band; if a node ever has >10 siblings the spacing
    // gets tight but still stays inside the node body.
    const slotY = (slot: number, total: number): number => {
      if (total <= 1) return nodeHeight / 2;
      const top = nodeHeight * 0.2;
      const bottom = nodeHeight * 0.8;
      return top + ((bottom - top) * slot) / (total - 1);
    };

    let nextLane = 0;
    const newEdges: Edge[] = raw.map((e, i) => {
      const srcPos = nodePos.get(e.source);
      const tgtPos = nodePos.get(e.target);
      const isLong = longEdgeIdx.has(i);

      if (!isLong || !srcPos || !tgtPos) {
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          label: e.label,
          animated: e.animated,
          type: 'smoothstep',
          style: {
            stroke: e.stroke,
            strokeWidth: e.strokeWidth,
            ...(e.dashed ? { strokeDasharray: '3,3' } : {}),
          },
          markerEnd: arrow(e.stroke),
          labelStyle: { fontSize: '10px', fill: 'var(--text-secondary)' },
          labelBgStyle: { fill: 'var(--bg-primary)', fillOpacity: 0.9 },
        };
      }

      // Long edge → assign a unique side lane and per-node right-edge
      // slot so multiple side-routed edges don't stack on the same
      // anchor point. nodeHeight is approximate; the actual rendered
      // node height varies a little with description length but the
      // 78px estimate is close enough that slots stay inside the
      // visible node body.
      const lane = nextLane++;
      const laneX = laneBase + lane * laneSpacing;
      const srcSlot = exitSlot.get(i) ?? 0;
      const tgtSlot = enterSlot.get(i) ?? 0;
      const srcTotal = exitCount.get(e.source) ?? 1;
      const tgtTotal = enterCount.get(e.target) ?? 1;
      const srcX = srcPos.x + nodeWidth;
      const srcY = srcPos.y + slotY(srcSlot, srcTotal);
      const tgtX = tgtPos.x + nodeWidth;
      const tgtY = tgtPos.y + slotY(tgtSlot, tgtTotal);

      return {
        id: e.id,
        source: e.source,
        target: e.target,
        label: e.label,
        animated: e.animated,
        type: 'sideRoute',
        data: { srcX, srcY, laneX, tgtX, tgtY } satisfies SideRouteData,
        style: {
          stroke: e.stroke,
          strokeWidth: e.strokeWidth,
          fill: 'none',
          ...(e.dashed ? { strokeDasharray: '3,3' } : {}),
        },
        markerEnd: arrow(e.stroke),
        labelStyle: { fontSize: '10px', fill: 'var(--text-secondary)' },
        labelBgStyle: { fill: 'var(--bg-primary)', fillOpacity: 0.9 },
      };
    });

    setNodes(newNodes);
    setEdges(newEdges);
  }, [config, currentState, visitedStates]);

  const edgeTypes = useMemo(() => EDGE_TYPES, []);

  // `fitView` fits once, at the first render. The pane is sized after that
  // (the inspector and the log open beside it), which left the graph cut off
  // at the left edge; fit again whenever the pane changes size.
  const flow = useRef<ReactFlowInstance | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const hasConfig = !!config;
  useEffect(() => {
    const el = wrapper.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => flow.current?.fitView({ padding: 0.12 }));
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [hasConfig]);
  useEffect(() => {
    const frame = requestAnimationFrame(() => flow.current?.fitView({ padding: 0.12 }));
    return () => cancelAnimationFrame(frame);
  }, [nodes.length]);

  if (!config) {
    return <div className={styles.emptyGraph}>No workflow config available</div>;
  }

  return (
    <div className={styles.graphWrapper} ref={wrapper}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        edgeTypes={edgeTypes}
        fitView
        onInit={(instance) => { flow.current = instance; }}
        proOptions={{ hideAttribution: true }}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={!!onStateClick}
        zoomOnScroll
        panOnScroll
        minZoom={0.3}
        maxZoom={2}
        onNodeClick={onStateClick ? (_e, node) => onStateClick(node.id) : undefined}
      >
        <Background color="var(--border-hover)" gap={20} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
};

// Memoize so the editor's frequent re-renders (composer keystrokes, streamed
// tokens) don't redraw the graph. Default Object.is comparison is enough
// because callers stabilize the props (config only changes on graph_updated,
// callbacks via useCallback, visitedStates via a module-scope EMPTY_SET).
export default React.memo(WorkflowGraphView);
