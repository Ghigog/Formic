import "server-only";

import { repository } from "@/lib/db";
import { ownerScope } from "@/lib/auth/user";
import { scoreOf } from "@/lib/colony/game";
import { defaultFactory, factoryProgress, reconcile, type Factory } from "@/lib/domain/factory";
import type { UserRecord } from "@/lib/db/repository";

/**
 * A person's factory with what it is drawn from: their own projects and
 * saved agents. A map never saved is today's boards, drawn as one.
 */
export async function factoryFor(user: UserRecord) {
  const repo = repository();
  const scope = ownerScope(user);
  const [own, presets, stored] = await Promise.all([repo.listProjects(scope), repo.listPresets(scope), repo.factory(user.id)]);
  const projects = await Promise.all(
    own.map(async (p) => ({ id: p.id, name: p.name, level: scoreOf(await repo.boardCards(p.id)).level })),
  );
  const projectIds = new Set(projects.map((p) => p.id));
  const presetIds = new Set(presets.map((p) => p.id));
  const factory: Factory = stored
    ? reconcile(stored, projectIds, presetIds)
    : reconcile(
        defaultFactory(projects, Object.fromEntries(await Promise.all(own.map(async (p) => [p.id, await repo.columnAgents(p.id)] as const)))),
        projectIds,
        presetIds,
      );
  return {
    progress: factoryProgress(projects.map((p) => p.level)),
    saved: stored !== null,
    factory,
    projects,
    agents: presets.map((p) => ({ id: p.id, name: p.name, provider: p.provider, model: p.model })),
  };
}
