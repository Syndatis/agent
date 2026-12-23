import * as path from 'node:path';

import { BUILTIN_PROFILES, DEFAULT_PROFILE_ID, readSeeds, type ColorProfile } from '../lib/palette.js';

import { conflictError, invalidInput, notFoundError } from './client-error.js';
import { FileService } from './FileService.js';
import { configId } from './ids.js';
import { JsonFileStore } from './json-store.js';

/** What this instance calls itself until the user names it. */
export const DEFAULT_INSTANCE_TITLE = 'Syndatis Agent';
export const INSTANCE_TITLE_LIMIT = 60;
export const PROFILE_NAME_LIMIT = 40;
export const PROFILE_DESCRIPTION_LIMIT = 200;
const PROFILE_LIMIT = 50;

/** `~/.synagent/appearance.json`: how this instance looks and what it is called. Built-in profiles are not stored. */
interface AppearanceFile {
  title?: string;
  activeProfile: string;
  profiles: ColorProfile[];
}

export interface Appearance {
  title: string;
  defaultTitle: string;
  activeProfile: string;
  /** The built-in profiles, then the saved ones. */
  profiles: ColorProfile[];
}

let store: JsonFileStore<AppearanceFile> | undefined;

function appearanceStore(): JsonFileStore<AppearanceFile> {
  const file = process.env.SYNDATIS_APPEARANCE_FILE || path.join(FileService.getSynagentDir(), 'appearance.json');
  if (store?.filePath === file) return store;
  store = new JsonFileStore<AppearanceFile>(file, { normalise, clone: (data) => structuredClone(data), action: 'changing the appearance' });
  return store;
}

/** The name of this instance, for its windows and for other instances. */
export function getInstanceTitle(): string {
  return appearanceStore().read().title ?? DEFAULT_INSTANCE_TITLE;
}

export function getAppearance(): Appearance {
  return present(appearanceStore().read());
}

/** Change the title (blank restores the default) or the active profile; a key left out is unchanged. */
export function updateAppearance(changes: unknown): Appearance {
  const { title, activeProfile } = record(changes, 'The appearance settings');
  return change((data) => {
    if (title !== undefined) {
      if (title !== null && typeof title !== 'string') throw invalidInput('The title must be text.');
      const clean = oneLineText(title ?? '');
      if (clean.length > INSTANCE_TITLE_LIMIT) throw invalidInput(`The title may have at most ${INSTANCE_TITLE_LIMIT} characters.`);
      if (clean && clean !== DEFAULT_INSTANCE_TITLE) data.title = clean;
      else delete data.title;
    }
    if (activeProfile !== undefined) {
      if (typeof activeProfile !== 'string' || !findProfile(data, activeProfile)) throw notFoundError('No such color profile.');
      data.activeProfile = activeProfile;
    }
  });
}

/** Save a new profile, and use it when `activate` is set. */
export function addColorProfile(input: unknown): { profile: ColorProfile; appearance: Appearance } {
  const body = record(input, 'The color profile');
  const fields = profileFields(body);
  const profile: ColorProfile = { id: configId(fields.name, 'profile'), ...fields };
  const appearance = change((data) => {
    if (data.profiles.length >= PROFILE_LIMIT) throw conflictError(`At most ${PROFILE_LIMIT} color profiles can be saved. Delete one first.`);
    data.profiles.push(profile);
    if (body.activate === true) data.activeProfile = profile.id;
  });
  return { profile, appearance };
}

export function updateColorProfile(id: string, input: unknown): Appearance {
  const fields = profileFields(record(input, 'The color profile'));
  return change((data) => {
    const index = savedIndex(data, id);
    data.profiles[index] = { id, ...fields };
  });
}

/** Delete a saved profile; the instance goes back to the default one if it was in use. */
export function deleteColorProfile(id: string): Appearance {
  return change((data) => {
    data.profiles.splice(savedIndex(data, id), 1);
    if (data.activeProfile === id) data.activeProfile = DEFAULT_PROFILE_ID;
  });
}

// ---- internals -----------------------------------------------------------

function change(edit: (data: AppearanceFile) => void): Appearance {
  const target = appearanceStore();
  const data = target.readForWrite();
  edit(data);
  target.write(data);
  return present(data);
}

function present(data: AppearanceFile): Appearance {
  return {
    title: data.title ?? DEFAULT_INSTANCE_TITLE,
    defaultTitle: DEFAULT_INSTANCE_TITLE,
    activeProfile: findProfile(data, data.activeProfile) ? data.activeProfile : DEFAULT_PROFILE_ID,
    profiles: structuredClone([...BUILTIN_PROFILES, ...data.profiles]),
  };
}

function findProfile(data: AppearanceFile, id: string): ColorProfile | undefined {
  return [...BUILTIN_PROFILES, ...data.profiles].find((profile) => profile.id === id);
}

function savedIndex(data: AppearanceFile, id: string): number {
  if (BUILTIN_PROFILES.some((profile) => profile.id === id)) throw conflictError('A built-in color profile cannot be changed. Save a copy instead.');
  const index = data.profiles.findIndex((profile) => profile.id === id);
  if (index < 0) throw notFoundError('No such color profile.');
  return index;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidInput(`${what} must be an object.`);
  return value as Record<string, unknown>;
}

/** Text shown in titles and lists: one line, no control characters. */
export function oneLineText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, ' ').trim();
}

function profileFields(body: Record<string, unknown>): Omit<ColorProfile, 'id' | 'builtin'> {
  const name = typeof body.name === 'string' ? oneLineText(body.name) : '';
  if (!name) throw invalidInput('The color profile needs a name.');
  if (name.length > PROFILE_NAME_LIMIT) throw invalidInput(`The profile name may have at most ${PROFILE_NAME_LIMIT} characters.`);
  const read = readSeeds(body.seeds);
  if (!read.seeds) throw invalidInput(read.error);
  const description = typeof body.description === 'string' ? oneLineText(body.description).slice(0, PROFILE_DESCRIPTION_LIMIT) : '';
  return { name, ...(description ? { description } : {}), seeds: read.seeds };
}

/** A hand-edited file keeps what can be used of it. */
function normalise(raw: unknown): AppearanceFile {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const profiles: ColorProfile[] = [];
  for (const item of Array.isArray(obj.profiles) ? obj.profiles : []) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !id || BUILTIN_PROFILES.some((p) => p.id === id) || profiles.some((p) => p.id === id)) continue;
    try {
      profiles.push({ id, ...profileFields(item as Record<string, unknown>) });
    } catch {
      // An unusable profile is left out; the others still load.
    }
  }
  const title = typeof obj.title === 'string' ? oneLineText(obj.title).slice(0, INSTANCE_TITLE_LIMIT) : '';
  return {
    ...(title ? { title } : {}),
    activeProfile: typeof obj.activeProfile === 'string' ? obj.activeProfile : DEFAULT_PROFILE_ID,
    profiles,
  };
}
