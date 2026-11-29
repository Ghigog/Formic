/**
 * The app servers the board specs run against, one per worker. Each has its
 * own store (a Postgres database in CI, memory otherwise), so a worker's
 * cards are its own. The accounts server
 * takes the next port (playwright.config.ts).
 *
 * One server, one worker. Two (#1630) shared CI's two CPUs between two
 * servers and two browsers, and specs that pass alone timed out at random:
 * each red run stopped a ticket for nothing. A slower suite that is never
 * wrong beats a faster one the board can't trust.
 */
export const E2E_PORT = Number(process.env.E2E_PORT ?? 3210);
export const E2E_SERVERS = [`http://127.0.0.1:${E2E_PORT}`];
