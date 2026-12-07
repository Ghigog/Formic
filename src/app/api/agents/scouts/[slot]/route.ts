import { z } from "zod";
import { activeProject, noProject } from "@/lib/board/project";
import { currentUser } from "@/lib/auth/user";
import { ownsPreset } from "../../presets/validate";
import { SCOUT_SLOTS } from "@/lib/domain/entities";
import { assignScout } from "@/lib/agents/board-agents";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ presetId: z.string().min(1).nullable() });

/**
 * Which saved agent this column's scouts run on, on the active board: the
 * scout ant in its agent menu. Null puts them back on the column's own agent.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ slot: string }> }) {
  const { slot } = await params;
  const at = z.enum(SCOUT_SLOTS).safeParse(slot);
  const body = bodySchema.safeParse(await req.json().catch(() => null));
  if (!at.success || !body.success) {
    return Response.json({ error: "Expected a column and a presetId (or null)." }, { status: 400 });
  }
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
  if (body.data.presetId && !(await ownsPreset(user, body.data.presetId))) {
    return Response.json({ error: "That agent no longer exists." }, { status: 404 });
  }
  const project = await activeProject();
  if (!project) return noProject();
  const scouts = await assignScout(project, user, at.data, body.data.presetId);
  if (!scouts) return Response.json({ error: "Only the board's owner picks its scouts." }, { status: 403 });
  return Response.json({ scouts });
}
