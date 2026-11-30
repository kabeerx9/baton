import { eq } from "drizzle-orm";
import db from "../database";
import { userTable } from "../database/schema";
import { subscribeToEvent } from "../events";
import { slackConfig } from "./config";
import { fromAssigneeChanged, fromTaskCreated } from "./assigned-decision";
import { loadJoinFacts } from "./join-facts";
import {
  unblockedMessage,
  waitingOnYouMessage,
  welcomeMessage,
  workspaceWelcomeMessage,
} from "./messages";
import { sendAssignedDm } from "./send-assigned-dm";
import { sendDm } from "./send-dm";
import { blockedBy, loadTasks, openBlockersOf } from "./task-facts";

/**
 * "Someone is waiting on you": a task was linked as blocked by another task.
 * The blocker's owner hears about it, unless they made the link themselves,
 * own both tasks, or already finished the blocker.
 */
subscribeToEvent<{
  sourceTaskId: string;
  targetTaskId: string;
  relationType: string;
  userId?: string | null;
}>("task-relation.created", async (event) => {
  const config = slackConfig();
  if (!config || event.relationType !== "blocks") return;

  const tasks = await loadTasks(
    [event.sourceTaskId, event.targetTaskId],
    config.clientUrl,
  );
  const blocker = tasks.get(event.sourceTaskId);
  const blocked = tasks.get(event.targetTaskId);
  if (!blocker?.ownerId || !blocked || blocker.completed) return;
  if (blocker.ownerId === event.userId) return;
  if (blocker.ownerId === blocked.ownerId) return;

  await sendDm(
    blocker.ownerId,
    waitingOnYouMessage({ waiterName: blocked.ownerName, blocker, blocked }),
    { workspaceId: blocker.workspaceId },
  );
});

/**
 * "You can continue": a task was finished, and it blocked other open tasks.
 * Each of their owners hears about it, unless they finished the blocker
 * themselves.
 */
subscribeToEvent<{ taskId: string; userId?: string | null }>(
  "task.status_changed",
  async (event) => {
    const config = slackConfig();
    if (!config) return;

    const blockedIds = await blockedBy(event.taskId);
    if (blockedIds.length === 0) return;
    const tasks = await loadTasks(
      [event.taskId, ...blockedIds],
      config.clientUrl,
    );
    const blocker = tasks.get(event.taskId);
    if (!blocker?.completed) return;

    for (const id of blockedIds) {
      const blocked = tasks.get(id);
      if (!blocked?.ownerId || blocked.completed) continue;
      if (blocked.ownerId === event.userId) continue;
      await sendDm(
        blocked.ownerId,
        unblockedMessage({
          blocker,
          blocked,
          stillWaitingOn: await openBlockersOf(blocked.id, config.clientUrl),
        }),
        { workspaceId: blocked.workspaceId },
      );
    }
  },
);

/**
 * "X assigned you T-5": a task was created with an owner. One message per
 * task, so each task under a feature tells its own owner.
 */
subscribeToEvent<Parameters<typeof fromTaskCreated>[0]>(
  "task.created",
  async (event) => {
    const config = slackConfig();
    if (!config) return;
    await sendAssignedDm(fromTaskCreated(event), config);
  },
);

/**
 * A task got a new owner. First "X assigned you T-5". Then, if the task
 * blocks open work, the "waiting on you" message they did not see before.
 * One handler, so the two arrive in that order.
 */
subscribeToEvent<{
  taskId: string;
  newAssigneeId?: string | null;
  userId?: string | null;
  sourceIntegrationId?: string;
}>("task.assignee_changed", async (event) => {
  const config = slackConfig();
  if (!config || !event.newAssigneeId) return;
  await sendAssignedDm(fromAssigneeChanged(event), config);
  if (event.newAssigneeId === event.userId) return;

  const blockedIds = await blockedBy(event.taskId);
  if (blockedIds.length === 0) return;
  const tasks = await loadTasks(
    [event.taskId, ...blockedIds],
    config.clientUrl,
  );
  const blocker = tasks.get(event.taskId);
  if (!blocker || blocker.completed) return;

  for (const id of blockedIds) {
    const blocked = tasks.get(id);
    if (!blocked || blocked.completed) continue;
    if (blocked.ownerId === event.newAssigneeId) continue;
    await sendDm(
      event.newAssigneeId,
      waitingOnYouMessage({ waiterName: blocked.ownerName, blocker, blocked }),
      { workspaceId: blocker.workspaceId },
    );
  }
});

/**
 * "Welcome": a person joined a workspace through a join link. Published once,
 * after the join commits, and only for a new member (not already_member).
 * Nobody is welcomed by their own link. Live like the other messages: a
 * restart in between drops it.
 */
subscribeToEvent<{ workspaceId: string; userId: string; linkId: string }>(
  "workspace.member_joined",
  async (event) => {
    const config = slackConfig();
    if (!config || !event.workspaceId || !event.userId) return;
    const facts = await loadJoinFacts(event.workspaceId, event.linkId);
    if (!facts || facts.sharer?.id === event.userId) return;
    await sendDm(
      event.userId,
      welcomeMessage({
        workspaceName: facts.workspaceName,
        sharerName: facts.sharer?.name ?? null,
        boardUrl: `${config.clientUrl}/dashboard/workspace/${event.workspaceId}/board`,
      }),
      { workspaceId: event.workspaceId },
    );
  },
);

/**
 * "Welcome to Baton": someone created a workspace. This is the sign-up
 * welcome. A person who arrives through a join link gets the message above
 * instead, so nobody is welcomed twice. Live like the other messages: a
 * restart in between drops it.
 */
subscribeToEvent<{
  workspaceId: string;
  workspaceName: string;
  ownerId?: string;
}>("workspace.created", async (event) => {
  const config = slackConfig();
  if (!config || !event.workspaceId || !event.ownerId) return;
  const [owner] = await db
    .select({ name: userTable.name })
    .from(userTable)
    .where(eq(userTable.id, event.ownerId))
    .limit(1);
  await sendDm(
    event.ownerId,
    workspaceWelcomeMessage({
      name: owner?.name ?? null,
      workspaceName: event.workspaceName,
      boardUrl: `${config.clientUrl}/dashboard/workspace/${event.workspaceId}/board`,
    }),
    { workspaceId: event.workspaceId },
  );
});
