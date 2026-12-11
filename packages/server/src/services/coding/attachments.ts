/**
 * Files a user attaches to a message for a coding agent (Claude Code, Codex,
 * Antigravity, Mistral Agents). Each CLI takes images in its own input
 * format (the runners build it); none of them takes audio, so a clip is
 * described to the agent in words and the user is told it was not sent.
 */
import type { SessionAttachment } from '@syndatis-agent/session-view';

export interface CodingAttachments {
  /** Images, sent to the agent as images. */
  images: SessionAttachment[];
  /** Everything else (audio): named to the agent, not sent. */
  unsent: SessionAttachment[];
}

export function splitCodingAttachments(attachments: SessionAttachment[] | undefined): CodingAttachments {
  const all = attachments ?? [];
  return {
    images: all.filter((a) => a.mimeType.startsWith('image/')),
    unsent: all.filter((a) => !a.mimeType.startsWith('image/')),
  };
}

const describe = (file: SessionAttachment) => file.name ? `${file.name} (${file.mimeType})` : file.mimeType;

/** What the agent is told of files it was not sent, so it does not answer as if it had them. */
export function unsentFilesNote(unsent: SessionAttachment[], agent: string): string {
  return `[The user attached ${unsent.map(describe).join(', ')}, which ${agent} cannot receive: it was not sent.]`;
}

/** What the user is told of the same. */
export function unsentFilesNotice(unsent: SessionAttachment[], agent: string): string {
  return `${agent} takes images only: ${unsent.map(describe).join(', ')} was not sent.`;
}

/** An image as a `data:` URL, the form OpenAI-style APIs take inline. */
export function imageDataUrl(image: SessionAttachment): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

/** The text of a message whose images a transport cannot carry: the agent is told they were not sent. */
export function withImagesNotSent(text: string, images: SessionAttachment[] | undefined, agent: string): string {
  if (!images?.length) return text;
  const note = `[The user attached ${images.length === 1 ? 'an image' : `${images.length} images`}, which ${agent} cannot receive here: not sent.]`;
  return text ? `${text}\n\n${note}` : note;
}
