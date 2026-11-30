import { describe, expect, it } from "vitest";

import { describeProviderError, diagnose, finalMessage, isTransientProviderError, lastWords, reportedLimit } from "./limits";

/** A failed "Run the agent" step as GitHub logs it. */
function stepLog(output: string, prompt = "Turn these into tickets."): string {
  return [
    "2026-09-23T15:40:38.4614765Z ##[group]Run set -euo pipefail",
    "2026-09-23T15:40:38.4615170Z \u001b[36;1mset -euo pipefail\u001b[0m",
    `2026-09-23T15:40:38.4716567Z   PROMPT: ${prompt}`,
    "2026-09-23T15:40:38.4744084Z ##[endgroup]",
    `2026-09-23T15:41:32.5220071Z ${output}`,
    "2026-09-23T15:41:32.7166259Z ##[error]Process completed with exit code 1.",
    "2026-09-23T15:41:32.7316154Z Post job cleanup.",
    "2026-09-23T15:41:32.9399180Z Cleaning up orphan processes",
  ].join("\n");
}

/** Claude Code's stream-json as the job logs it: its rate_limit_event, then its closing report. */
function claudeLog(status: string, resetsAt: number, result: string): string {
  const event = { type: "rate_limit_event", rate_limit_info: { status, resetsAt, rateLimitType: "five_hour", isUsingOverage: false }, uuid: "u", session_id: "s" };
  const report = { type: "result", subtype: "success", is_error: true, duration_api_ms: 120, result, session_id: "s" };
  return stepLog(`${JSON.stringify(event)}\n2026-09-23T15:41:32.6000000Z ${JSON.stringify(report)}`);
}

describe("reportedLimit", () => {
  it("takes the last event: a later allowed one lifts an earlier rejection", () => {
    const rejected = claudeLog("rejected", 1790188200, "x");
    expect(reportedLimit(rejected)).toEqual({ limited: true, until: new Date(1790188200 * 1000) });
    expect(reportedLimit(`${rejected}\n${claudeLog("allowed", 1790188200, "x")}`)).toEqual({ limited: false, until: null });
  });

  it("reads the event from a GitLab trace, timestamped and coloured", () => {
    const event = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1790188200 }, uuid: "u", session_id: "s" });
    expect(reportedLimit(`2026-09-23T15:41:32.522007Z 00O \u001b[0K${event}`)?.limited).toBe(true);
    expect(reportedLimit(`\u001b[0K${event}`)?.limited).toBe(true);
  });

  it("does not count a rejection carried by paid overage", () => {
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", isUsingOverage: true }, uuid: "u", session_id: "s" });
    expect(reportedLimit(line)).toEqual({ limited: false, until: null });
  });

  it("reads nothing from a log without one, or from the event quoted inside the agent's output", () => {
    expect(reportedLimit(stepLog("You've hit your session limit"))).toBeNull();
    const quoted = JSON.stringify({ type: "user", message: { content: '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected"}}' } });
    expect(reportedLimit(stepLog(quoted))).toBeNull();
  });
});

describe("diagnose", () => {
  it("marks Claude Code out of usage only on its own rate_limit_event, until its reset", () => {
    const log = claudeLog("rejected", 1790188200, "You've hit your session limit · resets 6:30pm (UTC)");
    const d = diagnose(log, "Claude Code", { reportsLimits: true });
    expect(d?.kind).toBe("limit");
    expect(d?.until?.toISOString()).toBe("2026-09-23T18:30:00.000Z");
    expect(d?.message).toContain("Claude Code hit its usage limit");
    expect(d?.message).toContain("6:30 PM UTC");
  });

  it("does not take a limit line from Claude Code without the event saying so", () => {
    // Its stream said the plan was fine; the words are a fixture it printed, or a ticket's.
    const allowed = claudeLog("allowed", 1790188200, "You've hit your session limit · resets 6:30pm (UTC)");
    expect(diagnose(allowed, "Claude Code", { reportsLimits: true })).toBeNull();
    const none = stepLog("You've hit your usage limit · resets 6:30pm (UTC)");
    expect(diagnose(none, "Claude Code", { reportsLimits: true })).toBeNull();
  });

  it("still reads a rejected sign-in from Claude Code's text", () => {
    expect(diagnose(stepLog("Invalid API key · Please run /login"), "Claude Code", { reportsLimits: true })?.kind).toBe("auth");
  });

  it("reads a Codex limit given as a clock time, rolling a past one to tomorrow", () => {
    const log = stepLog("You’ve hit your usage limit. Upgrade to Pro, or try again at 3:15 PM.");
    expect(diagnose(log, "Codex")?.until?.toISOString()).toBe("2026-09-24T15:15:00.000Z");
  });

  it("reads a Codex limit given with a date", () => {
    const log = stepLog("You've hit your usage limit. Try again at Oct 2nd, 2026 5:00 PM.");
    expect(diagnose(log, "Codex")?.until?.toISOString()).toBe("2026-10-02T17:00:00.000Z");
  });

  it("does not read a mention of a usage limit as one", () => {
    expect(diagnose(stepLog("Fixed: the card now says when the usage limit resets"), "Codex")).toBeNull();
  });

  it("reads a Codex limit given as a duration", () => {
    const log = stepLog("You've hit your usage limit. Try again in 2 hours 5 minutes.");
    expect(diagnose(log, "Codex")?.until?.toISOString()).toBe("2026-09-23T17:46:32.522Z");
  });

  it("says so when a limit has no reset time", () => {
    const d = diagnose(stepLog("Quota exceeded for quota metric 'Gemini requests per day'"), "Gemini CLI");
    expect(d).toMatchObject({ kind: "limit", until: null });
    expect(d?.message).toContain("Try again later");
  });

  it("tells a rejected sign-in apart, with how to fix it", () => {
    const d = diagnose(stepLog("Invalid API key · Please run /login"), "Claude Code");
    expect(d?.kind).toBe("auth");
    expect(d?.message).toContain("claude setup-token");
  });

  it("reads the reason inside Claude Code's closing JSON report", () => {
    const report = JSON.stringify({
      type: "result",
      is_error: true,
      duration_api_ms: 0,
      result: "Invalid API key · Please run /login",
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    const d = diagnose(stepLog(report), "Claude Code");
    expect(d?.kind).toBe("auth");
    expect(d?.message).toContain('"Invalid API key · Please run /login"');
    expect(d?.message).not.toContain("total_cost_usd");
  });

  it("says an agent that used no tokens never reached its model", () => {
    const report = JSON.stringify({
      duration_api_ms: 0,
      stop_reason: "stop_sequence",
      session_id: "c2ff4a0c",
      total_cost_usd: 0,
      usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
    });
    const d = diagnose(stepLog(report), "Claude Code");
    expect(d?.kind).toBe("silent");
    expect(d?.message).toContain("Claude Code stopped before it reached its model");
    expect(d?.message).toContain("API key or sign-in");
    expect(d?.message).not.toContain("stop_sequence");
  });

  it("leaves a report that used tokens to the agent's own words", () => {
    const report = JSON.stringify({ type: "result", total_cost_usd: 0.4, usage: { input_tokens: 900, output_tokens: 80 } });
    expect(diagnose(stepLog(report), "Claude Code")).toBeNull();
  });

  it("tells an account out of credit apart", () => {
    const d = diagnose(stepLog("Credit balance is too low"), "Claude Code");
    expect(d?.kind).toBe("credit");
  });

  it("reads insufficient_quota as a used-up allowance, not a balance", () => {
    const d = diagnose(stepLog("Error: insufficient_quota"), "Claude Code");
    expect(d?.kind).toBe("limit");
  });

  it("does not read the word billing, or a stray 402, as a balance problem", () => {
    expect(diagnose(stepLog("Error: could not parse billing config"), "Claude Code")).toBeNull();
    expect(diagnose(stepLog("402 passing tests"), "Claude Code")).toBeNull();
  });

  it("does not read a line count, or a file number, as a status code", () => {
    // A real loop run: the agent's own `wc -l` came out in the log, and the
    // run's ending was the turn ceiling, not the plan running out.
    const log = stepLog(
      "429 src/lib/db/repository-contract.test.ts\n401 src/lib/db/repository.ts\nThe agent did not converge in 40 turns. This needs a human.",
    );
    expect(diagnose(log, "ClinePass")).toBeNull();
  });

  it("still reads a status code where the log says it is one", () => {
    expect(diagnose(stepLog("Request failed: status code 429"), "ClinePass")?.kind).toBe("limit");
    expect(diagnose(stepLog('{"error":{"code":429}}'), "ClinePass")?.kind).toBe("limit");
    expect(diagnose(stepLog("error 401 from the gateway"), "ClinePass")?.kind).toBe("auth");
  });

  it("does not read the line count inside a streamed envelope as a status code", () => {
    // The same run as above, as the job actually reported it: every line is an
    // envelope, and the number is still the agent's own `wc -l` output.
    const log = stepLog(
      '{"type":"run.log","runId":"r","stream":"stdout","line":"429 src/lib/db/repository-contract.test.ts"}',
    );
    expect(diagnose(log, "ClinePass")).toBeNull();
  });

  it("does not read the agent's own reading of this repository as a refusal", () => {
    // Run 36642551420: an agent three turns into the scope-request ticket read
    // Formic's own `card-actions.test.ts`, whose fixture quotes this very
    // phrase, and the card told the person their plan was spent. The run had
    // died on Cline's gateway, and the log's own last line said so.
    const read = JSON.stringify({
      type: "run.log",
      runId: "r",
      stream: "stdout",
      line: '      blockedReason: "Claude Code hit its usage limit.",',
    });
    const log = stepLog(
      [
        read,
        'ClinePass error 500: {"error":"empty response content","success":false}',
        "The loop stopped (exit 1).",
      ].join("\n"),
    );

    expect(diagnose(log, "ClinePass")).toBeNull();
    expect(lastWords(log)).toBe(
      'ClinePass error 500: {"error":"empty response content","success":false}',
    );
  });

  it("does not read a fixture, or a search hit, as the provider's own words", () => {
    // The same phrase the way an agent prints it without an envelope around
    // it: straight from the file it opened, the search that found it, or the
    // patch it made.
    expect(diagnose(stepLog('      note: "Claude Code hit its usage limit.",'), "Claude Code")).toBeNull();
    expect(
      diagnose(
        stepLog('src/lib/runner/runner.test.ts:620:      note: "Claude Code hit its usage limit.",'),
        "Claude Code",
      ),
    ).toBeNull();
    expect(
      diagnose(
        stepLog('expect(after.blockedReason).toContain("Claude Code hit its usage limit");'),
        "Claude Code",
      ),
    ).toBeNull();
    expect(
      diagnose(stepLog('-      blockedReason: "Claude Code hit its usage limit.",'), "Claude Code"),
    ).toBeNull();
    // And the words still count, from a CLI that says them.
    expect(diagnose(stepLog("You've hit your usage limit · try again at 6:30 PM"), "Codex")?.kind).toBe("limit");
  });

  it("reads a mention of rate limiting as code, not as a refusal", () => {
    // A real run: the agent was rewriting this test when its turns ran out,
    // and the card said the account was out of usage while it was fine.
    const log = stepLog(
      'expect(onSubmit).toHaveBeenCalledWith("Rate-limit the merge queue", expect.any(String));',
    );
    expect(diagnose(log, "ClinePass")).toBeNull();
    expect(diagnose(stepLog("Rate limit reached for gpt-4 in organization org-1"), "OpenAI")?.kind).toBe(
      "limit",
    );
    expect(diagnose(stepLog('{"error":{"type":"rate_limit_error"}}'), "OpenAI")?.kind).toBe("limit");
    expect(diagnose(stepLog("You've hit your rate limit"), "OpenAI")?.kind).toBe("limit");
  });

  it("never reads the prompt as the agent's words", () => {
    const log = stepLog("Error: something unrelated broke", "Handle the 429 rate limit and usage limit errors");
    expect(diagnose(log, "Claude Code")).toBeNull();
  });

  it("returns nothing for a log without a failed step", () => {
    expect(diagnose("2026-09-23T15:40:38.4614765Z ##[group]Run x\n##[endgroup]", "Claude Code")).toBeNull();
  });
});

describe("lastWords", () => {
  it("is the last line the failing step printed", () => {
    expect(lastWords(stepLog("Error: ENOSPC: no space left on device"))).toBe(
      "Error: ENOSPC: no space left on device",
    );
  });

  it("skips our own exit line, so the reason printed before it stays", () => {
    const log = stepLog(
      "The agent did not converge in 40 turns. This needs a human.\nThe loop stopped (exit 1).",
    );
    expect(lastWords(log)).toBe("The agent did not converge in 40 turns. This needs a human.");
  });

  it("keeps reading to the end when the run's own stream was annotated as errors", () => {
    // A real run: the loop streams to stderr, GitHub annotates each of those
    // lines as an error, and the first marker sat at 17:08 — the point where
    // the agent happened to be running tsc. The reason is printed 90 seconds
    // later, and this is the card that quoted `> tsc --noEmit` instead.
    const log = [
      "2026-09-29T17:06:10.6352459Z ##[group]Run set -euo pipefail",
      "2026-09-29T17:06:10.6400000Z   PROMPT: Paste an image from the clipboard.",
      "2026-09-29T17:06:10.6450000Z ##[endgroup]",
      '2026-09-29T17:08:00.8925768Z ##[error]{"type":"run.log","runId":"r","stream":"stdout","line":"src/components/board/new-item-dialog.tsx(110,7): error TS2304: Cannot find name \'pasteRef\'."}',
      '2026-09-29T17:09:33.9548403Z {"type":"run.log","runId":"r","stream":"stdout","line":"> tsc --noEmit"}',
      "2026-09-29T17:09:33.9386970Z The agent did not converge in 40 turns. This needs a human.",
      "2026-09-29T17:09:33.9552868Z The loop stopped (exit 1).",
      "2026-09-29T17:09:40.9637688Z ##[error]Process completed with exit code 1.",
      "2026-09-29T17:09:41.1439970Z ##[warning]Node.js 20 is deprecated.",
    ].join("\n");
    expect(lastWords(log)).toBe("The agent did not converge in 40 turns. This needs a human.");
  });

  it("prefers the job's own reason to the tool output that followed it", () => {
    const log = stepLog(
      [
        "Ran out of time: this run's budget is 30 minutes. The job's own timeout is the backstop; raise the ticket's budget to give it longer.",
        '{"type":"run.log","runId":"r","stream":"stdout","line":"changed src/lib/db/repository.ts"}',
        "The loop stopped (exit 1).",
      ].join("\n"),
    );
    expect(lastWords(log)).toContain("Ran out of time: this run's budget is 30 minutes.");
  });

  it("prefers the job's own token-budget reason to the diff it was streaming", () => {
    // A real run (37665187909): the QUI-016 loop hit its 320,000-token budget
    // mid-edit, and the card quoted the last line of the diff it happened to be
    // writing — a `while (!stopRequested)` — instead of why the run stopped.
    const log = stepLog(
      [
        "Token budget reached: this run's budget is 320,000 tokens (320,000 spent, input plus output). Raise the ticket's token budget under Settings → Limits, or move it to a column with a larger budget; the run can be retried.",
        '{"type":"run.log","runId":"r","stream":"stdout","line":"         while (!stopRequested) {"}',
        "The loop stopped (exit 1).",
      ].join("\n"),
    );
    expect(lastWords(log)).toContain("Token budget reached: this run's budget is 320,000 tokens");
    expect(lastWords(log)).toContain("input plus output");
  });

  it("shows the loop entry's own failure, not the bare message echoed after it", () => {
    // A payload the entry cannot use exits 2 with its reason on stderr, and the
    // job then echoes the report's `.error` — the same reason, without the
    // prefix — which is the last line before our own exit line.
    const log = stepLog(
      [
        "The loop entry could not run: No such provider: clinepass.",
        "No such provider: clinepass.",
        "The loop stopped (exit 2).",
      ].join("\n"),
    );
    expect(lastWords(log)).toBe("The loop entry could not run: No such provider: clinepass.");
  });

  it("never quotes an envelope, only the line it carries", () => {
    const log = stepLog('{"type":"run.log","runId":"r","stream":"stdout","line":"> tsc --noEmit"}');
    expect(lastWords(log)).toBe("> tsc --noEmit");
  });
});

describe("describeProviderError", () => {
  const now = new Date("2026-09-23T12:00:00Z");

  it("names a rejected key", () => {
    expect(describeProviderError({ label: "Anthropic API", status: 401, message: "invalid x-api-key" })).toContain(
      "rejected the API key",
    );
  });

  it("names an account out of credit", () => {
    expect(
      describeProviderError({
        label: "Anthropic API",
        status: 400,
        message: "Your credit balance is too low to access the Anthropic API.",
      }),
    ).toContain("out of credit");
  });

  it("keeps the status code and the provider's own words, so a wrong guess is visible", () => {
    const message = describeProviderError({
      label: "ClinePass",
      status: 402,
      message: "Payment required: this key has no allowance",
    });
    expect(message).toContain("out of credit");
    expect(message).toContain("HTTP 402");
    expect(message).toContain("this key has no allowance");
  });

  it("calls insufficient_quota a limit, not a balance, and says the status", () => {
    const message = describeProviderError({
      label: "ClinePass",
      status: 429,
      message: '{"error":{"code":"insufficient_quota"}}',
    });
    expect(message).toContain("rate limiting");
    expect(message).toContain("HTTP 429");
    expect(message).not.toContain("out of credit");
  });

  it("says until when a rate limit lasts", () => {
    expect(
      describeProviderError({ label: "OpenAI", status: 429, message: "Rate limit", retryAfter: "90", now }),
    ).toContain("12:01 PM UTC");
  });

  it("names an overloaded provider", () => {
    expect(describeProviderError({ label: "Anthropic API", status: 529, message: "Overloaded" })).toContain(
      "overloaded",
    );
  });

  /**
   * A 500 from a gateway is the provider's own roof falling in. Cline's
   * gateway reports a model that came back empty exactly this way, and
   * reading it back as a fault in the ticket sent the person looking for one
   * that was not there.
   */
  it("says whose side a server error is on", () => {
    const message = describeProviderError({
      label: "ClinePass",
      status: 500,
      message: '{"error":"empty response content","success":false}',
    });
    expect(message).toContain("server error");
    expect(message).toContain("HTTP 500");
    expect(message).toContain("not the ticket's");
    expect(message).toContain("empty response content");
    // The status is not an overload, and must not be reported as the run's fault.
    expect(message).not.toContain("overloaded");
  });
});

describe("isTransientProviderError", () => {
  it("counts the provider's own roof falling in", () => {
    expect(
      isTransientProviderError({ status: 500, message: '{"error":"empty response content","success":false}' }),
    ).toBe(true);
    expect(isTransientProviderError({ status: 503, message: "Service Unavailable" })).toBe(true);
    // Never reached it at all: the connection, not the request.
    expect(isTransientProviderError({ status: null, message: "Could not reach ClinePass: fetch failed" })).toBe(true);
  });

  /** A gateway's empty answer does not always wear a 5xx. */
  it("counts a gateway's own words for an answer that never came", () => {
    expect(isTransientProviderError({ status: 200, message: "empty response content" })).toBe(true);
    expect(isTransientProviderError({ status: 200, message: "ClinePass returned no answer." })).toBe(true);
  });

  /**
   * A body that will not parse is how a gateway in front of the model reports
   * the same empty answer: it answered, and what it sent was not a completion.
   */
  it("counts an answer that is not JSON at all", () => {
    expect(
      isTransientProviderError({
        status: 200,
        message: "ClinePass answered with something that is not JSON.",
      }),
    ).toBe(true);
  });

  it("leaves anything a person has to act on alone", () => {
    // The card turns each of these into something to do: a time, a key, a top-up.
    expect(isTransientProviderError({ status: 429, message: "Rate limit exceeded" })).toBe(false);
    expect(isTransientProviderError({ status: 401, message: "Invalid API key" })).toBe(false);
    expect(isTransientProviderError({ status: 402, message: "insufficient_credits" })).toBe(false);
    // A 4xx is the provider saying the request itself is wrong.
    expect(isTransientProviderError({ status: 400, message: "tools is not supported" })).toBe(false);
    expect(
      isTransientProviderError({ status: 400, message: "This model's maximum context length is 200000 tokens" }),
    ).toBe(false);
  });
});

describe("finalMessage", () => {
  const echo =
    "##[group]Run hand off\n##[endgroup]\nThe agent finished without changing anything.\n##[error]Process completed with exit code 1.";

  it("is the result of Claude's last report, read past the failing step", () => {
    const report = JSON.stringify({ type: "result", result: "I made no changes, because X is missing.", total_cost_usd: 0.1 });
    const log = `2026-01-01T10:00:00.0000000Z ${report}\n2026-01-01T10:00:01.0000000Z ${echo}`;
    expect(finalMessage(log)).toBe("I made no changes, because X is missing.");
  });

  it("is the last text thought of a Codex line", () => {
    const line = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Nothing to change here." } });
    expect(finalMessage(`${line}\n${echo}`)).toBe("Nothing to change here.");
  });

  it("is null when the agent said nothing", () => {
    expect(finalMessage(echo)).toBeNull();
  });
});
