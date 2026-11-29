import { defineConfig, devices } from "@playwright/test";
import { TOURS } from "./src/components/onboarding/tours";
import { E2E_PORT as PORT, E2E_SERVERS } from "./e2e/servers";

const baseURL = E2E_SERVERS[0]!;

/**
 * A second server on the same build, in accounts mode: email sign-in with
 * the console mailer, which appends each email to ACCOUNTS_OUTBOX for
 * e2e/accounts.spec.ts to read. No GitHub App, so nobody here can sign in
 * any way but email.
 */
export const ACCOUNTS_PORT = PORT + 1;
const accountsURL = `http://127.0.0.1:${ACCOUNTS_PORT}`;
export const ACCOUNTS_OUTBOX = `${process.cwd()}/e2e/.results/outbox.jsonl`;

/**
 * Chromium is pre-installed in some environments (CI images, the agent
 * sandbox) rather than downloaded by Playwright. Point at it with
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE instead of running `playwright install`.
 */
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
const launchOptions = executablePath ? { executablePath } : {};

/**
 * CI builds once, in its own job, and hands the output to this one: set
 * E2E_SKIP_BUILD=1 to start the server on the `.next` already in place.
 */
const buildFirst = process.env.E2E_SKIP_BUILD === "1" ? "" : "npm run build && ";

/**
 * Every browser starts with the guided tours already seen.
 *
 * A fresh browser plays the board's tour a moment after the page loads, at
 * a time no test controls. Its overlay is costly to paint on CI's CPU
 * rasteriser, and a test that drags or clicks while it walks in stalls for
 * most of a second per move. The tours have their own unit tests; no spec
 * here is about them.
 */
const storageState = {
  cookies: [],
  origins: E2E_SERVERS.map((origin) => ({
    origin,
    localStorage: [{ name: "formic:tours:seen", value: JSON.stringify(Object.keys(TOURS)) }],
  })),
};

/**
 * Each server's database. CI gives each server a fresh Postgres database, so
 * the suite runs on the store production runs. Unset, a server keeps its
 * board in memory. Saving an API key on Postgres needs FORMIC_SECRET.
 */
function database(url: string | undefined): Record<string, string> {
  return url ? { DATABASE_URL: url, FORMIC_SECRET: "e2e-main-secret-at-least-32-bytes-long" } : {};
}

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./e2e/.results",

  /*
   * One worker per server, and each server has its own store: its own
   * database, or its own memory.
   *
   * A server keeps one board, in memory or in its database. Two workers on
   * one server would be moving cards on the same board and reading each
   * other's writes; tests that mutate put the card back where they found it
   * (see e2e/board.ts), which only works if nothing else is moving at the
   * same time. So each worker talks to a server of its own (e2e/fixtures.ts,
   * E2E_SERVERS), and a file's tests stay together on one worker.
   */
  workers: E2E_SERVERS.length,
  fullyParallel: false,

  // Playwright's default 30 s per test. 15 s (#1630) failed specs that were
  // only slow on a busy runner, never stuck.

  forbidOnly: !!process.env.CI,
  // No retries: a test that passes on its second try is a flaky test, and a
  // retry would turn it green instead of reporting it.
  retries: 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],

  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions,
    storageState,
  },

  projects: [
    {
      name: "desktop",
      testIgnore: /(mobile|accounts)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 980 } },
    },
    {
      name: "mobile",
      testMatch: /mobile\.spec\.ts/,
      use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } },
    },
    {
      name: "accounts",
      testMatch: /accounts\.spec\.ts/,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 980 },
        baseURL: accountsURL,
        storageState: { cookies: [], origins: [{ ...storageState.origins[0]!, origin: accountsURL }] },
      },
    },
  ],

  /*
   * A production build, not `next dev`. The dev server compiles on first
   * request, which turns the first assertion of every run into a timeout
   * race, and it is not the artefact that ships.
   */
  webServer: [{
    command: `${buildFirst}npx next start -p ${PORT}`,
    /*
     * The board's agents run as mocks here, and this is the only reason they
     * do: mocks are never chosen implicitly (see src/lib/agents/mock-mode).
     * Without this the suite's columns have no agent and every pipeline test
     * would stall instead of running.
     */
    env: { ...process.env, AGENT_PROVIDER: "mock", ...database(process.env.E2E_DATABASE_URL) } as Record<string, string>,
    url: `${baseURL}/api/health`,
    /*
     * A fresh server, and therefore a fresh in-memory store (or a fresh CI
     * database), for every run.
     *
     * Reusing one would mean each run starts on the board the last run left
     * behind — cards in other columns, captures that were never deleted —
     * and the failures that causes look like app bugs. Set E2E_REUSE_SERVER=1
     * to point the suite at a server you are already running, and accept
     * that you own its state.
     */
    reuseExistingServer: process.env.E2E_REUSE_SERVER === "1",
    timeout: 240_000,
    stdout: "pipe",
    stderr: "pipe",
  }, {
    // Waits for the first server, so it starts on the build that one made.
    command: `until curl -sf ${baseURL}/api/health >/dev/null; do sleep 1; done; rm -f ${ACCOUNTS_OUTBOX}; npx next start -p ${ACCOUNTS_PORT}`,
    env: {
      ...process.env,
      AGENT_PROVIDER: "mock",
      GITHUB_APP_CLIENT_ID: "",
      GITHUB_APP_CLIENT_SECRET: "",
      FORMIC_MAILER: "console",
      FORMIC_MAILER_OUTBOX: ACCOUNTS_OUTBOX,
      FORMIC_URL: accountsURL,
      FORMIC_SECRET: "e2e-accounts-secret-at-least-32-bytes",
      FORMIC_ALLOWED_USERS: "",
      // An empty database starts with the unowned demo board the first
      // person to sign in adopts; accounts mode does not seed it by default.
      FORMIC_SEED_DEMO: "1",
      ...database(process.env.E2E_ACCOUNTS_DATABASE_URL),
    } as Record<string, string>,
    url: `${accountsURL}/api/health`,
    reuseExistingServer: process.env.E2E_REUSE_SERVER === "1",
    timeout: 300_000,
    stdout: "pipe",
    stderr: "pipe",
  }],
});
