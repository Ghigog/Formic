import { NextRequest } from "next/server";
import { repository } from "@/lib/db";
import { currentUser } from "@/lib/auth/user";
import { factorySchema, problems, reconcile } from "@/lib/domain/factory";
import { factoryEnabled } from "@/lib/factory/enabled";
import { factoryFor } from "@/lib/factory/view";
import { startQueued } from "@/lib/board/queue";

export const dynamic = "force-dynamic";

const off = () => Response.json({ error: "Not found." }, { status: 404 });

/** The person's factory, and how far they are from unlocking it. */
export async function GET() {
  if (!factoryEnabled()) return off();
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
  return Response.json(await factoryFor(user));
}

/** Saves the whole map. Refused until the factory is unlocked. */
export async function PUT(request: NextRequest) {
  if (!factoryEnabled()) return off();
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
  const parsed = factorySchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success)
    return Response.json({ error: "That is not a factory." }, { status: 400 });
  const wrong = problems(parsed.data);
  if (wrong.length > 0)
    return Response.json({ error: wrong[0], problems: wrong }, { status: 400 });

  const view = await factoryFor(user);
  if (!view.progress.unlocked) {
    const { needed, level } = view.progress;
    return Response.json(
      { error: `The factory opens when ${needed} projects reach Lv ${level}.` },
      { status: 403 },
    );
  }
  // Only the person's own projects and agents may stand on their map.
  const own = reconcile(
    parsed.data,
    new Set(view.projects.map((p) => p.id)),
    new Set(view.agents.map((a) => a.id)),
  );
  if (own.nodes.length !== parsed.data.nodes.length) {
    return Response.json(
      { error: "The map names a project or an agent that is not yours." },
      { status: 400 },
    );
  }
  await repository().saveFactory(user.id, parsed.data);
  // A trail laid or a building made bigger is room a waiting ticket may now take.
  for (const project of view.projects) await startQueued(project.id);
  return Response.json({ ok: true });
}
