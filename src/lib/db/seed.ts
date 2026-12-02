import type { PrismaClient } from "@/generated/prisma/client";
import { authMode } from "../auth/session";
import { normalizeRepo } from "../secrets/repo";
import { FIXTURE_CARDS, FIXTURE_TICKET_DETAILS } from "../fixtures/board";

/**
 * Whether an empty database may be given the demo board on startup. Not in
 * production or accounts mode, where the first person to sign in adopts whatever
 * is there and should land on the repository picker instead. Setting
 * FORMIC_SEED_DEMO=1 asks for it explicitly.
 */
export function demoSeedAllowed(): boolean {
  if (process.env.FORMIC_SEED_DEMO === "1") return true;
  return process.env.VERCEL_ENV !== "production" && authMode() !== "accounts";
}

/**
 * Loads the demo board into a real database: the same cards the in-memory
 * store starts with (src/lib/fixtures/board.ts), so both stores show one board.
 *
 * Used both by `npm run db:seed` (prisma/seed.ts) and by instrumentation.ts,
 * which calls this once, lazily, the first time a configured database comes
 * up with no epics in it.
 */
export async function seedDemoBoard(prisma: PrismaClient): Promise<void> {
  // Epic keys are EPIC-<number>; the counter starts past the seeded ones.
  const epicNumber = (key: string) => Number(key.replace(/^EPIC-/, ""));
  const lastEpicNumber = Math.max(
    0,
    ...FIXTURE_CARDS.filter((c) => c.kind === "epic").map((c) => epicNumber(c.key)),
  );

  const counters = { lastEpicNumber, lastStandaloneTicketNumber: 0 };
  const project = await prisma.project.upsert({
    where: { id: "project_seed" },
    update: counters,
    create: {
      id: "project_seed",
      name: "Formic",
      repoFullName: normalizeRepo(process.env.GITHUB_REPO) ?? "Ghigog/Formic",
      baseBranch: process.env.GITHUB_BASE_BRANCH ?? "main",
      ...counters,
    },
  });

  await prisma.epic.deleteMany({ where: { projectId: project.id } });

  const date = (iso?: string | null) => (iso ? new Date(iso) : undefined);
  const ids = new Map<string, string>();

  for (const c of FIXTURE_CARDS.filter((c) => c.kind === "epic")) {
    const epic = await prisma.epic.create({
      data: {
        projectId: project.id,
        number: epicNumber(c.key),
        title: c.title,
        rawRequest: c.title,
        status: c.status,
        stalledIn: c.stalledIn,
        stage: c.stage,
        position: c.position,
        blockedReason: c.blockedReason,
        createdAt: date(c.createdAt),
      },
    });
    ids.set(c.id, epic.id);
  }

  const tickets = FIXTURE_CARDS.filter((c) => c.kind === "ticket");
  let holders = 0;
  for (const c of tickets) {
    const detail = FIXTURE_TICKET_DETAILS[c.id];
    // A ticket with no Epic is a standalone one: a database ticket needs an
    // Epic, so it gets a holder that is never its own card, as To Do requests do.
    const epicId = c.epicId
      ? ids.get(c.epicId)!
      : (
          await prisma.epic.create({
            data: {
              projectId: project.id,
              number: lastEpicNumber + ++holders,
              title: c.title,
              rawRequest: c.title,
              standalone: true,
              position: c.position,
              createdAt: date(c.createdAt),
            },
          })
        ).id;
    const ticket = await prisma.ticket.create({
      data: {
        epicId,
        detached: !c.epicId,
        key: c.key,
        title: c.title,
        description: detail?.description ?? "",
        acceptanceCriteria: detail?.acceptanceCriteria ?? [],
        plan: detail?.plan as never,
        fileScope: c.fileScope,
        size: c.size ?? "M",
        storyPoints: c.storyPoints,
        status: c.status,
        stalledIn: c.stalledIn,
        stage: c.stage,
        position: c.position,
        prNumber: c.prNumber,
        prUrl: c.prUrl,
        blockedReason: c.blockedReason,
        costCents: c.costCents,
        mergedAt: date(c.mergedAt),
        mergePoints: c.mergePoints,
        createdAt: date(c.createdAt),
      },
    });
    ids.set(c.id, ticket.id);
  }
  if (holders > 0) {
    await prisma.project.update({
      where: { id: project.id },
      data: { lastEpicNumber: lastEpicNumber + holders },
    });
  }

  // Dependencies after every ticket exists, so order in the fixture is free.
  for (const c of tickets) {
    for (const dep of c.dependsOn) {
      await prisma.ticketDependency.create({
        data: { ticketId: ids.get(c.id)!, dependsOnTicketId: ids.get(dep)! },
      });
    }
  }

  console.log(`Seeded project ${project.id}: ${ids.size - tickets.length} epics, ${tickets.length} tickets.`);
}
