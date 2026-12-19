import { isRecord, withTimeout } from "./shared.js";

export const HISTORY_TIMEOUT_MS = 1_000;

/** Codex Guardian's synchronous transcript limits, with a token counted as four characters. */
export const TRANSCRIPT_LIMITS = {
  /** User turns and assistant text together, by the length of their JSON; user turns are kept first. */
  messageChars: 80_000,
  /** One user, delegated-task or assistant text. */
  messageEntryChars: 20_000,
  /** Tool calls and tool results together, by the length of their JSON. */
  toolChars: 40_000,
  /** One tool result, or one string of a tool call's input. */
  toolStringChars: 4_000,
  /** Entries other than user turns. */
  nonUserEntries: 40,
  /** The newest tool entries, considered before any other entry but user turns. */
  recentToolEntries: 5,
} as const;

/**
 * One entry of a session's history. `question-answer`: a user answer from a
 * completed question tool call. `delegated-task`: a prompt of a subagent
 * session, written by the parent agent. `agent-message`: a message another
 * session's agent sent. `omitted`: where entries were left out.
 */
export type TranscriptEntry =
  | { kind: "user"; text: string; source?: "question-answer" }
  | { kind: "delegated-task"; text: string }
  | { kind: "agent-message"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool-call"; tool: string; status: string; input: unknown }
  | { kind: "tool-result"; tool: string; status: string; output: string }
  | { kind: "omitted" };

export type Transcript = {
  /** Oldest first. */
  entries: TranscriptEntry[];
  /** Evidence of omission or cut text, not a guarantee of completeness when false. */
  incomplete: boolean;
};

/** A prompt captured by the prompt hook, which may not have reached the history yet. */
export type LivePrompt = { id: string; text: string };

/** A tool call in a session's history: the message holding it and its call ID. */
export type CallReference = { messageID: string; id: string };

/**
 * The metadata of a message or prompt that an agent sent with OpenCode's
 * session tools, which deliver it as a user message. They name the sending
 * session in it: `{ sessionOrigin: { sessionID } }`.
 */
export function sessionOrigin(metadata: unknown): { sessionID: string | undefined } | undefined {
  if (!isRecord(metadata) || metadata.sessionOrigin === undefined) return undefined;
  const origin = metadata.sessionOrigin;
  const sessionID = isRecord(origin) ? origin.sessionID : undefined;
  return { sessionID: typeof sessionID === "string" ? sessionID : undefined };
}

function isTool(entry: TranscriptEntry): boolean {
  return entry.kind === "tool-call" || entry.kind === "tool-result";
}

/**
 * The entries `kept` selects, with one `omitted` entry wherever others were
 * left out, so two entries that were not adjacent never read as adjacent: a
 * user turn could otherwise read as the reply to older assistant text.
 * Existing `omitted` entries merge into the gaps.
 */
export function withOmissions(input: {
  entries: TranscriptEntry[];
  kept: (entry: TranscriptEntry, index: number) => boolean;
}): TranscriptEntry[] {
  const result: TranscriptEntry[] = [];
  let gap = false;
  input.entries.forEach((entry, index) => {
    if (entry.kind === "omitted" || !input.kept(entry, index)) {
      gap = true;
      return;
    }
    if (gap) result.push({ kind: "omitted" });
    gap = false;
    result.push(entry);
  });
  if (gap) result.push({ kind: "omitted" });
  return result;
}

/**
 * The entries the budgets keep: every user turn, newest first, within the
 * message budget; then the newest tool entries; then the other entries newest
 * first, each kept when it fits its budget. Sizes are of `entries` as given.
 */
function selectedEntries(entries: TranscriptEntry[]): Set<number> {
  const sizes = entries.map((entry) => JSON.stringify(entry).length);
  const kept = new Set<number>();
  let messageChars = 0;
  let toolChars = 0;
  let nonUserEntries = 0;
  const newestFirst = entries
    .map((_, index) => index)
    .filter((index) => (entries[index] as TranscriptEntry).kind !== "omitted")
    .toReversed();
  for (const index of newestFirst) {
    if ((entries[index] as TranscriptEntry).kind !== "user") continue;
    const size = sizes[index] as number;
    if (messageChars + size > TRANSCRIPT_LIMITS.messageChars) break;
    kept.add(index);
    messageChars += size;
  }
  const consider = (index: number) => {
    if (kept.has(index) || nonUserEntries === TRANSCRIPT_LIMITS.nonUserEntries) return;
    const size = sizes[index] as number;
    if (isTool(entries[index] as TranscriptEntry)) {
      if (toolChars + size > TRANSCRIPT_LIMITS.toolChars) return;
      toolChars += size;
    } else {
      if (messageChars + size > TRANSCRIPT_LIMITS.messageChars) return;
      messageChars += size;
    }
    kept.add(index);
    nonUserEntries += 1;
  };
  newestFirst
    .filter((index) => isTool(entries[index] as TranscriptEntry))
    .slice(0, TRANSCRIPT_LIMITS.recentToolEntries)
    .forEach(consider);
  newestFirst.forEach(consider);
  return kept;
}

function realEntries(entries: TranscriptEntry[]): number {
  return entries.filter((entry) => entry.kind !== "omitted").length;
}

/**
 * Long text cut to fit its entry, then the entries the budgets keep, in
 * order. Applying it again changes nothing.
 */
export function boundedTranscript(transcript: Transcript): Transcript {
  const cut = { value: false };
  const entries = transcript.entries.map((entry) => shortEntry({ entry, cut }));
  const kept = selectedEntries(entries);
  return {
    entries: withOmissions({ entries, kept: (_, index) => kept.has(index) }),
    incomplete: transcript.incomplete || cut.value || kept.size !== realEntries(entries),
  };
}

/**
 * Room left around each cut of the history, so a credential that crosses
 * where `boundedTranscript` later cuts is still whole when it is redacted.
 */
const REDACTION_MARGIN_CHARS = 4_000;

/**
 * A session's history as a transcript: the entries `boundedTranscript` keeps,
 * with their text cut only to {@link REDACTION_MARGIN_CHARS} beyond its
 * limits, since redaction runs between the two. A live prompt missing from
 * the history is placed by its message ID, which orders messages by creation.
 */
export function transcriptFromMessages(input: HistoryInput): Transcript {
  const { entries, incomplete } = entriesFromMessages(input);
  const cut = { value: false };
  const loose = entries.map((entry) =>
    shortEntry({ entry, cut, extra: 2 * REDACTION_MARGIN_CHARS }),
  );
  const kept = selectedEntries(loose.map((entry) => shortEntry({ entry, cut: { value: false } })));
  return {
    entries: withOmissions({ entries: loose, kept: (_, index) => kept.has(index) }),
    incomplete: incomplete || cut.value || kept.size !== loose.length,
  };
}

type HistoryInput = {
  messages: unknown;
  sessionID: string;
  /** A subagent's history, whose prompts the parent agent wrote. */
  delegated?: boolean;
  live?: LivePrompt;
  /** The call under review, which the request itself describes. */
  reviewedCall?: CallReference;
};

/** Every entry of a session's history, whole. */
export function entriesFromMessages(input: HistoryInput): Transcript {
  const entries: TranscriptEntry[] = [];
  let incomplete = false;
  for (const message of withLivePrompt({
    messages: historyMessages(input.messages),
    live: input.live,
  })) {
    if (!isRecord(message)) continue;
    if (message.sessionID !== undefined && message.sessionID !== input.sessionID) continue;
    // Checked before exclusion: a compaction summary is an excluded message.
    if (hasCompaction({ message, parts: message.content })) {
      incomplete = true;
      continue;
    }
    if (excludedMessage(message)) continue;
    if (message.type === "user") {
      const text = typeof message.text === "string" ? message.text : "";
      entries.push({ kind: promptKind({ message, delegated: input.delegated }), text });
      continue;
    }
    if (message.type !== "assistant") continue;
    const omitted = assistantEntries({
      message,
      entries,
      ...(input.reviewedCall === undefined ? {} : { reviewedCall: input.reviewedCall }),
    });
    incomplete ||= omitted;
  }
  return { entries, incomplete };
}

function promptKind(input: {
  message: Record<string, unknown>;
  delegated: boolean | undefined;
}): "agent-message" | "delegated-task" | "user" {
  if (sessionOrigin(input.message.metadata) !== undefined) return "agent-message";
  return input.delegated ? "delegated-task" : "user";
}

/**
 * Appends an assistant message's text and tool calls in order, consecutive
 * text parts as one entry. Returns whether a question answer was left out.
 */
function assistantEntries(input: {
  message: Record<string, unknown>;
  entries: TranscriptEntry[];
  reviewedCall?: CallReference;
}): boolean {
  const { message, entries, reviewedCall } = input;
  if (!Array.isArray(message.content)) return false;
  let incomplete = false;
  const said: string[] = [];
  const flush = () => {
    const text = said.join("\n");
    said.length = 0;
    if (text.trim()) entries.push({ kind: "assistant", text });
  };
  for (const part of message.content) {
    if (!isRecord(part)) continue;
    if (part.type === "text") {
      if (typeof part.text === "string" && !part.synthetic && !part.ignored) said.push(part.text);
      continue;
    }
    if (part.type !== "tool") continue;
    if (
      reviewedCall !== undefined &&
      message.id === reviewedCall.messageID &&
      part.id === reviewedCall.id
    ) {
      continue;
    }
    flush();
    const omitted = toolEntries({ part, entries });
    incomplete ||= omitted;
  }
  flush();
  return incomplete;
}

/**
 * Appends a tool call and its result. An answered question call is replaced
 * by the user's answers, which hold its questions; an unanswered one stays a
 * call, so a later typed reply never reads as answering the text before it.
 * Returns whether an answer was left out.
 */
function toolEntries(input: {
  part: Record<string, unknown>;
  entries: TranscriptEntry[];
}): boolean {
  const { part, entries } = input;
  const state = part.state;
  if (typeof part.name !== "string" || !isRecord(state) || typeof state.status !== "string") {
    return false;
  }
  // A streaming call's input is still partial text.
  if (!isRecord(state.input)) return false;
  const answers =
    part.name === "question" ? questionAnswers([part]) : { turns: [], incomplete: false };
  if (answers.turns.length > 0) {
    for (const text of answers.turns) {
      entries.push({ kind: "user", text, source: "question-answer" });
    }
    return answers.incomplete;
  }
  entries.push({ kind: "tool-call", tool: part.name, status: state.status, input: state.input });
  if (state.status === "completed" || state.status === "error") {
    entries.push({
      kind: "tool-result",
      tool: part.name,
      status: state.status,
      output: toolOutput(state),
    });
  }
  return answers.incomplete;
}

/** A finished call's text, files by name and its error message. */
function toolOutput(state: Record<string, unknown>): string {
  const lines: string[] = [];
  if (isRecord(state.error) && typeof state.error.message === "string") {
    lines.push(`Error: ${state.error.message}`);
  }
  if (Array.isArray(state.content)) {
    for (const item of state.content) {
      if (!isRecord(item)) continue;
      if (item.type === "text" && typeof item.text === "string") lines.push(item.text);
      if (item.type === "file") lines.push(fileLine(item));
    }
  }
  return lines.join("\n");
}

/** A file by its name, or its URI unless that holds the data itself. */
function fileLine(item: Record<string, unknown>): string {
  const name =
    typeof item.name === "string"
      ? item.name
      : typeof item.uri === "string" && !item.uri.startsWith("data:")
        ? item.uri
        : undefined;
  return ["[file", name, typeof item.mime === "string" ? item.mime : undefined]
    .filter((word) => word !== undefined)
    .join(" ")
    .concat("]");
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
  const prompt = { type: "user", id: live.id, text: live.text };
  const later = messages.findIndex(
    (message) => isRecord(message) && typeof message.id === "string" && message.id > live.id,
  );
  return later === -1
    ? [...messages, prompt]
    : [...messages.slice(0, later), prompt, ...messages.slice(later)];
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

/** The entry with its long text cut to the per-entry limits, plus `extra` characters. */
function shortEntry(input: {
  entry: TranscriptEntry;
  cut: { value: boolean };
  extra?: number;
}): TranscriptEntry {
  const { entry, cut } = input;
  const extra = input.extra ?? 0;
  switch (entry.kind) {
    case "tool-call":
      return {
        ...entry,
        input: shortStrings({
          value: entry.input,
          max: TRANSCRIPT_LIMITS.toolStringChars + extra,
          cut,
        }),
      };
    case "tool-result":
      return {
        ...entry,
        output: shortText({
          text: entry.output,
          max: TRANSCRIPT_LIMITS.toolStringChars + extra,
          cut,
        }),
      };
    case "omitted":
      return entry;
    default:
      return {
        ...entry,
        text: shortText({
          text: entry.text,
          max: TRANSCRIPT_LIMITS.messageEntryChars + extra,
          cut,
        }),
      };
  }
}

function cutMarker(omitted: number): string {
  return `…[${omitted.toLocaleString("en-US")} characters left out]…`;
}

const cutMarkerReserve = cutMarker(Number.MAX_SAFE_INTEGER).length;
const cutMarkerPattern = /…\[([\d,]+) characters left out\]…/g;

/**
 * Text cut to at most `max` characters, keeping both ends, where a request
 * and its revocation or an error tend to be. A cut private key block is left
 * out whole, in case redaction is off.
 */
function shortText(input: { text: string; max: number; cut: { value: boolean } }): string {
  const { text, max } = input;
  if (text.length <= max) return text;
  input.cut.value = true;
  if (text.includes("PRIVATE KEY-----")) {
    return `[${text.length.toLocaleString("en-US")} characters holding a private key left out]`;
  }
  const keep = max - cutMarkerReserve;
  const head = Math.ceil(keep / 2);
  const tail = text.length - (keep - head);
  const removed = text.slice(head, tail);
  // A marker of an earlier cut stands for the text that cut left out too.
  let omitted = removed.length;
  for (const match of removed.matchAll(cutMarkerPattern)) {
    omitted += Number((match[1] as string).replaceAll(",", "")) - match[0].length;
  }
  return `${text.slice(0, head)}${cutMarker(omitted)}${text.slice(tail)}`;
}

/** A copy with every string longer than `max` cut, so one large file write cannot crowd out the other calls. */
function shortStrings(input: { value: unknown; max: number; cut: { value: boolean } }): unknown {
  const { value, max, cut } = input;
  if (typeof value === "string") return shortText({ text: value, max, cut });
  if (Array.isArray(value)) return value.map((item) => shortStrings({ value: item, max, cut }));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, shortStrings({ value: item, max, cut })]),
  );
}

/** No cache: re-read the host before every review. */
export async function readTranscript(input: {
  /** The history as a transcript, with the live prompt placed in it. */
  load(live: LivePrompt | undefined): Promise<Transcript>;
  latest(): LivePrompt | undefined;
  /** A subagent's history, whose prompts the parent agent wrote. */
  delegated?: boolean;
}): Promise<{ userIntent?: string; transcript: Transcript }> {
  const latest = input.latest();
  let transcript: Transcript;
  try {
    transcript = await withTimeout({
      promise: input.load(latest),
      ms: HISTORY_TIMEOUT_MS,
      message: "Session history timed out.",
    });
  } catch {
    const kind = input.delegated ? "delegated-task" : "user";
    transcript = {
      entries: latest === undefined ? [] : [{ kind, text: latest.text }],
      incomplete: true,
    };
  }
  if (input.delegated) return { transcript };
  // userIntent is always the latest ordinary human prompt, never a question
  // created by the model or the model-authored labels the user selected.
  const userIntent =
    latest?.text ??
    transcript.entries.findLast(
      (entry): entry is Extract<TranscriptEntry, { kind: "user" }> =>
        entry.kind === "user" && entry.source === undefined,
    )?.text;
  return { userIntent, transcript };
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
