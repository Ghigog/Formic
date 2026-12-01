import { NextRequest } from "next/server";
import { startedBy } from "@/lib/auth/actor";
import { asSignedIn } from "@/lib/auth/user";
import { z } from "zod";
import { repository } from "@/lib/db";
import { activeProject, noProject } from "@/lib/board/project";
import { isMaxLevel, queensEarned, scoreOf } from "@/lib/colony/game";
import { publish } from "@/lib/events/bus";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ cardId: z.string().min(1) });

/** How many Queens the colony has earned and not yet placed or spent. */
export async function GET() {
  const project = await activeProject();
  if (!project) return noProject();
  const repo = repository();
  const [cards, placed, spent] = await Promise.all([
    repo.boardCards(project.id),
    repo.listQueens(project.id),
    repo.queensSpent(project.id),
  ]);
  const level = scoreOf(cards).level;
  return Response.json({
    unspent: Math.max(0, queensEarned(level) - placed.length - spent),
    unlimited: isMaxLevel(level),
  });
}

/**
 * Places a Queen on a ticket or an Epic. Queens are earned with levels; one
 * taken off again stays spent, so clearing never gives it back.
 */
export const POST = asSignedIn(postHandler);
async function postHandler(req: NextRequest) {
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Say which card." }, { status: 400 });

  const project = await activeProject();
  if (!project) return noProject();
  const repo = repository();

  const cards = await repo.boardCards(project.id);
  const card = cards.find((c) => c.id === parsed.data.cardId);
  if (!card) return Response.json({ error: "Not found" }, { status: 404 });
  if (card.kind === "epic" && card.childCount === 0) {
    return Response.json({ error: "A draft with no tickets cannot take a Queen." }, { status: 422 });
  }
  if (card.queen) return Response.json({ error: "It already has a Queen." }, { status: 409 });

  const [placed, spent] = await Promise.all([repo.listQueens(project.id), repo.queensSpent(project.id)]);
  const level = scoreOf(cards).level;
  const unspent = queensEarned(level) - placed.length - spent;
  if (unspent <= 0) return Response.json({ error: "No unspent Queens." }, { status: 409 });

  const queen = await repo.placeQueen(project.id, card.id, card.kind);
  if (!queen) return Response.json({ error: "It already has a Queen." }, { status: 409 });
  // The work the Queen starts runs on the keys of whoever placed her.
  await startedBy(card.id);

  await publish(project.id, { type: "card.queen", cardId: card.id, kind: card.kind, placed: true });
  // JSON cannot carry Infinity: at the top level the count is a flag instead.
  const unlimited = isMaxLevel(level);
  return Response.json({ queen, unspent: unlimited ? 0 : unspent - 1, unlimited }, { status: 201 });
}

/** Takes a Queen off a card. She stays spent: nothing is given back. */
export const DELETE = asSignedIn(deleteHandler);
async function deleteHandler(req: NextRequest) {
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Say which card." }, { status: 400 });

  const project = await activeProject();
  if (!project) return noProject();
  const repo = repository();

  const card = (await repo.boardCards(project.id)).find((c) => c.id === parsed.data.cardId);
  if (!card) return Response.json({ error: "Not found" }, { status: 404 });
  if (!(await repo.clearQueen(card.id))) return Response.json({ error: "It has no Queen." }, { status: 409 });

  await publish(project.id, { type: "card.queen", cardId: card.id, kind: card.kind, placed: false });
  return Response.json({ ok: true });
}
