import { isRecord, textFromParts, withTimeout } from "./shared.js";

export const HISTORY_TIMEOUT_MS = 1_000;
export const MAX_CONVERSATION_TURNS = 8;
const MAX_CONVERSATION_CHARACTERS = 12_000;

type ConversationLimits = { turns: number; characters: number };
const sessionLimits: ConversationLimits = {
  turns: MAX_CONVERSATION_TURNS,
  characters: MAX_CONVERSATION_CHARACTERS,
};
/** For a session and the senders of its messages together. */
const senderLimits: ConversationLimits = { turns: 16, characters: 24_000 };

export type ConversationTurn = {
  role: "user" | "assistant";
  text: string;
  /**
   * `question-answer`: a user answer extracted from a completed question tool
   * result. `replied-to`: the assistant text the next user turn replies to.
   */
  source?: "question-answer" | "replied-to";
  /** The sender's session the turn comes from; absent for the reviewed session's own turns. */
  senderSession?: string;
};
export type ConversationContext = {
  turns: ConversationTurn[];
  /** Evidence of omission, not a guarantee of completeness when false. */
  incomplete: boolean;
  /** What the turns were bounded to, when not one session's limits. */
  limits?: ConversationLimits;
};

/** A prompt captured by the prompt hook, which may not have reached the history yet. */
export type LivePrompt = { id: string; text: string; at?: number };

/**
 * Keep whole recent turns: a text preview could hide a revocation. A
 * `replied-to` turn is kept with the user turn after it and counts toward
 * neither limit, so it never displaces a user turn.
 */
export function boundedConversation(
  turns: ConversationTurn[],
  limits: ConversationLimits = sessionLimits,
): ConversationContext {
  const kept = new Set<ConversationTurn>();
  let characters = 0;
  for (const turn of turns.toReversed()) {
    if (turn.source === "replied-to") continue;
    if (kept.size === limits.turns || characters + turn.text.length > limits.characters) break;
    kept.add(turn);
    characters += turn.text.length;
  }
  const selected = turns.filter(
    (turn, index) =>
      kept.has(turn) ||
      (turn.source === "replied-to" && kept.has(turns[index + 1] as ConversationTurn)),
  );
  return { turns: selected, incomplete: selected.length !== turns.length };
}

/**
 * The session history as turns. Each user turn is preceded by the assistant
 * text it replies to, even when other assistant text is left out. A live
 * prompt missing from the history is placed by its message ID, which orders
 * messages by creation, so it pairs with exactly what preceded it.
 */
export function conversationFromMessages(input: SessionMessages): ConversationContext {
  const { turns, incomplete } = turnsFromMessages(input);
  const conversation = boundedConversation(turns);
  conversation.incomplete ||= incomplete;
  return conversation;
}

type SessionMessages = {
  messages: unknown;
  sessionID: string;
  includeAssistant: boolean;
  live?: LivePrompt;
};

type MergedMessages = Omit<SessionMessages, "includeAssistant"> & {
  /**
   * When the person last wrote in the session, whether or not the history
   * still has it: 0 for never, absent for unknown.
   */
  lastInput?: number;
};

/**
 * One conversation from a session and the senders of its messages, in the
 * order the person wrote the turns. It is one window without gaps: a turn left
 * out in any session drops every older turn in all of them, so a revocation is
 * never lost while the permission it revokes is kept.
 */
export function conversationWithSenders(input: {
  own: MergedMessages;
  senders: readonly MergedMessages[];
}): { userIntent?: string; conversation: ConversationContext } {
  const histories = [input.own, ...input.senders].map(({ lastInput, ...messages }, index) => {
    const history = turnsFromMessages({ ...messages, includeAssistant: false });
    const { compactedAt } = history;
    return {
      turns: history.turns.map((turn, position) => ({
        turn: index === 0 ? turn : { ...turn, senderSession: messages.sessionID },
        at: history.times[position] ?? 0,
      })),
      incomplete: history.incomplete,
      omittedUntil: Math.max(
        history.omittedUntil,
        compactedAt === undefined ? 0 : Math.min(lastInput ?? compactedAt, compactedAt),
      ),
    };
  });
  const omittedUntil = Math.max(...histories.map((history) => history.omittedUntil));
  const merged = histories
    .flatMap((history) => history.turns)
    .toSorted((left, right) => left.at - right.at);
  const known = merged.filter(({ at }) => at > omittedUntil).map(({ turn }) => turn);
  const conversation = boundedConversation(known, senderLimits);
  conversation.incomplete ||=
    known.length !== merged.length || histories.some((history) => history.incomplete);
  // From before bounding: an oversized newest prompt must not revive an older one.
  return {
    userIntent: latestPromptText(known),
    conversation: { ...conversation, limits: senderLimits },
  };
}

/** A session's turns, each with the time the person or agent wrote it. */
function turnsFromMessages(input: SessionMessages): {
  turns: ConversationTurn[];
  times: number[];
  incomplete: boolean;
  /** The latest unreadable answer's time, or 0. */
  omittedUntil: number;
  compactedAt: number | undefined;
} {
  const messages = historyMessages(input.messages);
  let incomplete = false;
  let omittedUntil = 0;
  let compactedAt: number | undefined;
  const turns: ConversationTurn[] = [];
  const times: number[] = [];
  const replies = createReplyTracker();
  for (const message of withLivePrompt({ messages, live: input.live })) {
    if (!isRecord(message)) continue;
    if (message.sessionID !== undefined && message.sessionID !== input.sessionID) continue;
    const written = writtenAt(message);
    const parts = message.content;
    if (hasCompaction({ message, parts })) {
      incomplete = true;
      // One still running or failed removed nothing.
      if (message.status === undefined || message.status === "completed") {
        compactedAt = Math.max(compactedAt ?? 0, timeOf(message, "created") ?? Infinity);
      }
      replies.forget();
      continue;
    }
    const turn = humanTurn({ message, parts, includeAssistant: input.includeAssistant });
    if (turn?.role === "user") replies.answer(turns);
    if (turn) turns.push(turn);
    replies.said({
      text: assistantText({ message, parts }),
      askedQuestion: hasQuestionCall(parts),
      included: turn,
    });
    while (times.length < turns.length) times.push(written);
    const answerContext = questionTurns({ message, parts });
    turns.push(...answerContext.turns);
    incomplete ||= answerContext.incomplete;
    // An answer counts from when it was given, not from when it was asked.
    const answered = Math.max(written, answeredAt(parts));
    if (answerContext.incomplete) omittedUntil = Math.max(omittedUntil, answered);
    while (times.length < turns.length) times.push(answered);
  }
  return { turns, times, incomplete, omittedUntil, compactedAt };
}

function timeOf(value: Record<string, unknown>, key: "created" | "completed"): number | undefined {
  const time = isRecord(value.time) ? value.time[key] : undefined;
  return typeof time === "number" ? time : undefined;
}

const ID_TIME_RANGE_MS = 2 ** 36;
const MAX_DELIVERY_LAG_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * When a message was written. `time.created` is its delivery, which a busy
 * session delays; its ID holds the submission time, whose upper bits are cut
 * off. The ID of a copy in a fork is newer than the message, so it is not used.
 */
function writtenAt(message: Record<string, unknown>): number {
  const created = timeOf(message, "created");
  if (created === undefined) return 0;
  const digits =
    typeof message.id === "string" ? /^msg_([0-9a-f]{12})/.exec(message.id)?.[1] : undefined;
  if (digits === undefined) return created;
  const submitted = Math.floor(Number.parseInt(digits, 16) / 4_096);
  const lag = (((created - submitted) % ID_TIME_RANGE_MS) + ID_TIME_RANGE_MS) % ID_TIME_RANGE_MS;
  return lag <= MAX_DELIVERY_LAG_MS ? created - lag : created;
}

/** When the latest of a message's questions was answered, or 0. */
function answeredAt(parts: unknown): number {
  if (!Array.isArray(parts)) return 0;
  return Math.max(
    0,
    ...parts.map((part) =>
      isRecord(part) && part.name === "question" ? (timeOf(part, "completed") ?? 0) : 0,
    ),
  );
}

/** The message list of a session history, bare or wrapped in `{data}`. */
function historyMessages(input: unknown): unknown[] {
  const messages = isRecord(input) && "data" in input ? input.data : input;
  if (!Array.isArray(messages)) throw new Error("Session history did not return messages.");
  return messages;
}

function withLivePrompt(input: { messages: unknown[]; live: LivePrompt | undefined }): unknown[] {
  const { messages, live } = input;
  if (live === undefined || messages.some((message) => isRecord(message) && message.id === live.id))
    return messages;
  const prompt = {
    type: "user",
    id: live.id,
    text: live.text,
    ...(live.at === undefined ? {} : { time: { created: live.at } }),
  };
  const later = messages.findIndex(
    (message) => isRecord(message) && typeof message.id === "string" && message.id > live.id,
  );
  return later === -1
    ? [...messages, prompt]
    : [...messages.slice(0, later), prompt, ...messages.slice(later)];
}

/** The latest assistant text not yet replied to. */
function createReplyTracker(): {
  said(input: {
    text: string | undefined;
    askedQuestion: boolean;
    included: ConversationTurn | undefined;
  }): void;
  /** Puts the replied-to turn before a user turn about to be added to `turns`. */
  answer(turns: ConversationTurn[]): void;
  forget(): void;
} {
  let unanswered: { text: string; included?: ConversationTurn } | undefined;
  return {
    said: ({ text, askedQuestion, included }) => {
      // A message that asked a question is answered by its question-answer
      // turns, whatever their outcome; a later typed reply is not paired with it.
      if (askedQuestion) unanswered = undefined;
      else if (text === undefined) return;
      // With assistant text included the message is already a turn; it is
      // marked rather than repeated.
      else unanswered = included?.role === "assistant" ? { text, included } : { text };
    },
    answer: (turns) => {
      if (unanswered?.included) unanswered.included.source = "replied-to";
      else if (unanswered)
        turns.push({ role: "assistant", text: unanswered.text, source: "replied-to" });
      unanswered = undefined;
    },
    forget: () => {
      unanswered = undefined;
    },
  };
}

function hasQuestionCall(parts: unknown): boolean {
  return (
    Array.isArray(parts) &&
    parts.some((part) => isRecord(part) && part.type === "tool" && part.name === "question")
  );
}

/** The non-empty text of an assistant message the user can reply to. */
function assistantText(input: {
  message: Record<string, unknown>;
  parts: unknown;
}): string | undefined {
  if (
    input.message.type !== "assistant" ||
    excludedMessage(input.message) ||
    !Array.isArray(input.parts)
  ) {
    return undefined;
  }
  const text = textFromParts({ parts: input.parts, skipSyntheticOrIgnored: true });
  return text.trim() ? text : undefined;
}

function hasCompaction(input: { message: Record<string, unknown>; parts: unknown }): boolean {
  return Boolean(
    input.message.type === "compaction" ||
    (isRecord(input.message.metadata) && input.message.metadata.summary === true) ||
    (Array.isArray(input.parts) &&
      input.parts.some((part) => isRecord(part) && part.type === "compaction")),
  );
}

function excluded(info: Record<string, unknown>): boolean {
  return Boolean(info.synthetic || info.ignored || info.summary === true);
}

function excludedMessage(message: Record<string, unknown>): boolean {
  return excluded(message) || (isRecord(message.metadata) && excluded(message.metadata));
}

function humanTurn(input: {
  message: Record<string, unknown>;
  parts: unknown;
  includeAssistant: boolean;
}): ConversationTurn | undefined {
  const { message } = input;
  if (excludedMessage(message)) return undefined;
  if (message.type === "user") {
    return { role: "user", text: typeof message.text === "string" ? message.text : "" };
  }
  if (message.type !== "assistant" || !input.includeAssistant) return undefined;
  const text = assistantText({ message, parts: input.parts });
  return text === undefined ? undefined : { role: "assistant", text };
}
/**
 * OpenCode's question tool stores answers in state.metadata.answers.
 * Confirmed against the official question tool, question schema and client
 * SessionMessageAssistantTool type (OpenCode upstream).
 */
const MAX_QUESTION_TURN_CHARS = 2_500;
const MAX_QUESTION_TEXT_CHARS = 500;
const MAX_ANSWER_TEXT_CHARS = 1_000;
const MAX_QUESTIONS = 8;
const MAX_SELECTED_ANSWERS = 12;

function questionTurns(input: {
  message: Record<string, unknown>;
  parts: unknown;
}): ConversationContext {
  if (input.message.type !== "assistant" || excludedMessage(input.message))
    return { turns: [], incomplete: false };
  const answers = questionAnswers(input.parts);
  return {
    turns: answers.turns.map((text) => ({
      role: "user" as const,
      text,
      source: "question-answer" as const,
    })),
    incomplete: answers.incomplete,
  };
}

type SelectedOption = { label: string; description?: string };

type QuestionPair = {
  assistantAuthoredQuestion: string;
  /**
   * Selected options are written by the agent; the user only clicked them,
   * having read the label and description, which can narrow the question.
   */
  selectedAssistantOptions: SelectedOption[];
  /** Values not matching any offered option are custom responses. */
  typedCustomAnswers: string[];
  /** Fallback for incomplete question inputs lacking option definitions. */
  unclassifiedAnswerValues?: string[];
};

/** Offered options by trimmed label; `undefined` when one is malformed or oversized. */
function offeredOptions(options: unknown[]): Map<string, SelectedOption> | undefined {
  const offered = new Map<string, SelectedOption>();
  for (const option of options) {
    if (!isRecord(option) || typeof option.label !== "string") continue;
    const { description } = option;
    if (description !== undefined && typeof description !== "string") return undefined;
    if (description !== undefined && description.length > MAX_QUESTION_TEXT_CHARS) {
      return undefined;
    }
    // Trimmed like the answers, so a padded label the user clicked still reads as a selection.
    const label = option.label.trim();
    offered.set(label, description?.trim() ? { label, description } : { label });
  }
  return offered;
}

function questionPair(question: unknown, answer: unknown): QuestionPair | undefined {
  if (
    !isRecord(question) ||
    typeof question.question !== "string" ||
    !question.question.trim() ||
    question.question.length > MAX_QUESTION_TEXT_CHARS ||
    !Array.isArray(answer) ||
    answer.length === 0 ||
    answer.length > MAX_SELECTED_ANSWERS ||
    answer.some(
      (value) => typeof value !== "string" || !value.trim() || value.length > MAX_ANSWER_TEXT_CHARS,
    )
  )
    return undefined;
  const values = answer.map((value: string) => value.trim());
  if (!Array.isArray(question.options)) {
    return {
      assistantAuthoredQuestion: question.question,
      selectedAssistantOptions: [],
      typedCustomAnswers: [],
      unclassifiedAnswerValues: values,
    };
  }
  const offered = offeredOptions(question.options);
  if (offered === undefined) return undefined;
  return {
    assistantAuthoredQuestion: question.question,
    selectedAssistantOptions: values.flatMap((value: string) => {
      const option = offered.get(value);
      return option ? [option] : [];
    }),
    typedCustomAnswers: values.filter((value: string) => !offered.has(value)),
  };
}

const questionAnswerPreamble =
  "Completed OpenCode question interaction. The assistant authored each question, option label and option description; clicking an option is NOT the user writing its label. The user selected selectedAssistantOptions and typed typedCustomAnswers: ";

/**
 * A question-answer turn's text with every string in its pairs passed through
 * `map` before they are JSON-encoded again, so a rule that needs the raw text
 * (a multi-line key, a quoted value) sees it rather than its escaped form.
 * `undefined` when the text is not a question-answer turn this module wrote.
 */
export function mapQuestionAnswerStrings(input: {
  text: string;
  map: (value: string) => string;
}): string | undefined {
  if (!input.text.startsWith(questionAnswerPreamble)) return undefined;
  let pairs: unknown;
  try {
    pairs = JSON.parse(input.text.slice(questionAnswerPreamble.length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(pairs)) return undefined;
  return questionAnswerPreamble + JSON.stringify(mapStrings({ value: pairs, map: input.map }));
}

function mapStrings(input: { value: unknown; map: (value: string) => string }): unknown {
  const { value, map } = input;
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings({ value: item, map }));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mapStrings({ value: item, map })]),
  );
}

/** A completed result is evidence of a user response, not an automatic grant.
 * Keep the model-authored question explicitly separate from the actual answer,
 * JSON-encode values to prevent quote injection and skip oversized results.
 */
function questionAnswers(parts: unknown): { turns: string[]; incomplete: boolean } {
  if (!Array.isArray(parts)) return { turns: [], incomplete: false };
  const turns: string[] = [];
  let incomplete = false;
  for (const part of parts) {
    if (!isRecord(part) || part.type !== "tool" || part.name !== "question") continue;
    const state = part.state;
    if (!isRecord(state) || state.status !== "completed") continue;
    const questions = isRecord(state.input) ? state.input.questions : undefined;
    const answers = isRecord(state.metadata) ? state.metadata.answers : undefined;
    if (
      !Array.isArray(questions) ||
      !Array.isArray(answers) ||
      questions.length === 0 ||
      questions.length > MAX_QUESTIONS ||
      questions.length !== answers.length
    ) {
      incomplete = true;
      continue;
    }
    const pairs: QuestionPair[] = [];
    let valid = true;
    for (let i = 0; i < questions.length; i++) {
      const pair = questionPair(questions[i], answers[i]);
      if (!pair) {
        valid = false;
        break;
      }
      pairs.push(pair);
    }
    if (!valid) {
      incomplete = true;
      continue;
    }
    const text = questionAnswerPreamble + JSON.stringify(pairs);
    if (text.length > MAX_QUESTION_TURN_CHARS) {
      incomplete = true;
      continue;
    }
    turns.push(text);
  }
  return { turns, incomplete };
}

/** No cache: re-read the host before every review. */
export async function readConversation(input: {
  /** The history as turns, with the live prompt placed in it. */
  load(live: LivePrompt | undefined): Promise<ConversationContext>;
  latest(): LivePrompt | undefined;
}): Promise<{ userIntent?: string; conversation: ConversationContext }> {
  const latest = input.latest();
  let conversation: ConversationContext;
  try {
    conversation = await withTimeout({
      promise: input.load(latest),
      ms: HISTORY_TIMEOUT_MS,
      message: "Session history timed out.",
    });
  } catch {
    conversation = {
      turns: latest === undefined ? [] : [{ role: "user", text: latest.text }],
      incomplete: true,
    };
  }
  // userIntent is always the latest ordinary human prompt, never a question
  // created by the model or the model-authored labels the user selected.
  return { userIntent: latest?.text ?? latestPromptText(conversation.turns), conversation };
}

/** The latest ordinary prompt among the turns. */
function latestPromptText(turns: readonly ConversationTurn[]): string | undefined {
  return turns.findLast((turn) => turn.role === "user" && turn.source !== "question-answer")?.text;
}

type ToolCall = { tool: string; status: string; input: unknown };
export type ToolCallContext = {
  calls: ToolCall[];
  /** Older calls or long input values were left out; not a guarantee of completeness when false. */
  incomplete: boolean;
};

const MAX_TOOL_CALLS = 20;
const MAX_TOOL_CALL_CHARACTERS = 12_000;
const MAX_TOOL_INPUT_STRING_CHARS = 1_000;

/**
 * Tools that only look things up and change nothing, left out as Claude
 * Code's auto mode leaves them out: they say little about what the agent did.
 * Question answers are conversation turns of their own.
 */
const lookupTools = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "lsp",
  "question",
  "todowrite",
  "skill",
]);

/**
 * The session's own tool calls since its latest user message (a live prompt
 * included), inputs only: a tool's output is where injected text would come
 * from, so the reviewer never sees it. The newest calls are kept within the
 * count and character budgets, and listed oldest first.
 */
export function toolCallsFromMessages(input: {
  messages: unknown;
  sessionID: string;
  live?: LivePrompt;
}): ToolCallContext {
  const messages = withLivePrompt({ messages: historyMessages(input.messages), live: input.live });
  let calls: ToolCall[] = [];
  let incomplete = false;
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.sessionID !== undefined && message.sessionID !== input.sessionID) continue;
    // Checked before exclusion: a compaction summary is an excluded message.
    if (hasCompaction({ message, parts: message.content })) {
      incomplete = true;
      continue;
    }
    if (excludedMessage(message)) continue;
    if (message.type === "user") {
      calls = [];
      incomplete = false;
      continue;
    }
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const call = toolCall(part);
      if (call === undefined) continue;
      incomplete ||= call.shortened;
      calls.push(call.call);
    }
  }
  const kept: ToolCall[] = [];
  let characters = 0;
  for (const call of calls.toReversed()) {
    const size = JSON.stringify(call).length;
    if (kept.length === MAX_TOOL_CALLS || characters + size > MAX_TOOL_CALL_CHARACTERS) break;
    kept.unshift(call);
    characters += size;
  }
  return { calls: kept, incomplete: incomplete || kept.length !== calls.length };
}

function toolCall(part: unknown): { call: ToolCall; shortened: boolean } | undefined {
  if (!isRecord(part) || part.type !== "tool" || typeof part.name !== "string") return undefined;
  if (lookupTools.has(part.name)) return undefined;
  const state = part.state;
  // A streaming call's input is still partial text.
  if (!isRecord(state) || typeof state.status !== "string" || !isRecord(state.input)) {
    return undefined;
  }
  const shortened = { value: false };
  return {
    call: {
      tool: part.name,
      status: state.status,
      input: shortStrings({ value: state.input, shortened }),
    },
    shortened: shortened.value,
  };
}

/** A copy with every long string cut, so one large file write cannot crowd out the other calls. */
function shortStrings(input: { value: unknown; shortened: { value: boolean } }): unknown {
  const { value, shortened } = input;
  if (typeof value === "string") {
    if (value.length <= MAX_TOOL_INPUT_STRING_CHARS) return value;
    shortened.value = true;
    // Cut, a key block would lose the end marker redaction recognizes it by.
    if (value.includes("PRIVATE KEY-----")) {
      return `[${value.length.toLocaleString("en-US")} characters holding a private key left out]`;
    }
    const rest = value.length - MAX_TOOL_INPUT_STRING_CHARS;
    return `${value.slice(0, MAX_TOOL_INPUT_STRING_CHARS)}…[${rest.toLocaleString("en-US")} more characters]`;
  }
  if (Array.isArray(value)) return value.map((item) => shortStrings({ value: item, shortened }));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, shortStrings({ value: item, shortened })]),
  );
}
