import "server-only";

import { randomUUID } from "node:crypto";

import { E2BSandboxProvider } from "./e2b";
import { LocalSandboxProvider } from "./local";
import {
  type SandboxHandle,
  type SandboxProvider,
  type SpawnOptions,
} from "./types";
import { env, MissingCredentialError } from "@/lib/secrets/env";
import { publish } from "@/lib/events/bus";

/**
 * Provider selection and the live sandbox registry.
 *
 * Every sandbox is tracked here so the ambient bar can report how many are
 * running and the global stop can dispose them all. A sandbox that is not in
 * this map is a leak by definition.
 */

declare global {
  var __formicSandboxes: Map<string, SandboxHandle> | undefined;
}

function live(): Map<string, SandboxHandle> {
  if (!globalThis.__formicSandboxes) globalThis.__formicSandboxes = new Map();
  return globalThis.__formicSandboxes;
}

export const LOCAL_SANDBOX_ON_VERCEL =
  "The local sandbox can't run on Vercel: functions have no git and a read-only filesystem. Set SANDBOX_PROVIDER=e2b and E2B_API_KEY.";

export function sandboxProvider(): SandboxProvider {
  if (env().SANDBOX_PROVIDER === "e2b") return new E2BSandboxProvider();
  if (process.env.VERCEL) throw new Error(LOCAL_SANDBOX_ON_VERCEL);
  return new LocalSandboxProvider();
}

export function activeSandboxCount(): number {
  return live().size;
}

let spawnRetryDelayMs = 15_000;

/** Test-only: how long a failed spawn waits before its one retry. */
export function setSpawnRetryDelay(ms: number): void {
  spawnRetryDelayMs = ms;
}

export async function spawnSandbox(
  projectId: string,
  options: SpawnOptions,
): Promise<SandboxHandle> {
  const provider = sandboxProvider();
  const handle = await provider.spawn(options).catch(async (e: unknown) => {
    // A sandbox that would not start or clone is most often a passing
    // hiccup (a busy provider, a slow network) and the card it stopped stayed
    // stopped until a person moved it. One more go first; a missing key is
    // not a hiccup and is not tried again.
    if (e instanceof MissingCredentialError || options.signal?.aborted) throw e;
    await new Promise((r) => setTimeout(r, spawnRetryDelayMs));
    return provider.spawn(options);
  });

  live().set(handle.id, handle);
  await announce(projectId, provider.name);

  // Wrap dispose so the registry cannot drift from reality, including when a
  // sandbox disposes itself on its TTL rather than being told to.
  const original = handle.dispose.bind(handle);
  handle.dispose = async () => {
    await original();
    live().delete(handle.id);
    await announce(projectId, provider.name);
  };

  return handle;
}

/**
 * Disposes exactly the sandboxes named by id, not everything this process
 * happens to be holding: the ids a stop is told to dispose come from the
 * database, so a run driven by another instance is reached too, by asking
 * its provider to kill that id directly rather than through a local handle.
 */
export async function disposeSandboxes(
  projectId: string,
  ids: string[],
  e2bApiKey?: string | null,
): Promise<number> {
  if (ids.length === 0) return 0;
  const provider = sandboxProvider();
  await Promise.allSettled(
    ids.map(async (id) => {
      const handle = live().get(id);
      if (handle) {
        // The wrapped dispose in spawnSandbox already removes it from the
        // registry and announces the new count.
        await handle.dispose();
        return;
      }
      await provider.disposeById(id, e2bApiKey);
    }),
  );
  await announce(projectId, provider.name);
  return ids.length;
}

async function announce(projectId: string, provider: string): Promise<void> {
  await publish(projectId, {
    type: "sandbox.count",
    active: activeSandboxCount(),
    provider,
  });
}

/**
 * Runs work against a fresh sandbox and disposes it no matter how the work
 * ends. The only supported way to obtain a sandbox from application code.
 */
export async function withSandbox<T>(
  projectId: string,
  options: SpawnOptions,
  work: (sandbox: SandboxHandle) => Promise<T>,
): Promise<T> {
  const handle = await spawnSandbox(projectId, options);
  try {
    return await work(handle);
  } finally {
    await handle.dispose();
  }
}

export function newBranchName(ticketKey: string): string {
  return `formic/${ticketKey.toLowerCase()}-${randomUUID().slice(0, 6)}`;
}

export * from "./types";
