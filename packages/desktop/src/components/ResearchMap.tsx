/**
 * The research map: the areas of what the user has been working on, as circles
 * sized by their sessions and topics and joined where they relate. Zooming in on
 * one shows its subgroups, which a model finds the first time; opening an area or
 * subgroup shows the note a model wrote about it. Any mix of both can be ticked to
 * open one chat about the selection, on a connection of the user's choice.
 */
import { isConnectionActive, isLLMProvider } from '@syndatis-agent/core/types/connection';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import ReactFlow, { Background, Controls, Handle, Position, useStore, type Edge, type EdgeProps, type Node, type NodeProps, type ReactFlowInstance, type Viewport } from 'reactflow';
import remarkGfm from 'remark-gfm';

import 'reactflow/dist/style.css';

import { ApiError, getConnections, getDefaultConnectionId, researchMap, type AreaDetail, type AreaNode as AreaNodeView, type AreaSummary, type ConnectionConfig, type ResearchMapView } from '../lib/api';
import { errorText } from '../lib/error-text';
import { layoutAreas, packInside, radiusOf } from '../lib/research-layout';
import { areaPick, groupPicked, togglePick, type PickState } from '../lib/research-selection';
import { useBackClose } from '../mobile/useBackClose';

import { MessageLink } from './Message';
import styles from './ResearchMap.module.css';

const POLL_BUSY_MS = 3_000;
const POLL_IDLE_MS = 60_000;
/** From this radius on the screen a circle shows what is inside it. */
const INSIDE_PX = 120;
/** A checkbox on the map, on the screen. */
const PICK_PX = 20;
const CONNECTION_KEY = 'syndatis.researchMap.connection';
const MARKDOWN = { img: () => null, a: MessageLink };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');

/** A checkbox about this large on the screen at any zoom, on the rim of its circle. */
function Pick({ radius, state, label, onPick }: { radius: number; state: PickState; label: string; onPick: () => void }) {
  const zoom = useStore((store) => Math.max(0.25, Math.round(store.transform[2] * 4) / 4));
  // Scaled rather than sized: the browser draws a checkbox of a few px as a ring.
  const scale = Math.min(PICK_PX / zoom, radius * 0.45) / PICK_PX;
  const rim = radius * Math.SQRT1_2;
  return <TriBox className={`${styles.pick} nopan`} state={state} label={label} onChange={onPick}
    style={{ width: PICK_PX, height: PICK_PX, left: radius + rim - PICK_PX / 2, top: radius - rim - PICK_PX / 2, transform: `scale(${scale})` }} />;
}

function TriBox({ state, label, onChange, ...rest }: { state: PickState; label: string; onChange: () => void; className?: string; style?: React.CSSProperties }) {
  return <input type="checkbox" checked={state === 'all'} ref={(box) => { if (box) box.indeterminate = state === 'some'; }} onChange={onChange} aria-label={label} {...rest} />;
}

/** Whether an area's circle is large enough on the screen to show what is inside it. */
const useInside = (radius: number) => useStore((store) => store.transform[2] * radius >= INSIDE_PX);

interface AreaNodeData {
  area: AreaNodeView;
  radius: number;
  state: PickState;
  open: boolean;
  dimmed: boolean;
  onOpen: (id: string) => void;
  onPick: (id: string) => void;
}

const AreaCircle = React.memo(function AreaCircle({ data }: NodeProps<AreaNodeData>) {
  const { area, radius, state, open, dimmed, onOpen, onPick } = data;
  const inside = useInside(radius);
  const divided = inside && !!area.subgroups?.length;
  return <div className={styles.node} data-picked={state !== 'none' || undefined} data-open={open || undefined} data-dimmed={dimmed || undefined} style={{ width: radius * 2, height: radius * 2 }}>
    <Handle type="target" position={Position.Top} className={styles.handle} isConnectable={false} />
    <Handle type="source" position={Position.Bottom} className={styles.handle} isConnectable={false} />
    <button type="button" className={styles.circle} data-divided={divided || undefined} onClick={() => onOpen(area.id)} title={area.description || area.name} aria-label={`${area.name}: ${plural(area.topics, 'topic')}, ${plural(area.sessions, 'session')}`}>
      <strong style={{ fontSize: divided ? radius / 13 : Math.round(radius / 6.2) }}>{area.name}</strong>
      {!inside && <span className={styles.counts}>{plural(area.topics, 'topic')}<br />{plural(area.sessions, 'session')}</span>}
      {inside && !divided && <span className={styles.inner} style={{ fontSize: radius / 14 }}>
        {area.splitting ? <em>Finding subgroups…</em> : area.topTopics.map((topic) => <span key={topic}>{topic}</span>)}
      </span>}
    </button>
    <Pick radius={radius} state={state} label={`Select ${area.name}`} onPick={() => onPick(area.id)} />
  </div>;
});

interface GroupNodeData extends Omit<AreaNodeData, 'area' | 'state'> { group: AreaSummary; picked: boolean; areaRadius: number }

/** A subgroup inside its area's circle, there once that is large enough on the screen. */
const GroupCircle = React.memo(function GroupCircle({ data }: NodeProps<GroupNodeData>) {
  const { group, radius, areaRadius, picked, open, dimmed, onOpen, onPick } = data;
  const inside = useInside(areaRadius);
  const near = useInside(radius);
  return <div className={`${styles.node} ${styles.group}`} data-picked={picked || undefined} data-open={open || undefined} data-dimmed={dimmed || undefined} style={{ width: radius * 2, height: radius * 2 }}>
    <Handle type="target" position={Position.Top} className={styles.handle} isConnectable={false} />
    <Handle type="source" position={Position.Bottom} className={styles.handle} isConnectable={false} />
    {inside && <>
      <button type="button" className={styles.circle} onClick={() => onOpen(group.id)} title={group.description || group.name} aria-label={`${group.name}: ${plural(group.topics, 'topic')}, ${plural(group.sessions, 'session')}`}>
        <strong style={{ fontSize: radius / 5 }}>{group.name}</strong>
        {near && group.topTopics.length > 0
          ? <span className={styles.inner} style={{ fontSize: radius / 11 }}>{group.topTopics.map((topic) => <span key={topic}>{topic}</span>)}</span>
          : <span className={styles.counts} style={{ fontSize: radius / 7 }}>{plural(group.topics, 'topic')}<br />{plural(group.sessions, 'session')}</span>}
      </button>
      <Pick radius={radius} state={picked ? 'all' : 'none'} label={`Select ${group.name}`} onPick={() => onPick(group.id)} />
    </>}
  </div>;
});

interface LineData { x1: number; y1: number; x2: number; y2: number; how?: string; lit: boolean; dimmed: boolean; within?: number }

/** Centre to centre, behind the circles it joins; one between subgroups (`within` their area's radius) comes and goes with them. */
function LineEdge({ id, data }: EdgeProps<LineData>) {
  const inside = useInside(data?.within ?? Infinity);
  if (!data || !inside) return null;
  return <g className={styles.edge} data-lit={data.lit || undefined} data-dimmed={data.dimmed || undefined} data-weak={!data.how || undefined} data-within={data.within !== undefined || undefined}>
    <path id={id} d={`M ${data.x1} ${data.y1} L ${data.x2} ${data.y2}`} />
    {data.how && <title>{data.how}</title>}
  </g>;
}

// Not `group`: React Flow has styles of its own for a node of that type.
const NODE_TYPES = { area: AreaCircle, subgroup: GroupCircle };
const EDGE_TYPES = { line: LineEdge };

export interface ResearchMapProps {
  onOpenSession: (sessionId: string) => void;
  /** The phone's screen: its own title bar is drawn around this. */
  variant?: 'page' | 'screen';
}

export default function ResearchMap({ onOpenSession, variant = 'page' }: ResearchMapProps) {
  const [view, setView] = useState<ResearchMapView>();
  const [detail, setDetail] = useState<AreaDetail>();
  const [openId, setOpenId] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const flow = useRef<ReactFlowInstance | null>(null);
  const asked = useRef(false);
  const openRef = useRef<string | null>(null);
  openRef.current = openId;
  const closeRef = useRef(() => {});
  const canvas = useRef<HTMLDivElement | null>(null);
  const splitsAsked = useRef(new Set<string>());
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [starred, setStarred] = useState<string | null>(null);
  const [connectionId, setConnectionId] = useState(() => localStorage.getItem(CONNECTION_KEY) ?? '');

  const load = useCallback(async () => {
    try {
      let next = await researchMap.view();
      // Drawn for the first time: nobody has to know there is a button for it.
      if (next.source === 'projects' && !next.grouping && !next.error && next.knowledge.available && next.areas.length > 0 && !asked.current) {
        asked.current = true;
        next = await researchMap.regroup();
      }
      setView(next);
      setLoadError('');
    } catch (err) { setLoadError(errorText(err)); }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const next = await researchMap.area(id);
      if (openRef.current === id) setDetail(next);
      return next;
    } catch (err) {
      if (openRef.current !== id) return undefined;
      if (err instanceof ApiError && err.status === 404) {
        closeRef.current();
        setError('The areas were drawn afresh, and the one you had open is no longer among them.');
      } else setError(errorText(err));
      return undefined;
    }
  }, []);

  const working = view?.grouping === true || detail?.writingNote === true || view?.areas.some((area) => area.splitting) === true;
  useEffect(() => {
    if (!view) void load();
    const timer = setInterval(() => {
      if (document.hidden) return;
      void load();
      if (openRef.current) void loadDetail(openRef.current);
    }, working ? POLL_BUSY_MS : POLL_IDLE_MS);
    return () => clearInterval(timer);
    // `view` only decides the first load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, loadDetail, working]);

  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await run(); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };

  const writeNote = useCallback(async (id: string) => {
    try {
      const next = await researchMap.writeNote(id);
      if (openRef.current === id) setDetail(next);
    } catch (err) { setError(errorText(err)); }
  }, []);

  const grouped = view?.source === 'model';
  const areas = useMemo(() => view?.areas ?? [], [view]);
  const areaOf = useCallback((id: string) => areas.find((area) => area.id === id || area.subgroups?.some((group) => group.id === id)), [areas]);

  const split = useCallback(async (id: string) => {
    splitsAsked.current.add(id);
    try { setView(await researchMap.split(id)); }
    catch (err) { setError(errorText(err)); }
  }, []);
  /** Its first time only: one that failed waits for the user. */
  const splitOnce = useCallback((area: AreaNodeView | undefined) => {
    if (area?.canSplit && !area.subgroups?.length && !area.splitting && !area.splitError && !splitsAsked.current.has(area.id)) void split(area.id);
  }, [split]);

  // Positions follow what is drawn, not each poll's fresh objects.
  const shape = JSON.stringify([areas.map((area) => [area.id, area.score, area.subgroups?.map((group) => [group.id, group.score]), area.subgroupEdges]), view?.edges.map((edge) => [edge.from, edge.to, !!edge.how, edge.overlap])]);
  const layout = useMemo(() => {
    const largest = Math.max(0, ...areas.map((area) => area.score));
    const radii = new Map(areas.map((area) => [area.id, radiusOf(area.score, largest)]));
    const links = (edges: ResearchMapView['edges']) => edges.map((edge) => ({ from: edge.from, to: edge.to, strength: edge.how ? 1 : 0.3 + edge.overlap * 0.3 }));
    const points = layoutAreas(areas.map((area) => ({ id: area.id, radius: radii.get(area.id)! })), links(view?.edges ?? []));
    for (const area of areas) {
      const centre = points.get(area.id)!;
      for (const [id, spot] of packInside(area.subgroups ?? [], links(area.subgroupEdges ?? []), radii.get(area.id)!)) {
        points.set(id, { x: centre.x + spot.x, y: centre.y + spot.y });
        radii.set(id, spot.radius);
      }
    }
    return { radii, points };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);

  const open = useCallback((id: string) => {
    const area = areaOf(id);
    setOpenId(id);
    openRef.current = id;
    setDetail(undefined);
    setError('');
    // A subgroup clicked on the map is in sight already: leave the view as the user set it.
    const inSight = area && id !== area.id && (flow.current?.getZoom() ?? 0) * layout.radii.get(area.id)! >= INSIDE_PX;
    if (area && !inSight) void flow.current?.fitView({ nodes: [{ id: area.id }], maxZoom: 8, padding: 0.12, duration: 500 });
    splitOnce(area);
    void loadDetail(id).then((next) => {
      // A project standing in for an area is about to be replaced: no note for it unasked.
      if (next && !next.noteText && !next.writingNote && !next.noteError && grouped) void writeNote(id);
    });
  }, [areaOf, layout, loadDetail, splitOnce, writeNote, grouped]);

  // On the phone, back leaves the open subgroup for its area, then the area, before it leaves the map.
  const leaving = useRef(false);
  const close = useBackClose(variant === 'screen' && openId !== null, () => {
    const parent = openId === null ? undefined : areaOf(openId);
    const stepOut = !leaving.current && parent !== undefined && parent.id !== openId;
    leaving.current = false;
    if (stepOut) { open(parent.id); return true; }
    setOpenId(null);
    setDetail(undefined);
    void flow.current?.fitView({ padding: 0.08, duration: 500 });
    return false;
  });
  const closeAll = () => { leaving.current = true; close(); };
  closeRef.current = closeAll;

  /** Zooming in on an area is asking what is in it. */
  const onMoveEnd = (_event: unknown, { x, y, zoom }: Viewport) => {
    const box = canvas.current;
    if (!box) return;
    const middle = { x: (box.clientWidth / 2 - x) / zoom, y: (box.clientHeight / 2 - y) / zoom };
    splitOnce(areas.find((area) => {
      const radius = layout.radii.get(area.id)!; const point = layout.points.get(area.id)!;
      return radius * zoom >= INSIDE_PX && Math.hypot(point.x - middle.x, point.y - middle.y) < radius;
    }));
  };

  const pick = useCallback((id: string) => setPicked((current) => togglePick(current, id, areas)), [areas]);
  const names = new Map(areas.flatMap((area) => [[area.id, area.name] as const, ...(area.subgroups ?? []).map((group) => [group.id, `${area.name} › ${group.name}`] as const)]));
  const chosen = picked.filter((id) => names.has(id));
  const ids = areas.map((area) => area.id).join('\n');
  useEffect(() => { requestAnimationFrame(() => flow.current?.fitView({ padding: 0.08 })); }, [ids]);

  const choosing = chosen.length > 0;
  useEffect(() => {
    if (!choosing) return;
    let alive = true;
    Promise.all([getConnections(), getDefaultConnectionId().catch(() => null)]).then(([all, star]) => {
      if (!alive) return;
      setConnections(all.filter((connection) => isLLMProvider(connection.provider) && isConnectionActive(connection)));
      setStarred(star);
    }).catch((err: unknown) => { if (alive) setError(errorText(err)); });
    return () => { alive = false; };
  }, [choosing]);
  const usable = connections.some((connection) => connection.id === connectionId) ? connectionId : '';
  const chooseConnection = (id: string) => { setConnectionId(id); localStorage.setItem(CONNECTION_KEY, id); };

  const openArea = openId === null ? undefined : areaOf(openId);
  const near = useMemo(() => new Set((view?.edges ?? []).flatMap((edge) => (edge.from === openArea?.id ? [edge.to] : edge.to === openArea?.id ? [edge.from] : []))), [view, openArea?.id]);
  const nodes = useMemo((): Node<AreaNodeData | GroupNodeData>[] => areas.flatMap((area) => {
    const place = (id: string) => {
      const radius = layout.radii.get(id)!; const point = layout.points.get(id)!;
      return { id, position: { x: point.x - radius, y: point.y - radius }, draggable: false, selectable: false, focusable: false };
    };
    const areaRadius = layout.radii.get(area.id)!;
    const shared = { open: area.id === openId, dimmed: openArea !== undefined && area.id !== openArea.id && !near.has(area.id), onOpen: open, onPick: pick };
    return [
      { ...place(area.id), type: 'area', data: { ...shared, area, radius: areaRadius, state: areaPick(picked, area) } },
      // Above their area, with the lines between them in the middle.
      ...(area.subgroups ?? []).map((group) => ({ ...place(group.id), type: 'subgroup', zIndex: 2,
        data: { ...shared, group, areaRadius, radius: layout.radii.get(group.id)!, open: group.id === openId, picked: groupPicked(picked, area, group.id) } })),
    ];
  }), [areas, layout, picked, openId, openArea, near, open, pick]);
  const edges = useMemo((): Edge<LineData>[] => {
    const line = (edge: ResearchMapView['edges'][number], on: string | undefined, within?: number): Edge<LineData>[] => {
      const from = layout.points.get(edge.from); const to = layout.points.get(edge.to);
      if (!from || !to) return [];
      const lit = edge.from === on || edge.to === on;
      return [{ id: `${edge.from}--${edge.to}`, source: edge.from, target: edge.to, type: 'line', focusable: false, ...(within === undefined ? {} : { zIndex: 1 }),
        data: { x1: from.x, y1: from.y, x2: to.x, y2: to.y, how: edge.how, lit, dimmed: within === undefined && on !== undefined && !lit, within } }];
    };
    return [...(view?.edges ?? []).flatMap((edge) => line(edge, openArea?.id)),
      ...areas.flatMap((area) => (area.subgroupEdges ?? []).flatMap((edge) => line(edge, openId ?? undefined, layout.radii.get(area.id))))];
  }, [view, areas, layout, openId, openArea?.id]);

  const startChat = () => act(async () => { onOpenSession(await researchMap.chat(chosen, usable || undefined)); });
  const regroup = () => act(async () => { splitsAsked.current.clear(); setView(await researchMap.regroup()); });
  const row = openArea && (openArea.id === openId ? openArea : openArea.subgroups?.find((group) => group.id === openId));
  const inArea = openArea && openArea.id !== openId ? openArea : undefined;
  const starredName = connections.find((connection) => connection.id === starred)?.name;

  return <div className={styles.page} data-variant={variant}>
    <header className={styles.header}>
      <div>
        {variant === 'page' && <h1>Research map</h1>}
        <p>{!view ? 'Loading…' : view.grouping ? 'The model is grouping your topics and sessions into areas. This can take a few minutes.'
          : view.source === 'model' ? `${plural(areas.length, 'area')}, grouped by ${view.connection ?? 'a model'} on ${day(view.generatedAt ?? '')}`
            : `${plural(areas.length, 'project')}, not grouped into areas yet`}
          {view && !view.grouping && (view.unplaced.topics > 0 || view.unplaced.sessions > 0) && <> · {plural(view.unplaced.topics, 'topic')} and {plural(view.unplaced.sessions, 'session')} in none</>}</p>
      </div>
      <button type="button" className={styles.button} disabled={busy || !view || view.grouping} onClick={() => void regroup()}
        title="Have the default model draw the areas afresh from what is on file now">{view?.grouping ? 'Grouping…' : grouped ? 'Regroup' : 'Group into areas'}</button>
    </header>
    {view && !view.knowledge.available && <p role="alert" className={styles.error}>The knowledge base cannot be read, so only sessions count: {view.knowledge.error}</p>}
    {view?.error && <p role="alert" className={styles.error}>Grouping failed: {view.error}</p>}
    {(error || loadError) && <p role="alert" className={styles.error}>{error || loadError}</p>}

    <div className={styles.body}>
      <div ref={canvas} className={styles.canvas} data-testid="research-canvas">
        {view && areas.length === 0 && <p className={styles.empty}>Nothing on file yet. Areas appear once there are sessions and knowledge-base entries.</p>}
        {areas.length > 0 && <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} onInit={(instance) => { flow.current = instance; }} onMoveEnd={onMoveEnd}
          fitView fitViewOptions={{ padding: 0.08 }} minZoom={0.15} maxZoom={16} nodesConnectable={false} elementsSelectable={false} proOptions={{ hideAttribution: true }}>
          <Background color="var(--border-color)" gap={28} />
          <Controls showInteractive={false} />
        </ReactFlow>}
      </div>

      <aside className={styles.side} aria-label={row ? row.name : 'Areas'}>
        {!row && <ol className={styles.list}>
          {areas.map((area) => <li key={area.id} data-picked={areaPick(picked, area) !== 'none' || undefined}>
            <TriBox state={areaPick(picked, area)} onChange={() => pick(area.id)} label={`Select ${area.name} in the list`} />
            <button type="button" onClick={() => open(area.id)}>
              <strong>{area.name}</strong>
              <span>{plural(area.sessions, 'session')} · {plural(area.topics, 'topic')} · {plural(area.entries, 'entry', 'entries')}{area.subgroups?.length ? ` · ${plural(area.subgroups.length, 'subgroup')}` : ''}</span>
              {area.description && <span>{area.description}</span>}
            </button>
          </li>)}
        </ol>}

        {row && <article className={styles.detail}>
          <div className={styles.detailHead}>
            <span>
              <button type="button" className={styles.button} onClick={closeAll}>All areas</button>
              {inArea && <button type="button" className={styles.button} onClick={() => open(inArea.id)}>‹ {inArea.name}</button>}
            </span>
            <label><TriBox state={inArea ? (groupPicked(picked, inArea, row.id) ? 'all' : 'none') : areaPick(picked, row)} onChange={() => pick(row.id)} label={`Select ${row.name} here`} />Selected</label>
          </div>
          <h2>{row.name}</h2>
          <p className={styles.muted}>{plural(row.sessions, 'session')} · {plural(row.topics, 'topic')} · {plural(row.entries, 'entry', 'entries')}{row.updatedAt && ` · last touched ${day(row.updatedAt)}`}</p>
          {row.description && <p>{row.description}</p>}
          {openArea && !inArea && (openArea.subgroups?.length || openArea.canSplit) ? <section aria-label="Subgroups">
            <h3>Subgroups</h3>
            <ul className={styles.groups}>{openArea.subgroups?.map((group) => <li key={group.id}>
              <TriBox state={groupPicked(picked, openArea, group.id) ? 'all' : 'none'} onChange={() => pick(group.id)} label={`Select ${group.name} in the list`} />
              <span><button type="button" className={styles.link} onClick={() => open(group.id)}>{group.name}</button> <span className={styles.muted}>{plural(group.topics, 'topic')}, {plural(group.sessions, 'session')}</span></span>
            </li>)}</ul>
            {openArea.splitError && <p role="alert" className={styles.error}>The subgroups could not be found: {openArea.splitError}</p>}
            <p className={styles.muted}>{openArea.splitting ? 'The model is finding this area’s subgroups. This can take a minute or two.' : <>
              {!!openArea.subgroups?.length && openArea.loose && openArea.loose.topics + openArea.loose.sessions > 0 && `${plural(openArea.loose.topics, 'topic')} and ${plural(openArea.loose.sessions, 'session')} in none of them. `}
              <button type="button" className={styles.link} onClick={() => void split(openArea.id)}>{openArea.subgroups?.length ? 'Divide it again' : 'Find subgroups'}</button>
            </>}</p>
          </section> : null}
          {!detail && <p className={styles.muted}>Loading…</p>}
          {detail && <>
            <section aria-label="Note" className={styles.note}>
              {detail.noteText && <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN}>{detail.noteText}</ReactMarkdown>}
              {detail.noteError && <p role="alert" className={styles.error}>The note could not be written: {detail.noteError}</p>}
              <p className={styles.muted}>
                {detail.writingNote ? 'The model is writing the note…'
                  : detail.note ? <>Written by {detail.noteConnection} on {day(detail.note.at)}{detail.note.behind && '; there is newer work since'}. </> : 'No note yet. '}
                {!detail.writingNote && <button type="button" className={styles.link} onClick={() => void writeNote(detail.id)}>{detail.note ? 'Write it again' : 'Write a note'}</button>}
              </p>
            </section>
            {detail.related.length > 0 && <section><h3>{inArea ? 'Related subgroups' : 'Related areas'}</h3><ul className={styles.related}>
              {detail.related.map((link) => <li key={link.id}><button type="button" className={styles.link} onClick={() => open(link.id)}>{link.name}</button> <span className={styles.muted}>{link.how ?? 'shares projects with it'}</span></li>)}
            </ul></section>}
            {detail.sessionList.length > 0 && <section><h3>Sessions</h3><ul className={styles.sessions}>
              {detail.sessionList.map((session) => <li key={session.id}><button type="button" className={styles.link} onClick={() => onOpenSession(session.id)}>{session.title}</button> <span className={styles.muted}>{session.projectName}, {day(session.updatedAt)}</span></li>)}
              {detail.sessions > detail.sessionList.length && <li className={styles.muted}>and {detail.sessions - detail.sessionList.length} older</li>}
            </ul></section>}
            {detail.topicList.length > 0 && <section><h3>Topics</h3><div className={styles.topics}>
              {detail.topicList.map((topic) => <span key={topic.name}>{topic.name} <small>{topic.entries}</small></span>)}
            </div></section>}
            {detail.directories.length > 0 && <section><h3>Folders</h3><ul className={styles.folders}>{detail.directories.map((dir) => <li key={dir}><code>{dir}</code></li>)}</ul></section>}
          </>}
        </article>}
      </aside>
    </div>

    {chosen.length > 0 && <div className={styles.bar} role="region" aria-label="Selection">
      <span className={styles.chosen}>{chosen.map((id) => <button key={id} type="button" onClick={() => pick(id)} title="Remove from the selection">{names.get(id)} ×</button>)}</span>
      <span className={styles.start}>
        <button type="button" className={styles.link} onClick={() => setPicked([])}>Clear</button>
        <label>Connection
          <select value={usable} disabled={busy} onChange={(event) => chooseConnection(event.target.value)}>
            <option value="">{starredName ? `Default · ${starredName}` : 'Default'}</option>
            {connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name || connection.id}{connection.model ? ` · ${connection.model}` : ''}</option>)}
          </select>
        </label>
        <button type="button" className={styles.primary} disabled={busy} onClick={() => void startChat()}>{busy ? 'Opening…' : 'Open chat about selection'}</button>
      </span>
    </div>}
  </div>;
}
