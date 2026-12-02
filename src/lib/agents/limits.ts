/**
 * Why an agent stopped, read off what it printed.
 *
 * A CLI agent that runs out of its plan, or whose sign-in has lapsed, exits
 * with a one-line reason and a nonzero code. GitHub only reports "failure";
 * the reason is in the log. This turns that log into something a card can
 * say, and, for a usage limit, the moment the agent can work again: from
 * Claude Code's own report of it, or for a CLI with none, from its words.
 *
 * No server imports: pure text in, a diagnosis out.
 */

import { readStream } from "@/lib/runner/stream";

export type Diagnosis =
  | {
      kind: "limit";
      /** When the agent can work again, or null when it did not say. */
      until: Date | null;
      message: string;
    }
  | { kind: "auth" | "credit" | "silent"; until: null; message: string };

/* ------------------------------------------------------------------------ */
/* Reading the log.                                                          */
/* ------------------------------------------------------------------------ */

// GitLab's timestamped traces add a stream tag after the time: "… 00O ", "… 01E+ ".
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(?:[0-9a-f]{2}[OE]\+?\s)?/;
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

interface Line {
  text: string;
  at: Date | null;
  /**
   * Whether the agent's own output carried this line, rather than the job
   * printing it. A loop reports itself as JSON envelopes, and what they carry
   * is what the agent read or ran; a diagnosis is read from the lines the job
   * wrote itself (see `QUOTED_CODE`).
   */
  carried?: boolean;
  /**
   * A CLI's closing report that used no tokens at all: the agent stopped
   * before it ever reached its model (see `resultReport`).
   */
  silent?: boolean;
}

function lines(log: string): Line[] {
  return log.split(/\r?\n/).map((raw) => {
    const m = TIMESTAMP.exec(raw);
    const text = (m ? raw.slice(m[0].length) : raw).replace(ANSI, "").trim();
    return { text, at: m ? new Date(m[1]!) : null };
  });
}

/**
 * What the failing step printed: the lines between its header group and
 * GitHub's last "##[error]" marker. The header echoes the step's script and
 * environment, prompt included, and ticket text must never be mistaken for
 * the agent's own words. Plain text with no markers is taken whole.
 *
 * The last marker, not the first. A loop streams its output to stderr as it
 * works and GitHub annotates each of those lines as an error, so the first
 * marker can sit in the middle of a run. Reading it as the end of the log cut
 * a real card's evidence off where the agent happened to be typing `tsc`, and
 * the card quoted that banner instead of the reason the run stopped.
 */
function stepOutput(log: string): Line[] {
  const all = lines(log);
  if (!all.some((l) => l.text.startsWith("##["))) return said(all.filter((l) => l.text));
  let end = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.text.startsWith("##[error]")) {
      end = i;
      break;
    }
  }
  if (end === -1) return [];
  let start = end;
  while (start > 0 && !all[start - 1]!.text.startsWith("##[endgroup]")) start--;
  return said(all.slice(start, end).filter((l) => l.text && !l.text.startsWith("##[")));
}

/**
 * Our own streamed envelope: a job reports itself by printing JSON lines.
 * Narrow on purpose — a provider's error body is JSON too, and Anthropic's
 * starts with `{"type":` (`{"type":"error","error":{…}}`), so only the job's
 * own event types are unwrapped, and a provider's words stay its own.
 */
const ENVELOPE = /^\{"type":"(?:run\.|ticket\.)/;

/**
 * A CLI's own closing report: one JSON object with the run's cost and usage,
 * and, when it failed, its reason in `result`. Claude Code prints it as its
 * last line. Read for that reason, so a card quotes the agent's words rather
 * than the JSON around them, and for whether any tokens were used at all.
 */
function resultReport(text: string): { text: string | null; silent: boolean } | null {
  if (!text.startsWith("{")) return null;
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch {
    return null;
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) return null;
  const r = report as Record<string, unknown>;
  if (r.type !== "result" && !("total_cost_usd" in r) && !("duration_api_ms" in r)) return null;
  const error = r.error && typeof r.error === "object" ? (r.error as Record<string, unknown>).message : r.error;
  const reason = [r.result, error].find((v): v is string => typeof v === "string" && v.trim() !== "");
  // Silent only on the report's own say-so: a CLI whose report counts tokens
  // some other way is never taken to have used none.
  const usage = (r.usage ?? {}) as Record<string, unknown>;
  const counts = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
    .map((k) => usage[k])
    .filter((n): n is number => typeof n === "number");
  const silent = r.duration_api_ms === 0 || (counts.length > 0 && counts.every((n) => n === 0));
  return { text: reason?.trim() ?? null, silent };
}

/**
 * The lines a person or a tool wrote. A loop reports itself by printing JSON
 * envelopes to stderr, and what they carry is the interesting part; one that
 * carries no line of output is dropped rather than quoted, so a card can
 * never show `{"type":"run.log",…}` where the agent's words belong.
 */
function said(lines: Line[]): Line[] {
  return lines.flatMap((line) => {
    const report = resultReport(line.text);
    if (report) {
      if (!report.text && !report.silent) return [];
      return [{ ...line, text: report.text ?? "It gave no reason.", silent: report.silent }];
    }
    if (!ENVELOPE.test(line.text)) return [line];
    try {
      const inner = (JSON.parse(line.text) as { line?: unknown }).line;
      return typeof inner === "string" && inner.trim()
        ? [{ ...line, text: inner.trim(), carried: true }]
        : [];
    } catch {
      return [];
    }
  });
}

/**
 * Our own line, not the agent's: a job prints the loop entry's reason, then
 * this. Reading it as the last word hides the reason it was printed after,
 * which is the one thing a card has to be able to say.
 */
const PLUMBING = /^The loop stopped \(exit \d+\)\.$/;

/** The job's own account of why its loop stopped. */
const STOP_REASON =
  /^(?:The agent did not converge in \d+ turns?\.|Ran out of time: |Spend ceiling reached\b|Token budget reached\b|The loop entry could not run: )/;

/**
 * The last thing the agent said before its step failed.
 *
 * The job's own reason comes first when there is one. A run stopped by a turn
 * ceiling or a budget says why, and at that moment the agent's last words are
 * whatever tool output it was reading — a `wc -l` line count, or the banner of
 * the check it was halfway through — which tells a person nothing about what
 * to do next, and is not even the thing that failed.
 */
export function lastWords(log: string): string | null {
  const spoken = stepOutput(log).filter((l) => l.text && !PLUMBING.test(l.text));
  let reason: string | null = null;
  for (let i = spoken.length - 1; i >= 0 && reason === null; i--) {
    const text = spoken[i]!.text;
    if (STOP_REASON.test(text)) reason = text;
  }
  const text = reason ?? spoken.at(-1)?.text;
  if (!text) return null;
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/**
 * What the agent said last, from the whole log: the `result` of Claude Code's
 * closing report, otherwise the last text thought a Codex or Gemini line
 * carries. Unlike `lastWords` it reads past the failing step, because an agent
 * that ended without changing a file explains itself in an earlier step.
 */
export function finalMessage(log: string): string | null {
  const all = lines(log).filter((l) => l.text);
  for (let i = all.length - 1; i >= 0; i--) {
    const text = all[i]!.text;
    if (!text.startsWith("{")) continue;
    const report = resultReport(text);
    if (report?.text) return report.text;
  }
  const thoughts = readStream(all.map((l) => l.text)).filter(
    (item) => item.kind === "thought" && item.thought === "text",
  );
  const last = thoughts.at(-1);
  return last?.kind === "thought" ? last.text : null;
}

/**
 * Claude Code's own word on its plan's limit. With `--output-format
 * stream-json` it prints a `rate_limit_event` whenever the limit's state
 * changes, read from the API's own headers:
 * `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1795998600,…}}`.
 * The last one is the state the run ended in; null when the log has none.
 */
export function reportedLimit(log: string): { limited: boolean; until: Date | null } | null {
  let found: { limited: boolean; until: Date | null } | null = null;
  for (const { text } of lines(log)) {
    if (!text.startsWith('{"type":"rate_limit_event"')) continue;
    let info: { status?: unknown; resetsAt?: unknown; isUsingOverage?: unknown } | undefined;
    try {
      info = (JSON.parse(text) as { rate_limit_info?: typeof info }).rate_limit_info;
    } catch {
      continue;
    }
    if (!info || typeof info.status !== "string") continue;
    // Past the limit on paid overage, the run carries on: not out of usage.
    const limited = info.status === "rejected" && info.isUsingOverage !== true;
    const until = typeof info.resetsAt === "number" ? new Date(info.resetsAt * 1000) : null;
    found = { limited, until: limited ? until : null };
  }
  return found;
}

/* ------------------------------------------------------------------------ */
/* When a CLI with no report of its own says it can work again.              */
/* ------------------------------------------------------------------------ */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Codex's "try again at 3:15 PM" or "try again at Oct 2nd, 2026 5:00 PM": the
 * next time that clock time comes round. Codex prints the runner's local
 * time, and hosted runners keep UTC.
 */
function nextClockTime(text: string, now: Date): Date | null {
  const m =
    /try again at\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4})\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (!m) return null;
  const [, mon, day, year, hour, minute, meridiem] = m;
  if (Number(hour) > 12) return null;
  const h = (Number(hour) % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  const mi = Number(minute ?? 0);
  if (mon && day) {
    const mo = MONTHS.indexOf(mon.toLowerCase());
    if (mo === -1) return null;
    let y = year ? Number(year) : now.getUTCFullYear();
    // "Jan 2" read in late December is next year's.
    if (!year && Date.UTC(y, mo, Number(day), h, mi) < now.getTime() - 86_400_000) y += 1;
    return new Date(Date.UTC(y, mo, Number(day), h, mi));
  }
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, mi);
  return new Date(at > now.getTime() ? at : at + 86_400_000);
}

/** "try again in 4 days 3 hours 20 minutes", "retry in 23.4s". */
function afterDuration(text: string, now: Date): Date | null {
  const m = /(?:try again|retry)\s+in\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (!m) return null;
  let ms = 0;
  for (const [, n, unit] of m[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const u = unit!.toLowerCase();
    const value = Number(n);
    if (/^(d|days?)$/.test(u)) ms += value * 86_400_000;
    else if (/^(h|hrs?|hours?)$/.test(u)) ms += value * 3_600_000;
    else if (/^(m|mins?|minutes?)$/.test(u)) ms += value * 60_000;
    else if (/^(s|secs?|seconds?)$/.test(u)) ms += value * 1_000;
  }
  return ms > 0 ? new Date(now.getTime() + ms) : null;
}

/* ------------------------------------------------------------------------ */
/* What the line means.                                                      */
/* ------------------------------------------------------------------------ */

/**
 * A usage limit, for an agent that does not report its own (Codex, Gemini
 * CLI, an API key on Formic's loop): only the words a provider refuses with.
 * Codex says "You've hit your usage limit … try again at 3:15 PM"; Gemini
 * says "Quota exceeded" or RESOURCE_EXHAUSTED; an API says 429.
 *
 * A mention is not a refusal. A run prints the project's own tests and
 * tickets, so the bare words "usage limit" or "rate limit" never count, and
 * a status code counts only where the log says it is one ("status code
 * 429", `{"code": 429}`): a line count prints "429 src/lib/db/…".
 */
const LIMIT =
  /(hit your (?:usage |rate )?limit|rate[ _-]?limit(?:ed)?[ _-]?(?:error|reached|exceeded)|quota exceeded|insufficient[_ ]quota|exhausted your (?:daily )?quota|resource_exhausted|too many requests|(?:http|status|status_?code|error|response|code)\W{0,6}429\b)/i;
/**
 * A balance problem, narrowly read. A quota is an allowance, not a balance,
 * so `insufficient_quota` belongs to LIMIT: proxies report a spent usage
 * window with those exact words, and calling that "out of credit" sends a
 * person to top up an account that is already paid for. The bare word
 * `billing` and the digits `402` are not signals either — both turn up in
 * ordinary log output (a step can print "402 passing") — so only phrases a
 * provider uses about money are matched here. The HTTP status code is the
 * real signal, and it is read first where there is one.
 */
const CREDIT =
  /(credit balance is too low|insufficient (?:credit|credits|balance|funds)|out of credits?|payment required|purchase credits|add (?:a )?payment|no credits? (?:left|remaining))/i;
const AUTH =
  /(invalid api key|invalid (?:x-api-key|bearer token)|authentication[_ ]error|oauth token (?:has )?expired|token (?:has )?expired|please run \/login|not logged in|unauthori[sz]ed|api key not valid|permission denied|invalid_grant|(?:http|status|status_?code|error|response|code)\W{0,6}401\b)/i;

/**
 * A line of someone's own code, quoted back into the log.
 *
 * A run reads the repository it is working on, and Formic's own suite is full
 * of the very phrases a card looks for. `blockedReason: "Claude Code hit its
 * usage limit.",` is a fixture in `src/lib/agents/card-actions.test.ts`, and
 * an agent that opens that file — as one did in run 36642551420, three turns
 * into the scope-request ticket — puts a refusal in the log that no provider
 * ever gave. The card then told the person their plan was spent, and hid the
 * truth, which was in the log all along and was nobody's fault:
 * `ClinePass error 500: {"error":"empty response content","success":false}`.
 *
 * So a verdict is only read from a line that reads like someone speaking:
 * never from a `path:line:` search hit, a line of source, a statement, or a
 * patch — the shapes a run's own reading of this repository comes out in. A
 * provider that ever speaks in one of those shapes loses its countdown, not
 * its honesty: the line is still what the card's last words quote.
 */
const QUOTED_CODE = new RegExp(
  [
    // A search hit: `src/lib/runner/runner.test.ts:620:      note: "…"`
    "^[^\\s:]+\\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|php|cs|sql|sh|ya?ml|json|md|txt):\\d+:",
    // A line of source, like the fixture itself: `      blockedReason: "…",`
    "^\\s*[A-Za-z_$][\\w$.]*\\s*:\\s*[\"'`]",
    // A statement: `expect(after.blockedReason).toContain("… usage limit")`.
    "^\\s*(?:expect|assert|it|describe|const|let|var|function|class|return|import|export|await|async)\\b",
    // A patch line — or a bullet: someone writing about it, not saying it.
    "^[+-]",
  ].join("|"),
);

/** How a person fixes a rejected sign-in for each CLI. */
function signInHelp(label: string): string {
  if (/claude/i.test(label)) return "Run `claude setup-token`, then paste the new token into the agent.";
  if (/codex/i.test(label)) return "Sign in to Codex again, then paste the new auth.json or key into the agent.";
  return "Paste a new key into the agent.";
}

/** "6:30 PM UTC", as a stored message says it. The board counts down live. */
export function formatReset(at: Date): string {
  return `${new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at)} UTC`;
}

/** "Claude Code hit its usage limit: …", with when it can work again if known. */
function limitMessage(label: string, quoted: string, until: Date | null): string {
  const said = quoted ? `: ${quoted}` : ".";
  return until
    ? `${label} hit its usage limit${said} It can work again at ${formatReset(until)}. Move the card back then, or switch this column to an agent on another account.`
    : `${label} hit its usage limit${said} Try again later, or switch this column to an agent on another account.`;
}

/**
 * What an agent's failure means, from the text it printed.
 *
 * `label` names the agent ("Claude Code"). `reportsLimits` is for an agent
 * that reports its own limit (see `reportedLimit`): then only that report
 * counts, and no line of text can mark it out of usage. `now` is only a
 * fallback: a line with a timestamp is read against its own time.
 *
 * Only the lines the job wrote itself are read. The agent's own output — what
 * it read, ran and printed — is passed over: a run working on this repository
 * has Formic's own tests and fixtures in front of it, and those quote the
 * words a plan running out is reported with (see `QUOTED_CODE`).
 */
export function diagnose(
  text: string,
  label: string,
  { reportsLimits = false, now = new Date() }: { reportsLimits?: boolean; now?: Date } = {},
): Diagnosis | null {
  if (reportsLimits) {
    const reported = reportedLimit(text);
    if (reported?.limited) {
      const last = lastWords(text);
      return { kind: "limit", until: reported.until, message: limitMessage(label, last ? `"${last}"` : "", reported.until) };
    }
  }
  const all = stepOutput(text);
  // The job's own words sit at the end; read from there.
  for (let i = all.length - 1; i >= 0; i--) {
    const { text: line, at, carried } = all[i]!;
    if (carried || QUOTED_CODE.test(line)) continue;
    const quoted = `"${line.length > 200 ? `${line.slice(0, 200)}…` : line}"`;

    if (CREDIT.test(line)) {
      return {
        kind: "credit",
        until: null,
        message: `${label} is out of credit: ${quoted} Top the account up, or switch this column to an agent on another account.`,
      };
    }
    if (!reportsLimits && LIMIT.test(line)) {
      const until = nextClockTime(line, at ?? now) ?? afterDuration(line, at ?? now);
      return { kind: "limit", until, message: limitMessage(label, quoted, until) };
    }
    if (AUTH.test(line)) {
      return {
        kind: "auth",
        until: null,
        message: `${label} rejected its sign-in: ${quoted} ${signInHelp(label)}`,
      };
    }
    if (all[i]!.silent) {
      return {
        kind: "silent",
        until: null,
        message: `${label} stopped before it reached its model: it used no tokens at all, and said ${quoted} That almost always means its API key or sign-in is missing or wrong. ${signInHelp(label)}`,
      };
    }
  }
  return null;
}

/**
 * A gateway's own words for an answer that never came back. ClinePass sends
 * `{"error":"empty response content","success":false}` when the model behind
 * it returned nothing at all, which is its roof and not the request. A body
 * that will not parse is the same answer wearing a 200 — an HTML error page
 * from something sitting in front of the model, or nothing at all.
 */
const EMPTY_ANSWER =
  /(empty response|empty completion|no response content|no content in response|returned no (?:answer|content)|upstream (?:error|failure|timeout)|overloaded|not json)/i;

/**
 * Whether a provider's refusal says nothing about the request, so the same
 * request is worth making again.
 *
 * Cline's gateway answers a model that came back empty with a 500 and
 * `{"error":"empty response content","success":false}`; that killed a
 * thirty-minute run on its third turn, and the card then said it needed a
 * person, when the request had been fine and the answer had simply not
 * arrived. Anything under the provider's own roof is that same shape of
 * failure, so every 5xx counts, and so does a fetch that never reached it at
 * all — `status === null`. A gateway's words for an empty answer count too:
 * it does not always wear a 5xx. So does a body that will not parse, which is
 * how a gateway in front of the model usually reports the same thing.
 *
 * Three things are deliberately not here, however temporary they look. A
 * rate limit is answered with the window it resets in, and the card turns
 * that into a time a person can act on. A rejected key and an account out of
 * credit are about the credential: the same request cannot change either. And
 * a 4xx is the provider saying the request itself is wrong, which asking
 * again only repeats.
 */
export function isTransientProviderError(input: { status: number | null; message: string }): boolean {
  if (input.status === null) return true;
  if (input.status >= 500) return true;
  return EMPTY_ANSWER.test(input.message);
}

/**
 * What an API provider's error means. `retryAfter` is the response's
 * Retry-After header, in seconds or as a date.
 */
export function describeProviderError(input: {
  label: string;
  status: number | null;
  message: string;
  retryAfter?: string | null;
  now?: Date;
}): string {
  const { label, status, message } = input;
  const now = input.now ?? new Date();
  const detail = message.replace(/\s+/g, " ").trim().slice(0, 300);
  // The status code and the provider's own words both go into every message.
  // The code is the only piece of evidence a person can hand to a provider,
  // and the words are how a wrong guess here gets caught: a proxy that says
  // "insufficient_quota" about a usage window, or a body that mentions
  // billing for some unrelated reason, is visible instead of hidden behind
  // our own sentence about it.
  const code = status === null ? "" : ` (HTTP ${status})`;
  const said = detail ? ` ${label} said: "${detail}"` : "";

  if (status === 401 || status === 403 || AUTH.test(detail)) {
    return `${label} rejected the API key${code}. Edit the agent and paste a valid one.${said}`;
  }
  if (status === 402 || CREDIT.test(detail)) {
    return `${label} is out of credit${code}. Top the account up, or switch this column to an agent on another account.${said}`;
  }
  if (status === 429 || LIMIT.test(detail)) {
    const wait = retryAfterDate(input.retryAfter ?? null, now);
    return wait
      ? `${label} is rate limiting this key${code} until ${formatReset(wait)}. Move the card back after that.${said}`
      : `${label} is rate limiting this key${code}. Wait a minute, then move the card back to retry.${said}`;
  }
  if (status === 529 || status === 503 || /overloaded/i.test(detail)) {
    return `${label} is overloaded right now${code}. Move the card back in a few minutes to retry.${said}`;
  }
  // A 5xx that is none of the above is the provider's own roof falling in: the
  // request was fine and the answer never arrived. Cline's gateway reports an
  // empty answer from the model behind it exactly this way. Saying "needs you"
  // about it sends a person looking for a fault in their ticket that is not
  // there, so this one says whose side it is on.
  if (status !== null && status >= 500) {
    return `${label} had a server error${code}. That is ${label}'s side, not the ticket's: move the card back in a minute to retry.${said}`;
  }
  if (status === null) return `Could not reach ${label}${detail ? `: ${detail}` : "."}`;
  return `${label} error ${status}${detail ? `: ${detail}` : ""}`;
}

function retryAfterDate(value: string | null, now: Date): Date | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return new Date(now.getTime() + seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at);
}
