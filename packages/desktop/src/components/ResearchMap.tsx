/**
 * The research map: the areas of what the user has been working on, as circles
 * sized by their sessions and topics and joined where they relate. Zooming in
 * shows an area's topics; opening one shows the note a model wrote about it.
 * Several can be ticked to start one chat that knows them all.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import ReactFlow, { Background, Controls, Handle, Position, useStore, type Edge, type EdgeProps, type Node, type NodeProps, type ReactFlowInstance } from 'reactflow';
import remarkGfm from 'remark-gfm';

import 'reactflow/dist/style.css';

import { ApiError, researchMap, type AreaDetail, type AreaSummary, type ResearchMapView } from '../lib/api';
import { errorText } from '../lib/error-text';
import { layoutAreas, radiusOf } from '../lib/research-layout';
import { useBackClose } from '../mobile/useBackClose';

import { MessageLink } from './Message';
import styles from './ResearchMap.module.css';

const POLL_BUSY_MS = 3_000;
const POLL_IDLE_MS = 60_000;
/** From this zoom on a circle shows its topics instead of its counts. */
const TOPICS_ZOOM = 1.7;
const MARKDOWN = { img: () => null, a: MessageLink };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');

interface AreaNodeData {
  area: AreaSummary;
  radius: number;
  picked: boolean;
  open: boolean;
  dimmed: boolean;
  onOpen: (id: string) => void;
  onPick: (id: string) => void;
}

const AreaNode = React.memo(function AreaNode({ data }: NodeProps<AreaNodeData>) {
  const { area, radius, picked, open, dimmed, onOpen, onPick } = data;
  const close = useStore((state) => state.transform[2] >= TOPICS_ZOOM);
  return <div className={styles.node} data-picked={picked || undefined} data-open={open || undefined} data-dimmed={dimmed || undefined} style={{ width: radius * 2, height: radius * 2 }}>
    <Handle type="target" position={Position.Top} className={styles.handle} isConnectable={false} />
    <Handle type="source" position={Position.Bottom} className={styles.handle} isConnectable={false} />
    <button type="button" className={styles.circle} onClick={() => onOpen(area.id)} title={area.description || area.name} aria-label={`${area.name}: ${plural(area.topics, 'topic')}, ${plural(area.sessions, 'session')}`}>
      <strong style={{ fontSize: Math.round(radius / 6.2) }}>{area.name}</strong>
      {close
        ? <span className={styles.inner}>{area.topTopics.map((topic) => <span key={topic}>{topic}</span>)}</span>
        : <span className={styles.counts}>{plural(area.topics, 'topic')}<br />{plural(area.sessions, 'session')}</span>}
    </button>
    <input type="checkbox" className={styles.pick} checked={picked} onChange={() => onPick(area.id)} aria-label={`Select ${area.name}`} />
  </div>;
});

interface LineData { x1: number; y1: number; x2: number; y2: number; how?: string; lit: boolean; dimmed: boolean }

/** Centre to centre, behind the circles. */
function LineEdge({ id, data }: EdgeProps<LineData>) {
  if (!data) return null;
  return <g className={styles.edge} data-lit={data.lit || undefined} data-dimmed={data.dimmed || undefined} data-weak={!data.how || undefined}>
    <path id={id} d={`M ${data.x1} ${data.y1} L ${data.x2} ${data.y2}`} />
    {data.how && <title>{data.how}</title>}
  </g>;
}

const NODE_TYPES = { area: AreaNode };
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

  const working = view?.grouping === true || detail?.writingNote === true;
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
  const open = useCallback((id: string) => {
    setOpenId(id);
    openRef.current = id;
    setDetail(undefined);
    setError('');
    flow.current?.fitView({ nodes: [{ id }], maxZoom: 2, padding: 0.6, duration: 500 });
    void loadDetail(id).then((next) => {
      // A project standing in for an area is about to be replaced: no note for it unasked.
      if (next && !next.noteText && !next.writingNote && !next.noteError && grouped) void writeNote(id);
    });
  }, [loadDetail, writeNote, grouped]);

  // On the phone, back leaves the open area before it leaves the map.
  const close = useBackClose(variant === 'screen' && openId !== null, () => {
    setOpenId(null);
    setDetail(undefined);
    flow.current?.fitView({ padding: 0.08, duration: 500 });
  });
  closeRef.current = close;
  const pick = useCallback((id: string) => setPicked((current) => (current.includes(id) ? current.filter((other) => other !== id) : [...current, id])), []);

  const areas = useMemo(() => view?.areas ?? [], [view]);
  const chosen = picked.filter((id) => areas.some((area) => area.id === id));
  // Positions follow what is drawn, not each poll's fresh objects.
  const shape = JSON.stringify([areas.map((area) => [area.id, area.score]), view?.edges.map((edge) => [edge.from, edge.to, !!edge.how, edge.overlap])]);
  const layout = useMemo(() => {
    const largest = Math.max(0, ...areas.map((area) => area.score));
    const radii = new Map(areas.map((area) => [area.id, radiusOf(area.score, largest)]));
    const points = layoutAreas(areas.map((area) => ({ id: area.id, radius: radii.get(area.id)! })),
      (view?.edges ?? []).map((edge) => ({ from: edge.from, to: edge.to, strength: edge.how ? 1 : 0.3 + edge.overlap * 0.3 })));
    return { radii, points };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);
  const ids = areas.map((area) => area.id).join('\n');
  useEffect(() => { requestAnimationFrame(() => flow.current?.fitView({ padding: 0.08 })); }, [ids]);

  const near = useMemo(() => new Set((view?.edges ?? []).flatMap((edge) => (edge.from === openId ? [edge.to] : edge.to === openId ? [edge.from] : []))), [view, openId]);
  const nodes = useMemo((): Node<AreaNodeData>[] => areas.map((area) => {
    const radius = layout.radii.get(area.id)!;
    const point = layout.points.get(area.id)!;
    return {
      id: area.id, type: 'area', position: { x: point.x - radius, y: point.y - radius }, draggable: false, selectable: false, focusable: false,
      data: { area, radius, picked: picked.includes(area.id), open: area.id === openId, dimmed: openId !== null && area.id !== openId && !near.has(area.id), onOpen: open, onPick: pick },
    };
  }), [areas, layout, picked, openId, near, open, pick]);
  const edges = useMemo((): Edge<LineData>[] => (view?.edges ?? []).flatMap((edge) => {
    const from = layout.points.get(edge.from); const to = layout.points.get(edge.to);
    if (!from || !to) return [];
    const lit = edge.from === openId || edge.to === openId;
    return [{ id: `${edge.from}--${edge.to}`, source: edge.from, target: edge.to, type: 'line', focusable: false,
      data: { x1: from.x, y1: from.y, x2: to.x, y2: to.y, how: edge.how, lit, dimmed: openId !== null && !lit } }];
  }), [view, layout, openId]);

  const startChat = () => act(async () => { onOpenSession(await researchMap.chat(chosen)); });
  const regroup = () => act(async () => { setView(await researchMap.regroup()); });
  const names = new Map(areas.map((area) => [area.id, area.name]));
  const row = openId ? areas.find((area) => area.id === openId) : undefined;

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
      <div className={styles.canvas} data-testid="research-canvas">
        {view && areas.length === 0 && <p className={styles.empty}>Nothing on file yet. Areas appear once there are sessions and knowledge-base entries.</p>}
        {areas.length > 0 && <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} onInit={(instance) => { flow.current = instance; }}
          fitView fitViewOptions={{ padding: 0.08 }} minZoom={0.15} maxZoom={4} nodesConnectable={false} elementsSelectable={false} proOptions={{ hideAttribution: true }}>
          <Background color="var(--border-color)" gap={28} />
          <Controls showInteractive={false} />
        </ReactFlow>}
      </div>

      <aside className={styles.side} aria-label={row ? row.name : 'Areas'}>
        {!row && <ol className={styles.list}>
          {areas.map((area) => <li key={area.id} data-picked={picked.includes(area.id) || undefined}>
            <input type="checkbox" checked={picked.includes(area.id)} onChange={() => pick(area.id)} aria-label={`Select ${area.name} in the list`} />
            <button type="button" onClick={() => open(area.id)}>
              <strong>{area.name}</strong>
              <span>{plural(area.sessions, 'session')} · {plural(area.topics, 'topic')} · {plural(area.entries, 'entry', 'entries')}</span>
              {area.description && <span>{area.description}</span>}
            </button>
          </li>)}
        </ol>}

        {row && <article className={styles.detail}>
          <div className={styles.detailHead}>
            <button type="button" className={styles.button} onClick={close}>All areas</button>
            <label><input type="checkbox" checked={picked.includes(row.id)} onChange={() => pick(row.id)} />Selected</label>
          </div>
          <h2>{row.name}</h2>
          <p className={styles.muted}>{plural(row.sessions, 'session')} · {plural(row.topics, 'topic')} · {plural(row.entries, 'entry', 'entries')}{row.updatedAt && ` · last touched ${day(row.updatedAt)}`}</p>
          {row.description && <p>{row.description}</p>}
          {!detail && <p className={styles.muted}>Loading…</p>}
          {detail && <>
            <section aria-label="Note" className={styles.note}>
              {detail.noteText && <ReactMarkdown remarkPlugins={[remarkGfm]} components={MARKDOWN}>{detail.noteText}</ReactMarkdown>}
              {detail.noteError && <p role="alert" className={styles.error}>The note could not be written: {detail.noteError}</p>}
              <p className={styles.muted}>
                {detail.writingNote ? 'The model is writing this area’s note…'
                  : detail.note ? <>Written by {detail.noteConnection} on {day(detail.note.at)}{detail.note.behind && '; there is newer work since'}. </> : 'No note yet. '}
                {!detail.writingNote && <button type="button" className={styles.link} onClick={() => void writeNote(detail.id)}>{detail.note ? 'Write it again' : 'Write a note'}</button>}
              </p>
            </section>
            {detail.related.length > 0 && <section><h3>Related areas</h3><ul className={styles.related}>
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

    {chosen.length > 0 && <div className={styles.bar} role="region" aria-label="Selected areas">
      <span className={styles.chosen}>{chosen.map((id) => <button key={id} type="button" onClick={() => pick(id)} title="Remove from the selection">{names.get(id)} ×</button>)}</span>
      <button type="button" className={styles.primary} disabled={busy} onClick={() => void startChat()}>{busy ? 'Starting…' : `Start a chat on ${plural(chosen.length, 'area')}`}</button>
    </div>}
  </div>;
}
