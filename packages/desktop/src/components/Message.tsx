import type { Response } from '@syndatis-agent/core/classes/LLMExecutor'; // Import Response type
import React, { useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import rehypePrism from 'rehype-prism-plus';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

import { externalLinkClick } from '../lib/open-external';
import { onThisServer } from '../lib/server-address';

import styles from './Message.module.css';

import 'prismjs/themes/prism.css'; // Add Prism syntax highlighting CSS

/**
 * A link in a message. A deliverable or artifact link names the server's own
 * idea of its address (127.0.0.1 by default), so it is moved onto the server
 * this client talks to, and its text with it when the text is the URL. Web
 * links open outside the chat: a new tab, or the system browser in the
 * Android app.
 */
export const MessageLink: Components['a'] = ({ node: _node, href, children, ...props }) => {
  const url = href ? onThisServer(href) : href;
  const label = url !== href && children === href ? url : children;
  if (!url || !/^https?:/i.test(url)) return <a {...props} href={url}>{label}</a>;
  return (
    <a {...props} href={url} target="_blank" rel="noopener noreferrer" onClick={externalLinkClick}>
      {label}
    </a>
  );
};

/** Never auto-fetch model-authored Markdown images; links remain user-initiated. */
const SAFE_MARKDOWN_COMPONENTS = { img: () => null, a: MessageLink };

interface Action {
  label: string;
  onClick: () => void;
}

interface MessageProps {
  text: string | Response; // Allow text to be string or Response object
  type: 'user' | 'agent' | 'system' | 'error' | 'step';
  actions?: Action[];
  onActionClick?: () => void;
  /**
   * Suppress the reasoning text body. The collapsed "Thinking…" header
   * still renders so the user knows the model is producing reasoning
   * (or did so) — they just can't expand it.
   */
  hideReasoning?: boolean;
  /**
   * The bubble is being live-fed by `token` / `reasoning_token` SSE
   * events. While true, the reasoning header pulses to signal that
   * thought is still arriving — independent of whether the user has
   * chosen to read the trace.
   */
  streaming?: boolean;
  /**
   * Rendered between the thinking section and the message text. Used
   * to inject tool-call panels so the visible order matches the model's
   * chronology: reasoning → tool calls → response.
   */
  middleSlot?: React.ReactNode;
}

/**
 * Standalone collapsible reasoning block — the same header/body markup the
 * message bubble uses for its single thinking section, exported so the
 * chat can render SEVERAL of them interleaved with tool-call panels when a
 * turn carries ordered segments (think → call → think → call …).
 */
export const ThinkingBlock: React.FC<{
  text: string;
  hideReasoning?: boolean;
  /** Pulses the header while reasoning is still streaming in. */
  streaming?: boolean;
}> = ({ text, hideReasoning, streaming }) => {
  // Collapsed by default: tool-heavy turns carry dozens of thinking blocks,
  // and expanding them all made single messages tens of thousands of pixels
  // tall (the transcript scrollbar shrank to invisibility). A block that
  // mounts LIVE (mid-stream) starts open so the trace can be watched;
  // restored/finished ones start collapsed. Click the header to toggle.
  const [collapsed, setCollapsed] = useState(!streaming);
  const hasText = typeof text === 'string' && text.length > 0;
  if (!hasText && !streaming) return null;
  const canExpand = hasText && !hideReasoning;
  return (
    <div className={styles.thinkingContainer}>
      <div
        className={styles.thinkingHeader}
        onClick={() => {
          if (canExpand) setCollapsed(!collapsed);
        }}
        style={{ cursor: canExpand ? 'pointer' : 'default', opacity: streaming ? 0.85 : 1 }}
        title={hideReasoning ? 'Reasoning content is hidden (toggle in the header)' : undefined}
      >
        <span className={styles.thinkingIcon}>{streaming ? '⏳' : collapsed ? '💭' : '🧠'}</span>
        <span className={styles.thinkingLabel}>{streaming ? 'Thinking…' : 'Thinking'}</span>
      </div>
      {canExpand && !collapsed && (
        <div className={styles.thinkingText}>
          <Markdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[[rehypePrism, { ignoreMissing: true }]]}
            components={SAFE_MARKDOWN_COMPONENTS}
          >
            {text}
          </Markdown>
        </div>
      )}
    </div>
  );
};

/**
 * Standalone markdown response block — the same body markup the bubble
 * uses for its message text, exported so the chat can render SEVERAL
 * response fragments interleaved with thinking/tool-call blocks when a
 * turn carries ordered segments (think → call → answer → call → answer).
 */
// Memoized on the text: parsing markdown is most of a long transcript's render.
export const MessageTextBlock = React.memo<{ text: string }>(function MessageTextBlock({ text }) {
  if (!text) return null;
  return (
    <div className={styles.messageText}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypePrism, { ignoreMissing: true }]]}
        components={{
          ...SAFE_MARKDOWN_COMPONENTS,
          table: ({ node: _node, ...props }) => (
            <div className={styles.tableWrapper}>
              <table {...props} />
            </div>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});

const Message: React.FC<MessageProps> = ({ text, type, actions, onActionClick, hideReasoning, streaming, middleSlot }) => {
  // Collapsed by default (see ThinkingBlock) — live-streaming bubbles start
  // open, restored/finished ones collapsed; each toggles via its header.
  const [isThinkingCollapsed, setIsThinkingCollapsed] = useState(!streaming);

  const handleActionClick = (action: Action) => {
    if (onActionClick) {
      onActionClick();
    }
    action.onClick();
  };



  // Extract the string content from the prop, handling both string and Response types.
  // Support two cases:
  // 1) Structured/streamed: text is a Response-like object with content and optional reasoningText.
  // 2) Fallback: text is a string; if it starts with a <think>...</think> block, extract it.
  let thinkingText = '';
  let displayText = '';

  if (typeof text === 'object' && text !== null) {
    const anyText = text as any;
    const rawContent =
      typeof anyText.content === 'string'
        ? anyText.content
        : typeof anyText.text === 'string'
          ? anyText.text
          : '';
    const rawReasoning =
      typeof anyText.reasoningText === 'string'
        ? anyText.reasoningText
        : '';

    thinkingText = rawReasoning;
    displayText = rawContent;
  } else {
    const messageContentString =
      typeof text === 'string' ? text : (text as any)?.content || '';

    displayText = messageContentString;

    const leadingThinkRegex = /^<think>([\s\S]*?)<\/think>\s*/;
    const leadingMatch = messageContentString.match(leadingThinkRegex);
    if (leadingMatch && leadingMatch[1]) {
      thinkingText = leadingMatch[1];
      displayText = messageContentString.slice(leadingMatch[0].length);
    }
  }

  // Do NOT trim, to preserve newlines needed for markdown (tables, code fences, ordered lists, fences).
  // Only treat a pure empty fenced block as noise so it doesn't render as junk.
  const emptyCodeBlockRegex = /^\s*```(\w*\s*)?\s*```\s*$/;
  if (typeof displayText === 'string' && emptyCodeBlockRegex.test(displayText)) {
    displayText = '';
  }
  if (typeof thinkingText === 'string' && emptyCodeBlockRegex.test(thinkingText)) {
    thinkingText = '';
  }

  const hasThinking = typeof thinkingText === 'string' && thinkingText.length > 0;
  const showThinkingIndicator = hasThinking || (!!streaming && type === 'agent');
  const labelText = streaming && hasThinking ? 'Thinking…' : streaming ? 'Thinking…' : 'Thinking';
  const canExpand = hasThinking && !hideReasoning;

  return (
    <div className={`${styles.messageContainer} ${styles[type]}`}>
      {showThinkingIndicator && (
        <div className={styles.thinkingContainer}>
          <div
            className={styles.thinkingHeader}
            onClick={() => {
              if (canExpand) setIsThinkingCollapsed(!isThinkingCollapsed);
            }}
            style={{ cursor: canExpand ? 'pointer' : 'default', opacity: streaming ? 0.85 : 1 }}
            title={hideReasoning ? 'Reasoning content is hidden (toggle in the header)' : undefined}
          >
            <span className={styles.thinkingIcon}>
              {streaming ? '⏳' : isThinkingCollapsed ? '💭' : '🧠'}
            </span>
            <span className={styles.thinkingLabel}>{labelText}</span>
          </div>
          {canExpand && !isThinkingCollapsed && (
            <div className={styles.thinkingText}>
              <Markdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[[rehypePrism, { ignoreMissing: true }]]}
                components={SAFE_MARKDOWN_COMPONENTS}
              >
                {thinkingText}
              </Markdown>
            </div>
          )}
        </div>
      )}
      {middleSlot}
      {/* Ensure displayText is a string before checking length and passing to ReactMarkdown */}
      {typeof displayText === 'string' && displayText.length > 0 && (
        <div className={styles.messageText}>
          <Markdown
            // User prompts are textarea prose where every newline is
            // intentional — render single newlines as hard breaks. Agent
            // output keeps standard markdown paragraph semantics.
            remarkPlugins={type === 'user' ? [remarkGfm, remarkBreaks] : [remarkGfm]}
            rehypePlugins={[[rehypePrism, { ignoreMissing: true }]]}
            components={{
              ...SAFE_MARKDOWN_COMPONENTS,
              // Only wrap tables for horizontal scroll; do not alter their content.
              table: ({ node: _node, ...props }) => (
                <div className={styles.tableWrapper}>
                  <table {...props} />
                </div>
              ),
              // Let rehype-prism-plus handle code blocks via className.
              // For inline code, react-markdown/rehype-prism-plus behavior is preserved.
            }}
          >
            {displayText}
          </Markdown>
        </div>
      )}
      {actions && actions.length > 0 && (
        <div className={styles.actionsContainer}>
          {actions.map((action, index) => (
            <button
              key={index}
              onClick={() => handleActionClick(action)}
              className={styles.actionButton}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default Message;
