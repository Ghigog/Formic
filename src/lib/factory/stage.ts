import "server-only";

import { repository } from "@/lib/db";
import type { ProjectSummary } from "@/lib/db/repository";
import type { BoardCard, ColumnOverride } from "@/lib/domain/entities";
import {
  pointsOf,
  stageOf,
  stationOf,
  suppliers,
  type Building,
  type BuildingType,
  type Factory,
} from "@/lib/domain/factory";
import { BUILDING_BRIEFS } from "./briefs";
import { factoryEnabled } from "./enabled";
import type { ColumnId } from "@/lib/domain/status";
import { authMode } from "@/lib/auth/session";
import { localUser } from "@/lib/auth/user";

/**
 * The map a board's work follows: its owner's, once they have saved one.
 * Until then, or with the factory off, there is none and the board's own columns decide.
 */
export async function factoryOf(
  project: ProjectSummary,
): Promise<Factory | null> {
  if (!factoryEnabled()) return null;
  const repo = repository();
  // In local mode every board is the one person's, owned or not.
  const ownerId =
    project.ownerId ?? (authMode() === "local" ? (await localUser()).id : null);
  return ownerId ? repo.factory(ownerId) : null;
}

/** The building a column's work goes through for a board, or null when no map says. */
export async function stageFor(projectId: string, column: ColumnId) {
  const project = await repository().projectById(projectId);
  const factory = project && (await factoryOf(project));
  return factory ? stageOf(factory, projectId, column) : null;
}

/**
 * A factory-only building at work for a board: the agent the board carries
 * to it and the brief it works to. Null when no map applies, the building
 * does not stand, or the board has no trail to it.
 */
export async function stationFor(
  projectId: string,
  type: BuildingType,
): Promise<{ presetId: string; brief: string | null } | null> {
  const project = await repository().projectById(projectId);
  const factory = project && (await factoryOf(project));
  const station = factory && stationOf(factory, projectId, type);
  return station
    ? {
        presetId: station.presetId,
        brief: station.building.prompt ?? BUILDING_BRIEFS[type] ?? null,
      }
    : null;
}

/** A column's limits for a board: its building's own minutes and attempts over the column's. */
export async function limitsFor(
  projectId: string,
  column: ColumnId,
): Promise<ColumnOverride | undefined> {
  const stored = (await repository().columnOverrides(projectId))[column];
  const building = (await stageFor(projectId, column))?.building;
  if (
    !building ||
    (building.overrideMinutes == null && building.overrideAttempts == null)
  )
    return stored;
  return {
    tokens: stored?.tokens ?? null,
    minutes: building.overrideMinutes ?? stored?.minutes ?? null,
    attempts: building.overrideAttempts ?? stored?.attempts ?? null,
  };
}

export interface Workshop {
  building: Building;
  /** Every project that brings this building a model, this one included. */
  projectIds: string[];
  /** Points being worked in it right now, across those projects. */
  used: number;
}

/** A ticket an agent is working on now, as the Coders building counts it. */
export const atWork = (card: BoardCard) =>
  card.kind === "ticket" && card.status === "running";

/**
 * The Coders building a board's tickets are built in, shared with the other
 * projects that supply it. Null when no map applies or this board has no
 * trail to it.
 */
export async function workshopFor(
  project: ProjectSummary,
): Promise<Workshop | null> {
  const factory = await factoryOf(project);
  const stage = factory && stageOf(factory, project.id, "in_progress");
  if (!factory || !stage?.building || !stage.presetId) return null;
  const projectIds = [
    ...new Set(suppliers(factory, stage.building.id).map((s) => s.projectId)),
  ];
  const boards = await Promise.all(
    projectIds.map((id) => repository().boardCards(id)),
  );
  const used = boards
    .flat()
    .filter(atWork)
    .reduce((sum, c) => sum + pointsOf(c), 0);
  return { building: stage.building, projectIds, used };
}
