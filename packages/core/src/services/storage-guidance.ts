/**
 * Where a session puts its files, as a block of its system prompt.
 *
 * The disk cleanup (`disk-space.ts`) removes what sessions are told is
 * disposable and nothing else, so what happens to a file depends only on the
 * folder it is in. The two files must agree: change a zone here and in
 * `classifyReclaim` together (`diskStorageGuidance.test.ts` checks it).
 *
 * Every chat, persona subagent, workflow state and Claude Code / Codex run
 * gets this block next to the user's rules, so a session that never read the
 * docs still knows it.
 */
import { KEEP_MARKER } from './disk-space.js';

export const STORAGE_GUIDANCE_TAG = '<file-storage>';

export const STORAGE_GUIDANCE = `${STORAGE_GUIDANCE_TAG}
Where to put files. The disk cleanup deletes without asking when a disk runs low, so the folder a file is in decides whether it survives.

KEEP (the cleanup never touches these; anything you or the user will need later goes here):
- \`.synagent/artifacts/<task>/\` in the working directory: results, evidence, measurements, data sets, reports in progress, and the scripts that regenerate them. Anything that took more than a few minutes to produce belongs here.
- \`.synagent/deliverables/\` (finished files for the user, with deliverable_publish), \`.synagent/reports/\`, \`.synagent/notes.md\`, \`.synagent/history/\`.
- Shared dashboards and tables: artifact_create / artifact_write.
- The repository itself, and \`~/.synagent\`.

DISPOSABLE (the first things removed, once untouched for hours; a build tree for a week):
- \`.synagent/scratch/<task>/\`: scratch builds, mutant copies, probe output, temporary data.
- \`.synagent/logs/\`, and git-ignored build folders (\`build*\`, \`dist\`, \`target\`, \`out\`, \`cmake-build-*\`).
Never keep the only copy of anything there. To protect a folder that is already there (a build you cannot cheaply redo, a scratch folder you still need), create a file named \`${KEEP_MARKER}\` in it.

Never use /tmp for anything: it is RAM and does not survive a reboot.
If you could not recreate a file within a few minutes with a command that itself lives in a KEEP folder, put it in KEEP. When unsure, KEEP.
If something you expected in a DISPOSABLE folder is gone, the cleanup removed it (its log is \`~/.synagent/disk-cleanup.log\`): rebuild it from what is in KEEP rather than searching for it.
</file-storage>`;

/** `prompt` with the storage block added once; a prompt that has it is returned as it is. */
export function appendStorageGuidance(prompt: string): string {
  if (prompt.includes(STORAGE_GUIDANCE_TAG)) return prompt;
  return prompt ? `${prompt}\n\n${STORAGE_GUIDANCE}` : STORAGE_GUIDANCE;
}
