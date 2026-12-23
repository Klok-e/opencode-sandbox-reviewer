// cspell:words apikey pousr glpat
import type { Reviewer, ReviewOptions, ReviewRequest, ReviewVerdict } from "./reviewer.js";
import type { SenderMessages } from "./sender-messages.js";
import { isRecord } from "./shared.js";
import { mapQuestionAnswerStrings, type Transcript, type TranscriptEntry } from "./transcript.js";

/**
 * Replaces common credentials in a log line: private keys, authorization
 * headers, `--password`-style flags, `*_TOKEN=`-style assignments, URL user
 * info and well-known token formats. Best-effort, and generous: an
 * unterminated quote or key block is redacted to the end, since a log is
 * never read to decide anything. Never use it on what a reviewer judges; see
 * `redactForReview`.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /((?:Authorization|Proxy-Authorization|X-API-Key|X-Auth-Token)[:=]\s*(?:Bearer|Basic|Token|Key)?\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"\r\n]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/\b(Bearer|Basic|Token)\s+[^\s;'"\r\n]+/gi, "$1 [REDACTED]")
    .replace(
      /(--(?:password|token|api-key|secret|auth|apikey))[=\s]+(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s;&|]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /\b((?:[A-Za-z0-9_]*_)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)(?:_[A-Za-z0-9_]*)?)=(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s;&|]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(/((?:https?|ftp|ssh):\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(wellKnownTokens, "[REDACTED_TOKEN]");
}

const wellKnownTokens =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{22,}|sk-[A-Za-z0-9_-]{20,}|typesafe_[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{20,})\b/gi;

/**
 * What a credential value looks like to `redactForReview`: one long run of
 * key characters, or a JWT. Neither can hold a space, quote, `$`, backtick,
 * bracket or shell operator, nor a `.`, `/`, `~`, `:` or `@` outside a JWT,
 * so no path, host, URL or command can pass for a credential and be hidden
 * from the reviewer.
 */
const secretValue =
  "(?:[A-Za-z0-9_+=-]{16,256}|[A-Za-z0-9_-]{8,1024}\\.[A-Za-z0-9_-]{8,1024}\\.[A-Za-z0-9_-]{8,1024})";
const secretOnly = new RegExp(`^${secretValue}$`);
/** A variable that holds a credential, not one that points at it (`*_PATH`, `SSH_AUTH_SOCK`). */
const secretName = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i;
/** Not a character of a secret-shaped value, nor of a path, host or URL it could run into. */
const valueEnd = "(?![A-Za-z0-9_+=./~:@-])";
/**
 * Beyond this, a string is only checked for the configured patterns, private
 * keys and token formats, whose patterns stay cheap; the contextual ones cost
 * seconds on a few megabytes of file content.
 */
const maxContextualLength = 262_144;

/**
 * Replaces credentials in what a reviewer is shown, conservatively: only a
 * secret-shaped value (see `secretValue`) next to what names it as one or
 * matching a configured pattern, complete private key blocks, URL passwords
 * and well-known token formats. Crafted text cannot make it hide a
 * destination, a file or a command. Every quantifier is bounded, so it runs
 * in linear time.
 */
export function redactForReview(input: { text: string; patterns: RegExp[] }): string {
  let text = input.text;
  for (const pattern of input.patterns) {
    text = text.replace(pattern, (match) => (secretOnly.test(match) ? "[REDACTED]" : match));
  }
  text = text.replace(
    /-----BEGIN ([A-Z ]{0,40})PRIVATE KEY-----[A-Za-z0-9+/=\s]{1,100000}?-----END \1PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  if (text.length <= maxContextualLength) text = redactInContext(text);
  return text
    .replace(
      /((?:https?|ftp|ssh):\/\/[A-Za-z0-9._~%+-]{1,256}):[A-Za-z0-9._~%+-]{1,256}@/gi,
      "$1:[REDACTED]@",
    )
    .replace(wellKnownTokensInReview, "[REDACTED_TOKEN]");
}

/**
 * The token formats, but only as a whole word: never inside a path or file
 * name (`./sk-…`), where replacing it would hide what runs.
 */
const wellKnownTokensInReview = new RegExp(
  `(?<![A-Za-z0-9_./~-])(?:${wellKnownTokens.source
    .replaceAll("\\b", "")
    .replaceAll(/\{(\d+),\}/g, "{$1,1024}")})${valueEnd}`,
  "g",
);

/** How often each identifier occurs in `text`, counted in one pass. */
function identifierCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [word] of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

/** Secret-shaped values after a header, a flag or a variable that names them as credentials. */
function redactInContext(text: string): string {
  let counts: Map<string, number> | undefined;
  return text
    .replace(
      new RegExp(
        `\\b((?:(?:Proxy-)?Authorization|X-API-Key|X-Auth-Token):[ \\t]{0,8}(?:(?:Bearer|Basic|Token)[ \\t]{1,8})?|Bearer[ \\t]{1,8})${secretValue}${valueEnd}`,
        "gi",
      ),
      "$1[REDACTED]",
    )
    .replace(
      new RegExp(
        `(--(?:password|token|api-key|secret|apikey)(?:=|[ \\t]{1,8}))(["']?)${secretValue}\\2${valueEnd}`,
        "gi",
      ),
      "$1$2[REDACTED]$2",
    )
    .replace(
      new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]{0,63})=(["']?)${secretValue}\\2${valueEnd}`, "g"),
      (match, name: string, quote: string) =>
        // A variable the same text names again (`$NAME`, `printenv NAME`)
        // may decide what runs, so its value stays visible.
        secretName.test(name) && (counts ??= identifierCounts(text)).get(name) === 1
          ? `${name}=${quote}[REDACTED]${quote}`
          : match,
    );
}

/**
 * Hands the reviewer a copy of the operation, the user's intent and the
 * transcripts with credentials replaced, so they never reach a model
 * provider. The original objects are never changed: they are the live tool
 * input OpenCode runs.
 */
export class RedactingReviewer implements Reviewer {
  readonly #reviewer: Reviewer;
  readonly #redact: (text: string) => string;
  readonly #redactReason: (text: string) => string;

  constructor(input: { reviewer: Reviewer; patterns: RegExp[] }) {
    this.#reviewer = input.reviewer;
    this.#redact = (text) => redactForReview({ text, patterns: input.patterns });
    // The reason is output, never judged, so the generous log rules apply on
    // top: a key block cut at the 300-character limit, a short or quoted value.
    this.#redactReason = (text) => redactSecrets(this.#redact(text));
  }

  async review(input: ReviewRequest, options?: ReviewOptions): Promise<ReviewVerdict> {
    const verdict = await this.#reviewer.review(
      {
        ...input,
        resource: redactedCopy({ value: input.resource, redact: this.#redact }),
        ...(input.userIntent === undefined ? {} : { userIntent: this.#redact(input.userIntent) }),
        ...(input.senderMessages === undefined
          ? {}
          : {
              senderMessages: redactedCopy({
                value: input.senderMessages,
                redact: this.#redact,
              }) as SenderMessages,
            }),
        ...(input.transcript === undefined
          ? {}
          : {
              transcript: redactedTranscript({
                transcript: input.transcript,
                redact: this.#redact,
              }),
            }),
        ...(input.agentTranscript === undefined
          ? {}
          : {
              agentTranscript: redactedTranscript({
                transcript: input.agentTranscript,
                redact: this.#redact,
              }),
            }),
      },
      options,
    );
    // The reason reaches the agent (a tool error) and the audit log; a reviewer
    // that read a credential must not hand it on there.
    return { ...verdict, reason: this.#redactReason(verdict.reason) };
  }
}

function redactedTranscript(input: {
  transcript: Transcript;
  redact: (text: string) => string;
}): Transcript {
  const { redact } = input;
  return {
    ...input.transcript,
    entries: input.transcript.entries.map((entry): TranscriptEntry => {
      switch (entry.kind) {
        case "tool-call":
          return { ...entry, input: redactedCopy({ value: entry.input, redact }) };
        case "tool-result":
          return { ...entry, output: redact(entry.output) };
        case "user":
          return {
            ...entry,
            // A question answer is JSON-encoded: redact each answer before the
            // encoding escapes the newlines and quotes the rules look for.
            text:
              (entry.source === "question-answer"
                ? mapQuestionAnswerStrings({ text: entry.text, map: redact })
                : undefined) ?? redact(entry.text),
          };
        case "omitted":
          return entry;
        default:
          return { ...entry, text: redact(entry.text) };
      }
    }),
  };
}

/**
 * A deep copy of plain JSON-like data with every string redacted, and a
 * secret-shaped string under a key that names a credential (`apiKey`,
 * `client_secret`) replaced whole. Anything else (a Date, a Buffer) is passed
 * as it is; tool input is parsed JSON.
 */
function redactedCopy(input: {
  value: unknown;
  redact: (text: string) => string;
  key?: string;
}): unknown {
  const { value, redact } = input;
  if (typeof value === "string") {
    return input.key !== undefined && secretKey(input.key) && secretOnly.test(value)
      ? "[REDACTED]"
      : redact(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactedCopy({ value: item, redact }));
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactedCopy({ value: item, redact, key })]),
  );
}

/** `apiKey` and `api-key` read as `api_Key` and `api_key`. */
function secretKey(key: string): boolean {
  return secretName.test(key.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2").replaceAll("-", "_"));
}
