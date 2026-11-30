import { eq } from "drizzle-orm";
import db from "../database";
import { userTable } from "../database/schema";
import { type AssignedEvent, decideAssignedDm } from "./assigned-decision";
import type { SlackConfig } from "./config";
import { assignedToYouMessage } from "./messages";
import { sendDm } from "./send-dm";
import { loadTasks } from "./task-facts";

async function firstName(userId: string) {
  const [row] = await db
    .select({ name: userTable.name })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  // First name only, like the other messages.
  return row?.name?.trim().split(/\s+/)[0] || null;
}

/**
 * "X assigned you T-5". Live like the other messages: a restart between the
 * event and the send drops it, and a Slack failure is only logged.
 */
export async function sendAssignedDm(
  event: AssignedEvent,
  config: SlackConfig,
) {
  if (!event.ownerId || !event.taskId) return;
  const task = (await loadTasks([event.taskId], config.clientUrl)).get(
    event.taskId,
  );
  const decision = decideAssignedDm(event, task);
  if (decision.kind === "skip" || !task) return;
  await sendDm(
    decision.ownerId,
    assignedToYouMessage({
      actorName: decision.actorId ? await firstName(decision.actorId) : null,
      task,
    }),
    { workspaceId: task.workspaceId },
  );
}
