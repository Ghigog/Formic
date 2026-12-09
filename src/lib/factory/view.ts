import { pointsOf } from "@/lib/domain/factory";
import "server-only";

import { repository } from "@/lib/db";
import { ownerScope } from "@/lib/auth/user";
import { scoreOf } from "@/lib/colony/game";
import { columnOf, type ColumnId } from "@/lib/domain/status";
import {
  defaultFactory,
  factoryProgress,
  reconcile,
  type Factory,
  type Load,
} from "@/lib/domain/factory";
import type { BoardCard } from "@/lib/domain/entities";
import type { UserRecord } from "@/lib/db/repository";

export type FactoryView = Awaited<ReturnType<typeof factoryFor>>;

/** What sits in each column of a board, in cards and in story points. */
export function loadOf(
  cards: readonly BoardCard[],
): Partial<Record<ColumnId, { cards: number; points: number }>> {
  const load: Partial<Record<ColumnId, { cards: number; points: number }>> = {};
  for (const card of cards) {
    // Done holds what landed, not work in hand.
    if (columnOf(card) === "done") continue;
    // A ticket waiting its turn is in the column but not in the building.
    if (card.status === "queued") continue;
    const at = (load[columnOf(card)] ??= { cards: 0, points: 0 });
    at.cards += 1;
    at.points += card.kind === "ticket" ? pointsOf(card) : 0;
  }
  return load;
}

/**
 * A person's factory with what it is drawn from: their own projects and
 * saved agents. A map never saved is today's boards, drawn as one.
 */
export async function factoryFor(user: UserRecord) {
  const repo = repository();
  const scope = ownerScope(user);
  const [own, presets, stored] = await Promise.all([
    repo.listProjects(scope),
    repo.listPresets(scope),
    repo.factory(user.id),
  ]);
  const boards = await Promise.all(
    own.map(async (p) => ({ project: p, cards: await repo.boardCards(p.id) })),
  );
  const projects = boards.map(({ project, cards }) => ({
    id: project.id,
    name: project.name,
    level: scoreOf(cards).level,
  }));
  const load: Load = Object.fromEntries(
    boards.map(({ project, cards }) => [project.id, loadOf(cards)]),
  );
  const projectIds = new Set(projects.map((p) => p.id));
  const presetIds = new Set(presets.map((p) => p.id));
  const drawn: Factory =
    stored ??
    defaultFactory(
      projects,
      Object.fromEntries(
        await Promise.all(
          // Done runs on the board's assistant agent, so Summary starts with it.
          own.map(async (p) => {
            const [columns, done] = await Promise.all([
              repo.columnAgents(p.id),
              repo.assistantAgent(p.id),
            ]);
            return [p.id, { ...(done ? { done } : {}), ...columns }] as const;
          }),
        ),
      ),
    );
  return {
    progress: factoryProgress(projects.map((p) => p.level)),
    saved: stored !== null,
    factory: reconcile(drawn, projectIds, presetIds),
    projects,
    agents: presets.map((p) => ({
      id: p.id,
      name: p.name,
      provider: p.provider,
      model: p.model,
    })),
    load,
  };
}
