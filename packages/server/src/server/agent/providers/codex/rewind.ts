import type {
  CodexThreadForkParams,
  CodexThreadForkResponse,
  CodexThreadRevertParams,
  CodexThreadRevertResponse,
  CodexThreadRollbackParams,
  CodexThreadRollbackResponse,
} from "./app-server-transport.js";
import {
  parseCodexThreadForkResponse,
  parseCodexThreadRevertResponse,
  parseCodexThreadRollbackResponse,
} from "./app-server-transport.js";
import { readCodexThreadHistoryMode } from "./thread-history.js";
import type { ConversationRewindCut } from "../../agent-sdk-types.js";

export interface CodexRewindClient {
  forkThread?(params: CodexThreadForkParams): Promise<CodexThreadForkResponse>;
  revertThread?(params: CodexThreadRevertParams): Promise<CodexThreadRevertResponse>;
  rollbackThread?(params: CodexThreadRollbackParams): Promise<CodexThreadRollbackResponse>;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

export interface CodexUserMessageTurn {
  messageId: string;
  /** The native turn the message started or joined; null when Codex did not say. */
  turnId: string | null;
}

export interface CodexUserMessageTurnIndex {
  resolve(messageId: string): { index: number; turnId: string | null } | null;
  count(): number;
  /** The thread's user messages, in order. A steered message shares its native turn's id. */
  list(): readonly CodexUserMessageTurn[];
}

/**
 * What the provider kept, given the first user message the rewind removed. Codex removes whole
 * native turns, so a steered target takes the earlier messages of its turn with it.
 */
function rewindCut(
  messages: readonly CodexUserMessageTurn[],
  targetIndex: number,
  firstRemoved: number,
): ConversationRewindCut {
  if (firstRemoved === targetIndex) return { kind: "at_target" };
  return { kind: "after", retainedMessageId: messages[firstRemoved - 1]?.messageId ?? null };
}

/** The index of the first message in the native turn of `messages[index]`. */
function turnStart(messages: readonly CodexUserMessageTurn[], index: number): number {
  const turnId = messages[index]?.turnId ?? null;
  if (turnId === null) return index;
  let start = index;
  while (start > 0 && messages[start - 1]!.turnId === turnId) start -= 1;
  return start;
}

/** The index of the first message a rollback of the last `numTurns` native turns removes. */
function rollbackStart(messages: readonly CodexUserMessageTurn[], numTurns: number): number {
  let start = messages.length;
  for (let turns = 0; turns < numTurns && start > 0; turns += 1) {
    start = turnStart(messages, start - 1);
  }
  return start;
}

async function forkCodexThread(
  client: CodexRewindClient,
  params: CodexThreadForkParams,
): Promise<CodexThreadForkResponse> {
  if (client.forkThread) {
    return client.forkThread(params);
  }
  return parseCodexThreadForkResponse(await client.request("thread/fork", params));
}

async function rollbackCodexThread(
  client: CodexRewindClient,
  params: CodexThreadRollbackParams,
): Promise<CodexThreadRollbackResponse> {
  if (client.rollbackThread) {
    return client.rollbackThread(params);
  }
  return parseCodexThreadRollbackResponse(await client.request("thread/rollback", params));
}

async function revertCodexThreadInPlace(
  client: CodexRewindClient,
  params: CodexThreadRevertParams,
): Promise<CodexThreadRevertResponse> {
  if (client.revertThread) {
    return client.revertThread(params);
  }
  return parseCodexThreadRevertResponse(await client.request("thread/revert", params));
}

export async function revertCodexConversation(input: {
  client: CodexRewindClient;
  threadId: string | null;
  messageId: string;
  cwd?: string | null;
  model?: string | null;
  serviceTier?: string | null;
  config?: Record<string, unknown> | null;
  developerInstructions?: string;
  userMessageTurns: CodexUserMessageTurnIndex;
  threadRollbackAvailable: boolean;
  setThreadId: (threadId: string) => void | Promise<void>;
}): Promise<ConversationRewindCut> {
  if (!input.threadId) {
    throw new Error("Codex thread is not ready for rewind");
  }

  const targetTurn = input.userMessageTurns.resolve(input.messageId);
  if (targetTurn === null) {
    throw new Error(`Codex could not find user message ${input.messageId} in the current thread`);
  }

  const messages = input.userMessageTurns.list();
  const currentUserTurnCount = input.userMessageTurns.count();
  const numTurns = currentUserTurnCount - targetTurn.index;
  if (numTurns < 0) {
    throw new Error(`Codex user message ${input.messageId} is outside the current thread`);
  }

  // Codex does not carry the parent thread's config into a fork; without it the
  // forked thread falls back to the default model provider.
  const forkParams: CodexThreadForkParams = {
    threadId: input.threadId,
    cwd: input.cwd ?? null,
    model: input.model ?? null,
    serviceTier: input.serviceTier ?? null,
    ...(input.config ? { config: input.config } : {}),
    ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
    // Paseo re-reads the rewound thread through paged history, not the fork reply.
    excludeTurns: true,
    persistExtendedHistory: true,
  };

  const historyMode = await readCodexThreadHistoryMode(input.client, input.threadId);
  if (historyMode === "paginated") {
    if (!targetTurn.turnId) {
      throw new Error(`Codex could not find the turn containing user message ${input.messageId}`);
    }
    // Paginated threads support thread/revert, which truncates in place: the thread keeps its id,
    // so the session id (and any prompt-cache key derived from it) survives the rewind. The old
    // turns are no longer visible through the thread, but the rollout keeps their bytes.
    const reverted = await revertCodexThreadInPlace(input.client, {
      threadId: input.threadId,
      beforeTurnId: targetTurn.turnId,
    });
    await input.setThreadId(reverted.thread.id);
    return rewindCut(messages, targetTurn.index, turnStart(messages, targetTurn.index));
  }

  if (!input.threadRollbackAvailable) {
    if (!targetTurn.turnId) {
      throw new Error(`Codex could not find the turn containing user message ${input.messageId}`);
    }
    const forked = await forkCodexThread(input.client, {
      ...forkParams,
      beforeTurnId: targetTurn.turnId,
    });
    await input.setThreadId(forked.thread.id);
    return rewindCut(messages, targetTurn.index, turnStart(messages, targetTurn.index));
  }

  // Legacy threads on Codex before 0.156 fork and then roll back. Fork is
  // non-destructive: the old thread file stays on disk and remains
  // recoverable with `codex resume <old-uuid>` if the rewind target was wrong.
  const forked = await forkCodexThread(input.client, forkParams);
  const forkedThreadId = forked.thread.id;

  // Codex rollback is chat-only by design. File edits from rewound turns stay
  // on disk; a future file primitive would be a separate capability.
  const rolledBack = await rollbackCodexThread(input.client, {
    threadId: forkedThreadId,
    numTurns,
  });
  await input.setThreadId(rolledBack.thread.id);
  return rewindCut(messages, targetTurn.index, rollbackStart(messages, numTurns));
}
