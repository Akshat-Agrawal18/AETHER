/**
 * AETHER pure compaction semantics — the single implementation shared by
 * bio-memory's live compaction hook and world-sim's deterministic candidate
 * evaluator. Keeping it pure (no plugin context, no ledger) is what makes
 * candidate evaluation an exact REPLAY of production behavior: the evaluator
 * runs the very same function the runtime ran, on recorded fixtures.
 */

import { estimateTokens, truncateMiddle } from '@aether/plugin-sdk';
import type { ChatMessage } from '@aether/plugin-sdk';

/** Tool results longer than this are compacted. */
export const TOOL_RESULT_COMPACT_MIN_CHARS = 400;
/** Assistant messages longer than this are middle-truncated. */
export const ASSISTANT_COMPACT_MIN_CHARS = 2000;
/** A replayed rule may never keep fewer lines than this (bounded evolution). */
export const MIN_KEEP_LINES = 4;

/** The evolvable part of the compaction mechanism. */
export interface CompactionRule {
  keepHeadLines: number;
  keepTailLines: number;
}

/** True when the rule's parameters are within the hard bounds. */
export function isBoundedRule(rule: CompactionRule, maxKeepLines: number): boolean {
  return (
    Number.isInteger(rule.keepHeadLines) &&
    Number.isInteger(rule.keepTailLines) &&
    rule.keepHeadLines >= MIN_KEEP_LINES &&
    rule.keepTailLines >= MIN_KEEP_LINES &&
    rule.keepHeadLines <= maxKeepLines &&
    rule.keepTailLines <= maxKeepLines
  );
}

/**
 * Compacts a message list in place-preserving order: oversized tool results
 * (except the NEWEST one) become structured head/tail summaries, oversized
 * assistant messages are middle-truncated. The newest tool result and the
 * system prompt always survive verbatim — these are the invariants the
 * candidate evaluator replays.
 */
export function compactMessages(messages: ChatMessage[], rule: CompactionRule): ChatMessage[] {
  let lastToolIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool') {
      lastToolIndex = i;
      break;
    }
  }
  return messages.map((message, index) => {
    if (message.role === 'tool' && index !== lastToolIndex && message.content.length > TOOL_RESULT_COMPACT_MIN_CHARS) {
      return { ...message, content: compactToolResult(message.content, rule.keepHeadLines, rule.keepTailLines) };
    }
    if (message.role === 'assistant' && message.content.length > ASSISTANT_COMPACT_MIN_CHARS) {
      return { ...message, content: truncateMiddle(message.content, ASSISTANT_COMPACT_MIN_CHARS) };
    }
    return message;
  });
}

export function compactToolResult(content: string, keepHeadLines: number, keepTailLines: number): string {
  const lines = content.split('\n');
  const head = lines.slice(0, Math.max(0, keepHeadLines));
  // When the whole content fits within head+tail, the middle lines are kept in
  // the tail — content that fits the budget is never silently dropped. Only
  // genuinely oversized results pay the omission marker.
  const tail =
    lines.length > head.length + keepTailLines
      ? lines.slice(lines.length - Math.max(0, keepTailLines))
      : lines.slice(head.length);
  const omitted = Math.max(0, lines.length - head.length - tail.length);
  return [
    `<<aether:compacted tool_result lines=${lines.length} bytes=${Buffer.byteLength(content, 'utf8')}>>`,
    ...head,
    ...(omitted > 0 ? [`… [${omitted} lines omitted by bio-memory compaction] …`] : []),
    ...tail,
  ].join('\n');
}

/** Token estimate of a message list (the same estimator the runtime uses). */
export function estimateTokensOf(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
}

/**
 * One recorded, bounded replay fixture: the pre-compaction worker context
 * shape captured by the live hook, so candidate evaluation replays the exact
 * production input. Message content is capped at record time, never at
 * evaluate time — evaluation must see what the runtime saw.
 */
export interface CompactionFixture {
  messages: ChatMessage[];
  tokenBudget: number;
  tokensUsed: number;
  rule: CompactionRule;
}

/** Caps a fixture for ledger persistence: at most `maxMessages`, each ≤ `maxChars`. */
export function boundFixture(
  messages: ChatMessage[],
  tokenBudget: number,
  tokensUsed: number,
  rule: CompactionRule,
  maxMessages = 8,
  maxChars = 1500,
): CompactionFixture {
  const half = Math.max(1, Math.floor(maxMessages / 2));
  const bounded =
    messages.length <= maxMessages
      ? messages.slice()
      : [...messages.slice(0, half), ...messages.slice(messages.length - half)];
  return {
    messages: bounded.map((message) =>
      message.content.length > maxChars
        ? { ...message, content: `${message.content.slice(0, maxChars)}… [fixture truncated at ${maxChars} chars]` }
        : message,
    ),
    tokenBudget,
    tokensUsed,
    rule,
  };
}
