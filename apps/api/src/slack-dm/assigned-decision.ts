/**
 * Who gets "X assigned you T-5", from either event that gives a task an
 * owner. The two payloads name the people differently, so each is mapped to
 * one shape at the edge and decided by one pure function.
 */
export type AssignedEvent = {
  taskId: string;
  ownerId: string | null;
  /** The person who made the change. Null when no person is known. */
  actorId: string | null;
  /** An import or an integration sync wrote it, not a person. */
  fromSync: boolean;
};

export type AssignedDecision =
  | { kind: "send"; ownerId: string; actorId: string | null }
  | {
      kind: "skip";
      reason:
        | "no_owner"
        | "self_assigned"
        | "sync_without_actor"
        | "task_missing"
        | "owner_changed"
        | "done";
    };

const person = (id: unknown) =>
  typeof id === "string" && id.trim() ? id : null;

// The import controller marks its events only by this text; the route
// always passes the signed-in user, so an import with no actor is unusual.
const IMPORT_CONTENT = "imported the task";

/** `task.created` spreads the task: `userId` is the owner, `currentUserId` the creator. */
export function fromTaskCreated(event: {
  taskId?: string;
  id?: string;
  userId?: string | null;
  currentUserId?: string | null;
  source?: string;
  content?: string | null;
}): AssignedEvent {
  return {
    taskId: event.taskId ?? event.id ?? "",
    ownerId: person(event.userId),
    actorId: person(event.currentUserId),
    fromSync: Boolean(event.source) || event.content === IMPORT_CONTENT,
  };
}

/** `task.assignee_changed`: `userId` is the person who made the change. */
export function fromAssigneeChanged(event: {
  taskId: string;
  newAssigneeId?: string | null;
  userId?: string | null;
  sourceIntegrationId?: string;
}): AssignedEvent {
  return {
    taskId: event.taskId,
    ownerId: person(event.newAssigneeId),
    actorId: person(event.userId),
    fromSync: Boolean(event.sourceIntegrationId),
  };
}

/**
 * Send to the owner unless they gave the task to themselves, nobody owns it,
 * no person assigned it, or it is already done. The task is read after the
 * event, so an owner who changed again since gets no stale message.
 */
export function decideAssignedDm(
  event: AssignedEvent,
  task: { ownerId: string | null; completed: boolean } | undefined,
): AssignedDecision {
  if (!event.ownerId) return { kind: "skip", reason: "no_owner" };
  if (event.ownerId === event.actorId)
    return { kind: "skip", reason: "self_assigned" };
  if (!event.actorId && event.fromSync)
    return { kind: "skip", reason: "sync_without_actor" };
  if (!task) return { kind: "skip", reason: "task_missing" };
  if (task.ownerId !== event.ownerId)
    return { kind: "skip", reason: "owner_changed" };
  if (task.completed) return { kind: "skip", reason: "done" };
  return { kind: "send", ownerId: event.ownerId, actorId: event.actorId };
}
