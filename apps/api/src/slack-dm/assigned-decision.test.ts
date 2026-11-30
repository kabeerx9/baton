import { describe, expect, it } from "vite-plus/test";
import {
  type AssignedEvent,
  decideAssignedDm,
  fromAssigneeChanged,
  fromTaskCreated,
} from "./assigned-decision";

const event = (over: Partial<AssignedEvent> = {}): AssignedEvent => ({
  taskId: "t1",
  ownerId: "bob",
  actorId: "ann",
  fromSync: false,
  ...over,
});
const open = { ownerId: "bob", completed: false };

describe("decideAssignedDm", () => {
  it("sends to the new owner with the actor", () => {
    expect(decideAssignedDm(event(), open)).toEqual({
      kind: "send",
      ownerId: "bob",
      actorId: "ann",
    });
  });

  it("sends with no actor when the actor is unknown and no sync wrote it", () => {
    expect(decideAssignedDm(event({ actorId: null }), open)).toEqual({
      kind: "send",
      ownerId: "bob",
      actorId: null,
    });
  });

  it.each([
    ["self_assigned", event({ actorId: "bob" }), open],
    ["no_owner", event({ ownerId: null }), open],
    ["sync_without_actor", event({ actorId: null, fromSync: true }), open],
    ["task_missing", event(), undefined],
    ["owner_changed", event(), { ownerId: "cat", completed: false }],
    ["done", event(), { ownerId: "bob", completed: true }],
  ] as const)("skips: %s", (reason, input, task) => {
    expect(decideAssignedDm(input, task)).toEqual({ kind: "skip", reason });
  });

  it("still sends a sync event that names a person", () => {
    expect(decideAssignedDm(event({ fromSync: true }), open).kind).toBe("send");
  });
});

describe("event mapping", () => {
  it("reads owner and creator from task.created, blanks as nobody", () => {
    expect(
      fromTaskCreated({
        id: "t1",
        taskId: "t1",
        userId: "bob",
        currentUserId: "ann",
      }),
    ).toEqual(event());
    expect(
      fromTaskCreated({ taskId: "t1", userId: "", currentUserId: "" }),
    ).toEqual(event({ ownerId: null, actorId: null }));
  });

  it("marks GitHub and import creates as sync", () => {
    expect(fromTaskCreated({ taskId: "t1", source: "github" }).fromSync).toBe(
      true,
    );
    expect(
      fromTaskCreated({ taskId: "t1", content: "imported the task" }).fromSync,
    ).toBe(true);
  });

  it("reads the new owner and actor from task.assignee_changed", () => {
    expect(
      fromAssigneeChanged({
        taskId: "t1",
        newAssigneeId: "bob",
        userId: "ann",
      }),
    ).toEqual(event());
    expect(
      fromAssigneeChanged({
        taskId: "t1",
        newAssigneeId: "bob",
        sourceIntegrationId: "i1",
      }),
    ).toEqual(event({ actorId: null, fromSync: true }));
  });
});
