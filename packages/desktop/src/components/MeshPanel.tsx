import type {
  MeshAnswer, MeshExecutionMode, MeshHardware, MeshJob, MeshJobView, MeshKnowledgeCatalog, MeshKnowledgeImport, MeshNode, MeshPeer, MeshSettingsPatch, MeshStatus,
  ProjectWithTasks,
} from '@syndatis-agent/api-client';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { listProjects, mesh } from '../lib/api';
import { errorText } from '../lib/error-text';

import panel from './DiskSpacePanel.module.css';
import styles from './MeshPanel.module.css';
import PanelFrame, { type PanelVariant } from './PanelFrame';

const POLL_MS = 4_000;
const FINAL = new Set<MeshJob['status']>(['done', 'failed', 'cancelled', 'denied', 'interrupted']);
const MODES: Array<{ mode: MeshExecutionMode; label: string }> = [
  { mode: 'off', label: 'Refuse' },
  { mode: 'ask', label: 'Ask me about each' },
  { mode: 'allow', label: 'Run without asking' },
];
const PEER_STATES: Record<MeshPeer['state'], { label: string; tone?: string }> = {
  connecting: { label: 'connecting…', tone: 'busy' },
  connected: { label: 'connected', tone: 'good' },
  waiting: { label: 'not connected, retrying', tone: 'bad' },
  refused: { label: 'refused', tone: 'bad' },
  off: { label: 'off' },
};
const jobTone = (status: MeshJob['status']) => (status === 'done' ? 'good' : status === 'running' ? 'busy' : status === 'failed' || status === 'denied' ? 'bad' : undefined);

const gib = (bytes: number) => {
  const value = bytes / 2 ** 30;
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} GiB`;
};
const percent = (share: number) => `${Math.round(share * 100)}%`;

/** Runs one action at a time, holding what went wrong until the next. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
}

const ErrorLine: React.FC<{ text?: string }> = ({ text }) => (text ? <p className={panel.error} role="alert">{text}</p> : null);

/** Other Syndatis Agent instances connected to this one, and what each side may use of the other. */
export default function MeshPanel({ onClose, variant }: { onClose: () => void; variant?: PanelVariant }) {
  const [status, setStatus] = useState<MeshStatus>();
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [loadError, setLoadError] = useState('');
  const { busy, error, run } = useAction();
  /** Counts what the user changed, so a reading asked for before a change does not undo it on screen. */
  const change = useRef(0);

  const load = useCallback(async () => {
    const asked = change.current;
    try {
      const next = await mesh.status();
      if (asked === change.current) setStatus(next);
      setLoadError('');
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);
  useEffect(() => {
    void load();
    listProjects().then(setProjects).catch(() => {});
    const timer = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const act = (work: () => Promise<unknown>) => run(async () => {
    change.current += 1;
    try {
      await work();
    } finally {
      change.current += 1;
      await load();
    }
  });
  const save = (patch: MeshSettingsPatch) => act(() => mesh.saveSettings(patch));

  const connectedIds = new Set(status?.nodes.map((node) => node.id));
  const blocked = Object.entries(status?.nodeSettings ?? {}).filter(([id, node]) => node.blocked && !connectedIds.has(id));

  return <PanelFrame title="Mesh" variant={variant} busy={busy} onClose={onClose} className={styles.panel}>
    <p className={panel.hint}>
      Connect other Syndatis Agent instances to ask their knowledge bases, see their hardware and run commands on them. A connection works
      both ways and is encrypted. Connecting to one instance connects you to every instance it is connected to.
    </p>
    <ErrorLine text={error || loadError} />
    {!status ? !loadError && <p className={panel.hint}>Loading…</p> : <>
      <div className={styles.row}>
        <label className={styles.check}>
          <input type="checkbox" checked={status.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked })} /> Mesh on
        </label>
        <OwnName status={status} busy={busy} onSave={(name) => void save({ name })} />
      </div>
      {status.inactive && <p className={panel.hint} role="status">{status.inactive}</p>}

      <section aria-label="Connections">
        <h3>Connections</h3>
        {status.peers.map((peer) => <PeerRow key={peer.id} peer={peer} busy={busy} act={act} />)}
        {status.inbound.map((link) => <div key={link.id} className={styles.row}>
          <span className={styles.grow}><span className={styles.name}>{link.name}</span> <span className={styles.muted}>connected to this instance</span></span>
          <span className={styles.state} data-tone="good">connected</span>
        </div>)}
        <AddPeer busy={busy} act={act} />
      </section>

      <section aria-label="Instances">
        <h3>Instances ({status.nodes.length})</h3>
        {status.nodes.length === 0 && <p className={panel.hint}>None is connected.</p>}
        {status.nodes.map((node) => <NodeCard key={node.id} node={node} status={status} projects={projects} busy={busy} act={act} />)}
        {blocked.map(([id, node]) => <div key={id} className={styles.row}>
          <span className={styles.grow}>{node.name ?? id} <span className={styles.muted}>blocked</span></span>
          <button type="button" className={styles.button} disabled={busy} onClick={() => void act(() => mesh.updateNode(id, { blocked: false }))}>Unblock</button>
        </div>)}
      </section>

      <Sharing status={status} projects={projects} busy={busy} save={save} />

      <section aria-label="Commands run here">
        <h3>Commands others ran here</h3>
        {status.jobs.length === 0 && <p className={panel.hint}>None yet.</p>}
        {status.jobs.map((job) => <LocalJob key={job.id} job={job} onChanged={load} />)}
      </section>
    </>}
  </PanelFrame>;
}

type Act = (work: () => Promise<unknown>) => Promise<boolean>;

const OwnName: React.FC<{ status: MeshStatus; busy: boolean; onSave: (name: string) => void }> = ({ status, busy, onSave }) => {
  const [name, setName] = useState(status.self.customName);
  return <>
    <label className={styles.check}>
      Name others see
      <input value={name} maxLength={60} placeholder={status.self.defaultName} onChange={(e) => setName(e.target.value)} />
    </label>
    {name.trim() !== status.self.customName && <button type="button" className={styles.button} disabled={busy} onClick={() => onSave(name.trim())}>Save name</button>}
  </>;
};

const PeerRow: React.FC<{ peer: MeshPeer; busy: boolean; act: Act }> = ({ peer, busy, act }) => {
  const [key, setKey] = useState<string>();
  const state = PEER_STATES[peer.state];
  const remove = () => {
    if (window.confirm(`Remove the connection to ${peer.nodeName ?? peer.url}? Its API key is forgotten here.`)) void act(() => mesh.removePeer(peer.id));
  };
  return <div className={styles.card}>
    <div className={styles.row}>
      <span className={styles.grow}>{peer.nodeName && <span className={styles.name}>{peer.nodeName} </span>}<span className={styles.muted}>{peer.url}</span></span>
      <span className={styles.state} data-tone={state.tone}>{state.label}</span>
      {(peer.state === 'waiting' || peer.state === 'refused')
        && <button type="button" className={styles.button} disabled={busy} onClick={() => void act(() => mesh.reconnectPeer(peer.id))}>Try now</button>}
      {peer.state === 'refused' && key === undefined && <button type="button" className={styles.button} disabled={busy} onClick={() => setKey('')}>Change key</button>}
      <button type="button" className={styles.button} disabled={busy} onClick={() => void act(() => mesh.updatePeer(peer.id, { enabled: !peer.enabled }))}>
        {peer.enabled ? 'Disconnect' : 'Connect'}
      </button>
      <button type="button" className={styles.button} disabled={busy} onClick={remove}>Remove</button>
    </div>
    {peer.error && <span className={panel.errorText}>{peer.error}</span>}
    {key !== undefined && <form className={styles.row} onSubmit={(e) => {
      e.preventDefault();
      void act(() => mesh.updatePeer(peer.id, { apiKey: key })).then((ok) => { if (ok) setKey(undefined); });
    }}>
      <input type="password" autoComplete="off" aria-label="New API key" value={key} onChange={(e) => setKey(e.target.value)} />
      <button type="submit" className={styles.button} disabled={busy || !key.trim()}>Save key</button>
    </form>}
  </div>;
};

const AddPeer: React.FC<{ busy: boolean; act: Act }> = ({ busy, act }) => {
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  return <form className={styles.form} onSubmit={(e) => {
    e.preventDefault();
    void act(() => mesh.addPeer({ url, apiKey })).then((ok) => { if (ok) { setUrl(''); setApiKey(''); } });
  }}>
    <label>Address of the other instance
      <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://workstation:4040" autoCapitalize="off" spellCheck={false} />
    </label>
    <label>API key it issued
      <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
    </label>
    <button type="submit" className={`${styles.button} ${styles.primary}`} disabled={busy || !url.trim() || !apiKey.trim()}>{busy ? 'Working…' : 'Connect'}</button>
  </form>;
};

const HardwareView: React.FC<{ hardware: MeshHardware }> = ({ hardware: h }) => {
  const queues = [...new Set([...Object.keys(h.usage['7d'].queues), ...Object.keys(h.queues)])].sort();
  const parts = [
    ...h.cpus.map((cpu) => `${cpu.model}, ${cpu.threads} threads`),
    ...h.gpus.map((gpu) => [gpu.name, gpu.vramBytes ? `${gib(gpu.vramBytes)} VRAM` : '', gpu.sharedBytes ? `up to ${gib(gpu.sharedBytes)} shared` : ''].filter(Boolean).join(', ')),
    ...h.npus,
    `Memory: ${gib(h.memory.availableBytes)} free of ${gib(h.memory.totalBytes)}`,
    `Disk: ${h.disks.map((disk) => `${gib(disk.freeBytes)} free of ${gib(disk.totalBytes)}`).join('; ') || 'not known'}`,
  ];
  return <>
    <div className={styles.muted}>{parts.map((part, i) => <div key={i}>{part}</div>)}</div>
    <table className={styles.usage}>
      <thead><tr><th scope="col">Average use</th><th scope="col">6 h</th><th scope="col">24 h</th><th scope="col">week</th><th scope="col">now</th></tr></thead>
      <tbody>
        <tr><th scope="row">CPU</th>{(['6h', '24h', '7d'] as const).map((w) => <td key={w}>{h.usage[w].hoursMeasured ? percent(h.usage[w].cpu) : '–'}</td>)}<td /></tr>
        {queues.map((queue) => {
          const now = h.queues[queue];
          return <tr key={queue}>
            <th scope="row">{queue} queue</th>
            {(['6h', '24h', '7d'] as const).map((w) => <td key={w}>{h.usage[w].hoursMeasured ? percent(h.usage[w].queues[queue] ?? 0) : '–'}</td>)}
            <td>{now?.inUse ? `${now.inUse} of ${now.capacity} in use${now.waiting ? `, ${now.waiting} waiting` : ''}` : 'free'}</td>
          </tr>;
        })}
      </tbody>
    </table>
    <span className={styles.muted} title={`Measured ${new Date(h.measuredAt).toLocaleString()}`}>
      Measured over {Math.round(h.usage['7d'].hoursMeasured * 10) / 10} h of the past week
    </span>
  </>;
};

const NodeCard: React.FC<{ node: MeshNode; status: MeshStatus; projects: ProjectWithTasks[]; busy: boolean; act: Act }> = ({ node, status, projects, busy, act }) => {
  const [open, setOpen] = useState<'knowledge' | 'run'>();
  const settings = status.nodeSettings[node.id];
  const toggle = (what: 'knowledge' | 'run') => setOpen((current) => (current === what ? undefined : what));
  const block = () => {
    if (window.confirm(`Block ${node.name}? It is disconnected, its commands here stop, and its requests are refused until you unblock it.`)) void act(() => mesh.updateNode(node.id, { blocked: true }));
  };
  return <article className={styles.card} aria-label={node.name}>
    <div className={styles.row}>
      <span className={styles.grow}>
        <span className={styles.name}>{node.name}</span>{' '}
        <span className={styles.muted} title={`Id ${node.id}`}>{node.hops === 1 ? 'connected directly' : `through ${node.via}, ${node.hops} hops`} · {node.version}</span>
      </span>
      <button type="button" className={styles.button} aria-expanded={open === 'knowledge'} disabled={!node.offers.knowledge} title={node.offers.knowledge ? undefined : 'It does not share its knowledge'} onClick={() => toggle('knowledge')}>Knowledge</button>
      <button type="button" className={styles.button} aria-expanded={open === 'run'} disabled={node.offers.execution === 'off'} title={node.offers.execution === 'off' ? 'It does not run commands for others' : undefined} onClick={() => toggle('run')}>Run a command</button>
    </div>
    {node.hardware ? <HardwareView hardware={node.hardware} /> : <span className={styles.muted}>It does not share its hardware.</span>}
    <div className={styles.row}>
      <label className={styles.check}>
        Its commands here
        <select value={settings?.execution ?? ''} disabled={busy} onChange={(e) => {
          const execution = (e.target.value || null) as MeshExecutionMode | null;
          void act(() => mesh.updateNode(node.id, { execution }));
        }}>
          <option value="">As set below</option>
          {MODES.map(({ mode, label }) => <option key={mode} value={mode}>{label}</option>)}
        </select>
      </label>
      {settings?.blocked
        ? <button type="button" className={styles.button} disabled={busy} onClick={() => void act(() => mesh.updateNode(node.id, { blocked: false }))}>Unblock</button>
        : <button type="button" className={styles.button} disabled={busy} onClick={block}>Block</button>}
    </div>
    {open === 'knowledge' && <Knowledge node={node} projects={projects} />}
    {open === 'run' && <RunCommand node={node} />}
  </article>;
};

const Knowledge: React.FC<{ node: MeshNode; projects: ProjectWithTasks[] }> = ({ node, projects }) => {
  const [catalog, setCatalog] = useState<MeshKnowledgeCatalog>();
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<MeshAnswer>();
  const [target, setTarget] = useState('');
  const [filed, setFiled] = useState<MeshKnowledgeImport>();
  const { busy, error, run } = useAction();
  useEffect(() => { void run(async () => setCatalog(await mesh.catalog(node.id))); }, [node.id, run]);

  const ask = () => run(async () => {
    setFiled(undefined);
    const [first] = await mesh.query({ question, instance: node.id });
    if (first?.error) throw new Error(first.error);
    setAnswer(first);
  });
  const copy = (selector: Parameters<typeof mesh.fetch>[1]) => run(async () => setFiled(await mesh.fetch(node.id, selector, target || undefined)));

  return <div className={styles.stack}>
    <ErrorLine text={error} />
    {busy && <span className={styles.muted} role="status">Asking {node.name}… The first answer can take half a minute while its knowledge base loads.</span>}
    <form className={styles.row} onSubmit={(e) => { e.preventDefault(); void ask(); }}>
      <input className={styles.grow} aria-label={`Question for ${node.name}`} placeholder="Ask its knowledge base a question" value={question} onChange={(e) => setQuestion(e.target.value)} />
      <button type="submit" className={styles.button} disabled={busy || !question.trim()}>Ask</button>
    </form>
    {answer && (answer.articles.length === 0 ? <span className={styles.muted}>It has nothing on that.</span> : answer.articles.map((article) => <div key={article.id}>
      <strong>{article.title}</strong> <span className={styles.muted}>{article.type}/{article.topic}, {article.confidence}</span>
      <div>{article.content}</div>
    </div>))}
    {answer && answer.articles.length > 0 && <div className={styles.row}>
      <button type="button" className={styles.button} disabled={busy} onClick={() => void copy({ question, limit: answer.articles.length })}>Copy these into my knowledge base</button>
    </div>}
    {catalog && <>
      <label>Copy a topic or project into
        <select value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Global knowledge</option>
          {projects.map((project) => <option key={project.id} value={project.id}>Project {project.name}</option>)}
        </select>
      </label>
      <div className={styles.topics}>
        {catalog.projects.map((project) => <button key={project.id} type="button" className={styles.button} disabled={busy} onClick={() => void copy({ project: project.id })}>Project {project.name} ({project.count})</button>)}
        {catalog.topics.map((topic) => <button key={`${topic.type}/${topic.topic}`} type="button" className={styles.button} disabled={busy} onClick={() => void copy({ topic: topic.topic })}>{topic.topic} ({topic.count})</button>)}
        {catalog.topics.length + catalog.projects.length === 0 && <span className={styles.muted}>It shares no articles yet.</span>}
      </div>
    </>}
    {filed && <div role="status">
      {filed.added.length} added, {filed.duplicates.length} already on file, {filed.refused.length} refused
      {filed.withheld > 0 && `, ${filed.withheld} withheld by ${filed.instance} (local details or a credential)`}
      {filed.omitted > 0 && `, ${filed.omitted} more than one copy takes`}.
      {filed.refused.map((entry, i) => <div key={i} className={styles.muted}>{entry.title}: {entry.reason}</div>)}
    </div>}
  </div>;
};

const RunCommand: React.FC<{ node: MeshNode }> = ({ node }) => {
  const [command, setCommand] = useState('');
  const [resources, setResources] = useState<string[]>([]);
  const [view, setView] = useState<MeshJobView>();
  const { busy, error, run } = useAction();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const start = () => run(async () => {
    let current = await mesh.startJob(node.id, { command, resources: resources.map((resource) => ({ resource })) });
    setView(current);
    while (mounted.current && !FINAL.has(current.job.status)) {
      const before = current;
      current = await mesh.job(node.id, before.job.id, { wait: 2 });
      if (mounted.current) setView(current);
    }
  });

  return <div className={styles.stack}>
    <ErrorLine text={error} />
    <label>Command, run by sh in an empty folder there
      <textarea rows={2} value={command} spellCheck={false} onChange={(e) => setCommand(e.target.value)} />
    </label>
    <div className={styles.row}>
      {node.offers.resources.length > 0 && <span>Wait for and hold:</span>}
      {node.offers.resources.map((resource) => <label key={resource} className={styles.check}>
        <input type="checkbox" checked={resources.includes(resource)} onChange={(e) => setResources((all) => (e.target.checked ? [...all, resource] : all.filter((r) => r !== resource)))} /> {resource}
      </label>)}
      <button type="button" className={`${styles.button} ${styles.primary}`} disabled={busy || !command.trim()} onClick={() => void start()}>Run</button>
      {view && !FINAL.has(view.job.status) && <button type="button" className={styles.button} onClick={() => void mesh.cancelJob(node.id, view.job.id).then(setView, () => {})}>Cancel</button>}
    </div>
    {node.offers.execution === 'ask' && <span className={styles.muted}>Its user is asked before a command runs.</span>}
    {view && <JobOutput view={view} />}
  </div>;
};

const JobState: React.FC<{ job: MeshJob }> = ({ job }) => <span className={styles.state} data-tone={jobTone(job.status)}>
  {job.status === 'awaiting-approval' ? 'waits for approval' : job.status}{job.exitCode ? `, exit code ${job.exitCode}` : ''}
</span>;

const JobOutput: React.FC<{ view: Pick<MeshJobView, 'job' | 'output' | 'offset'> }> = ({ view }) => <div role="status">
  <JobState job={view.job} /> {view.job.note && <span className={styles.muted}>{view.job.note}</span>}
  {view.output && <pre className={styles.output}>{view.offset > 0 ? '…' : ''}{view.output}</pre>}
</div>;

const LocalJob: React.FC<{ job: MeshJob; onChanged: () => Promise<void> }> = ({ job, onChanged }) => {
  const [view, setView] = useState<Omit<MeshJobView, 'instance'>>();
  const { busy, error, run } = useAction();
  return <div className={styles.card}>
    <div className={styles.row}>
      <span className={styles.name}>{job.from.name}</span>
      <code className={styles.command} title={job.command}>{job.command}</code>
      <span className={styles.muted}>{new Date(job.createdAt).toLocaleString()}</span>
      <JobState job={job} />
      <button type="button" className={styles.button} disabled={busy} onClick={() => (view ? setView(undefined) : void run(async () => setView(await mesh.localJob(job.id))))}>{view ? 'Hide output' : 'Output'}</button>
      {!FINAL.has(job.status) && <button type="button" className={styles.button} disabled={busy} onClick={() => void run(async () => { await mesh.cancelLocalJob(job.id); await onChanged(); })}>Stop</button>}
    </div>
    {job.note && <span className={styles.muted}>{job.note}</span>}
    <ErrorLine text={error} />
    {view && <pre className={styles.output}>{view.output || 'No output.'}</pre>}
  </div>;
};

const Sharing: React.FC<{ status: MeshStatus; projects: ProjectWithTasks[]; busy: boolean; save: (patch: MeshSettingsPatch) => Promise<boolean> }> = ({ status, projects, busy, save }) => {
  const { sharing } = status;
  const [resources, setResources] = useState(sharing.resources.join(', '));
  const typed = resources.split(',').map((name) => name.trim()).filter(Boolean);
  return <fieldset className={panel.settings}>
    <legend>What the others may use here</legend>
    <label className={styles.check}>
      <input type="checkbox" checked={sharing.knowledge} disabled={busy} onChange={(e) => void save({ sharing: { knowledge: e.target.checked } })} />
      Global knowledge, with local paths, hosts and addresses taken out
    </label>
    {sharing.knowledge && projects.length > 0 && <details>
      <summary>Projects whose own knowledge is shared too ({sharing.projects.length})</summary>
      {projects.map((project) => <div key={project.id}><label className={styles.check}>
        <input type="checkbox" checked={sharing.projects.includes(project.id) && !project.restricted} disabled={busy || project.restricted}
          onChange={(e) => void save({ sharing: { projects: e.target.checked ? [...sharing.projects, project.id] : sharing.projects.filter((id) => id !== project.id) } })} />
        {project.name}{project.restricted && <span className={styles.muted}>restricted, never shared</span>}
      </label></div>)}
    </details>}
    <label className={styles.check}>
      <input type="checkbox" checked={sharing.hardware} disabled={busy} onChange={(e) => void save({ sharing: { hardware: e.target.checked } })} />
      What hardware this machine has and how busy it is
    </label>
    <div className={styles.row}>
      <label className={styles.check}>Commands from others
        <select value={sharing.execution} disabled={busy} onChange={(e) => void save({ sharing: { execution: e.target.value as MeshExecutionMode } })}>
          {MODES.map(({ mode, label }) => <option key={mode} value={mode}>{label}</option>)}
        </select>
      </label>
      {sharing.execution !== 'off' && <label className={styles.check}>Hardware queues they may use
        <input value={resources} onChange={(e) => setResources(e.target.value)} />
      </label>}
      {typed.join() !== sharing.resources.join() && <button type="button" className={styles.button} disabled={busy} onClick={() => void save({ sharing: { resources: typed } })}>Save queues</button>}
    </div>
    {sharing.execution === 'allow' && <p className={panel.hint} role="note">Every instance in the mesh, also one connected through another, can run commands as your user. Your permission rules still refuse what they deny.</p>}
  </fieldset>;
};
