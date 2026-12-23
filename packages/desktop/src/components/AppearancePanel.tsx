import type { ColorProfile, ColorProfileInput, PaletteProposals, PaletteSeeds } from '@syndatis-agent/api-client';
import { DEFAULT_PROFILE_ID, normalizeHex, profileTokens, SEED_COLORS, type SeedColor } from '@syndatis-agent/core/lib/palette';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { addColorProfile, deleteColorProfile, proposePalettes, updateAppearance, updateColorProfile } from '../lib/api';
import { acceptAppearance, activeProfile, loadAppearance, previewProfile, setDensity, useAppearance, type Density } from '../lib/appearance';
import { errorText } from '../lib/error-text';

import styles from './AppearancePanel.module.css';
import PalettePreview from './PalettePreview';

const TITLE_LIMIT = 60;
const NAME_LIMIT = 40;

const COLOR_LABELS: Record<SeedColor, string> = {
  accent: 'Accent', sidebar: 'Sidebar', background: 'Background', surface: 'Panels', text: 'Text',
  success: 'Success', warning: 'Warning', error: 'Error', info: 'Info',
};

/** What is being tried: a profile on file, or colors that are not saved yet (`id` when they change a saved profile). */
type Draft =
  | { kind: 'profile'; id: string }
  | { kind: 'custom'; id?: string; from?: number; profile: ColorProfileInput };

type Proposal = PaletteProposals['proposals'][number];

/**
 * The look of this instance: its title and color profile (saved on the
 * server) and the density (kept on this device). A profile is shown on the
 * whole app as soon as it is picked; Save keeps it, Cancel or closing the
 * panel puts the active one back.
 */
const AppearancePanel: React.FC<{ onClose: () => void; variant?: 'drawer' | 'screen' }> = ({ onClose, variant = 'drawer' }) => {
  const { appearance, density, supported } = useAppearance();
  const [title, setTitle] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [editing, setEditing] = useState(false);
  const [request, setRequest] = useState('');
  const [fromCurrent, setFromCurrent] = useState(false);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [proposalNote, setProposalNote] = useState('');
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const asked = useRef<AbortController | undefined>(undefined);

  const active = activeProfile(appearance);
  const shown: ColorProfileInput & { id?: string } = draft?.kind === 'custom' ? draft.profile
    : appearance.profiles.find((profile) => profile.id === draft?.id) ?? active;
  const titleChanged = title !== undefined && title.trim() !== appearance.title;
  const changed = !!draft || titleChanged;

  useEffect(() => { void loadAppearance(); }, []);
  useEffect(() => () => {
    asked.current?.abort();
    previewProfile(null);
  }, []);

  const close = useCallback(() => {
    if (!saving) onClose();
  }, [onClose, saving]);
  useEffect(() => {
    if (variant !== 'drawer') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      close();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [close, variant]);

  const pick = (profile: ColorProfile) => {
    setEditing(false);
    setError('');
    if (profile.id === active.id) {
      setDraft(undefined);
      previewProfile(null);
    } else {
      setDraft({ kind: 'profile', id: profile.id });
      previewProfile(profile);
    }
  };

  const tryColors = (profile: ColorProfileInput, extra: { id?: string; from?: number } = {}) => {
    setDraft({ kind: 'custom', profile, ...extra });
    // Any id but the default one's: that profile stands for index.css as it is.
    previewProfile({ id: extra.id ?? 'draft', seeds: profile.seeds });
  };

  /** Edit the shown colors: a saved profile in place, anything else as a new one. */
  const startEditing = () => {
    setEditing(true);
    if (draft?.kind === 'custom') return;
    const source = shown as ColorProfile;
    tryColors(
      { name: source.builtin ? `My ${source.name}`.slice(0, NAME_LIMIT) : source.name, seeds: { ...source.seeds } },
      source.builtin ? {} : { id: source.id },
    );
  };

  const change = (changes: Partial<ColorProfileInput>) => {
    if (draft?.kind !== 'custom') return;
    tryColors({ ...draft.profile, ...changes }, { id: draft.id, from: draft.from });
  };

  const discard = () => {
    setDraft(undefined);
    setTitle(undefined);
    setEditing(false);
    setError('');
    previewProfile(null);
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      let next = appearance;
      if (draft?.kind === 'custom') {
        if (!draft.profile.name.trim()) throw new Error('Give the color profile a name.');
        next = draft.id ? await updateColorProfile(draft.id, draft.profile) : (await addColorProfile(draft.profile, true)).appearance;
      }
      const activate = draft?.kind === 'profile' ? draft.id : draft?.id;
      if (titleChanged || (activate && activate !== next.activeProfile)) {
        next = await updateAppearance({ ...(titleChanged ? { title: title.trim() } : {}), ...(activate ? { activeProfile: activate } : {}) });
      }
      acceptAppearance(next);
      discard();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (profile: ColorProfile) => {
    if (!window.confirm(`Delete the color profile “${profile.name}”?`)) return;
    setError('');
    try {
      const next = await deleteColorProfile(profile.id);
      if (draft?.id === profile.id) discard();
      acceptAppearance(next);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const ask = async () => {
    const abort = new AbortController();
    asked.current = abort;
    setAsking(true);
    setError('');
    setProposalNote('');
    try {
      const answer = await proposePalettes({ description: request.trim(), ...(fromCurrent ? { base: shown.seeds } : {}) }, abort.signal);
      if (abort.signal.aborted) return;
      setProposals(answer.proposals);
      setProposalNote(`Designed by the model on “${answer.connection.name}”.${answer.rejected ? ` ${answer.rejected} unusable palette${answer.rejected === 1 ? ' was' : 's were'} left out.` : ''}`);
    } catch (err) {
      if (!abort.signal.aborted) setError(errorText(err));
    } finally {
      if (asked.current === abort) {
        asked.current = undefined;
        setAsking(false);
      }
    }
  };

  const stopAsking = () => {
    asked.current?.abort();
    asked.current = undefined;
    setAsking(false);
  };

  const adjustments = profileTokens({ id: draft?.kind === 'custom' ? 'draft' : shown.id ?? DEFAULT_PROFILE_ID, seeds: shown.seeds }).adjustments;

  return (
    <section className={`${styles.panel} ${variant === 'drawer' ? styles.drawer : ''}`} role={variant === 'drawer' ? 'dialog' : undefined} aria-label="Appearance">
      {variant === 'drawer' && (
        <header className={styles.header}>
          <h2>Appearance</h2>
          <button type="button" className={styles.close} onClick={close} aria-label="Close" title="Close">×</button>
        </header>
      )}
      <div className={styles.body}>
        {!supported && <p className={styles.note} role="status">This server is older than these settings. Restart it on the current version to save a title or color profile.</p>}

        <div className={styles.group}>
          <label htmlFor="appearance-title">Title of this instance</label>
          <input
            id="appearance-title"
            className={styles.input}
            maxLength={TITLE_LIMIT}
            placeholder={appearance.defaultTitle}
            value={title ?? appearance.title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>

        <fieldset className={styles.group}>
          <legend>Density on this device</legend>
          <div className={styles.segmented}>
            {(['comfortable', 'compact'] as Density[]).map((value) => (
              <button key={value} type="button" aria-pressed={density === value} onClick={() => setDensity(value)}>
                {value === 'compact' ? 'Compact' : 'Comfortable'}
              </button>
            ))}
          </div>
        </fieldset>

        <div className={styles.group}>
          <h3>Color profile</h3>
          <ul className={styles.cards}>
            {appearance.profiles.map((profile) => (
              <li key={profile.id}>
                <button type="button" className={styles.card} aria-pressed={draft ? draft.id === profile.id : profile.id === active.id} onClick={() => pick(profile)} title={profile.description}>
                  <PalettePreview seeds={profile.seeds} />
                  <span className={styles.cardName}>{profile.name}</span>
                  {profile.id === active.id && <span className={styles.inUse}>in use</span>}
                </button>
                {!profile.builtin && (
                  <button type="button" className={styles.delete} onClick={() => void remove(profile)} aria-label={`Delete ${profile.name}`} title="Delete">×</button>
                )}
              </li>
            ))}
          </ul>
          {!editing && <button type="button" className="btn btn-sm" onClick={startEditing}>Pick colors by hand</button>}
        </div>

        {editing && draft?.kind === 'custom' && (
          <ColorEditor profile={draft.profile} onChange={change} />
        )}
        {adjustments.length > 0 && (
          <ul className={styles.adjustments} aria-label="Adjusted colors">
            {adjustments.map((item) => (
              <li key={item.color}>{COLOR_LABELS[item.color]} is shown as <code>{item.to}</code> instead of <code>{item.from}</code>: {item.reason}.</li>
            ))}
          </ul>
        )}

        <form className={styles.group} onSubmit={(event) => { event.preventDefault(); if (!asking && request.trim()) void ask(); }}>
          <h3>Ask a model for a palette</h3>
          <textarea
            className={styles.input}
            rows={2}
            maxLength={1000}
            aria-label="Describe the palette"
            placeholder="For example: a calm dark theme in forest greens for late evenings"
            value={request}
            onChange={(event) => setRequest(event.target.value)}
          />
          <label className={styles.check}>
            <input type="checkbox" checked={fromCurrent} onChange={(event) => setFromCurrent(event.target.checked)} />
            Start from “{shown.name}”
          </label>
          <div className={styles.row}>
            <button type="submit" className="btn btn-sm" disabled={asking || !request.trim()}>{asking ? 'Designing…' : proposals.length ? 'Design others' : 'Design palettes'}</button>
            {asking && <button type="button" className="btn btn-sm btn-ghost" onClick={stopAsking}>Stop</button>}
          </div>
          {proposals.length > 0 && (
            <ul className={`${styles.cards} ${styles.proposals}`} aria-label="Proposed palettes">
              {proposals.map((proposal, index) => (
                <li key={index}>
                  <button
                    type="button"
                    className={styles.card}
                    aria-pressed={draft?.kind === 'custom' && draft.from === index}
                    aria-label={`Try ${proposal.name}`}
                    onClick={() => { setEditing(false); setError(''); tryColors({ name: proposal.name, description: proposal.description, seeds: proposal.seeds }, { from: index }); }}
                  >
                    <PalettePreview seeds={proposal.seeds} />
                    <span className={styles.cardName}>{proposal.name}</span>
                    {proposal.description && <span className={styles.cardText}>{proposal.description}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {proposalNote && <p className={styles.note}>{proposalNote}</p>}
        </form>
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {changed && (
        <footer className={styles.footer}>
          <span>{draft ? `Trying “${shown.name}”` : 'Title not saved'}</span>
          <button type="button" className="btn" onClick={discard} disabled={saving}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || !supported}>{saving ? 'Saving…' : 'Save'}</button>
        </footer>
      )}
    </section>
  );
};

const ColorEditor: React.FC<{ profile: ColorProfileInput; onChange: (changes: Partial<ColorProfileInput>) => void }> = ({ profile, onChange }) => {
  const setSeeds = (changes: Partial<PaletteSeeds>) => onChange({ seeds: { ...profile.seeds, ...changes } });
  return (
    <div className={styles.group}>
      <label htmlFor="appearance-profile-name">Profile name</label>
      <input id="appearance-profile-name" className={styles.input} maxLength={NAME_LIMIT} value={profile.name} onChange={(event) => onChange({ name: event.target.value })} />
      <div className={styles.segmented} role="group" aria-label="Light or dark">
        {(['light', 'dark'] as const).map((mode) => (
          <button key={mode} type="button" aria-pressed={profile.seeds.mode === mode} onClick={() => setSeeds({ mode })}>{mode === 'light' ? 'Light' : 'Dark'}</button>
        ))}
      </div>
      <div className={styles.colors}>
        {SEED_COLORS.map((color) => (
          <ColorField key={color} label={COLOR_LABELS[color]} value={profile.seeds[color]} onChange={(value) => setSeeds({ [color]: value })} />
        ))}
      </div>
    </div>
  );
};

/** A color well with its hex value beside it; half-typed text stays in the field until it is a color. */
const ColorField: React.FC<{ label: string; value: string; onChange: (value: string) => void }> = ({ label, value, onChange }) => {
  const [text, setText] = useState<string>();
  return (
    <div className={styles.color}>
      <input type="color" aria-label={label} value={value} onChange={(event) => { setText(undefined); onChange(event.target.value); }} />
      <span>{label}</span>
      <input
        type="text"
        aria-label={`${label} hex value`}
        spellCheck={false}
        value={text ?? value}
        aria-invalid={text !== undefined && !normalizeHex(text)}
        onChange={(event) => {
          setText(event.target.value);
          const hex = normalizeHex(event.target.value);
          if (hex) onChange(hex);
        }}
        onBlur={() => setText(undefined)}
      />
    </div>
  );
};

export default AppearancePanel;
