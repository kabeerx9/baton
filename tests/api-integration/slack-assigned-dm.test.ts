import { randomUUID } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import db, { schema } from "../../apps/api/src/database";
import { createTaskPlan } from "../../apps/api/src/board/controllers/plan-task";
import "../../apps/api/src/slack-dm/subscribe";
import updateTaskAssignee from "../../apps/api/src/task/controllers/update-task-assignee";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";

// Slack itself is the only fake, so the real sendDm checks the token and the
// demo guard. Posts are recorded by Slack user id (`S-<user id>`).
const slack = vi.hoisted(() => ({
  post: vi.fn(async () => ({ kind: "sent" as const })),
}));
vi.mock("../../apps/api/src/slack-dm/slack-api", () => ({
  lookupSlackUserByEmail: async (_token: string, email: string) => ({
    kind: "found",
    slackUserId: `S-${email.split("@")[0]}`,
  }),
  postSlackDm: slack.post,
}));

// The controllers publish without waiting; waiting here makes "nothing was
// sent" a real assertion instead of a race with the subscriber.
vi.mock("../../apps/api/src/events", async (original) => {
  const events = await original<typeof import("../../apps/api/src/events")>();
  return {
    ...events,
    publishEvent: (...args: Parameters<typeof events.publishEvent>) =>
      events.publishEvent(args[0], args[1], { waitForHandlers: true }),
  };
});

beforeEach(async () => {
  await resetTestDatabase();
  slack.post.mockClear();
  vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
  vi.stubEnv("BATON_CLIENT_URL", "https://baton.test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function fixture() {
  const workspaceId = `workspace-${randomUUID()}`;
  await db.insert(schema.workspaceTable).values({
    id: workspaceId,
    name: "Team",
    slug: `team-${randomUUID()}`,
    createdAt: new Date(),
  });
  const person = async (name: string, role: string) => {
    const id = `user-${randomUUID()}`;
    await db
      .insert(schema.userTable)
      .values({ id, name, email: `${id}@example.com`, emailVerified: true });
    await db
      .insert(schema.workspaceUserTable)
      .values({ workspaceId, userId: id, role, joinedAt: new Date() });
    return id;
  };
  // Reassignment needs task:assign, which plain members lack.
  const ann = await person("Ann Smith", "admin");
  const bob = await person("Bob Jones", "member");
  const cat = await person("Cat Lee", "member");
  const { project } = await createProjectFixture({
    workspaceId,
    slug: "API",
    name: "API",
  });
  const task = async (
    title: string,
    values: { userId?: string; status?: string } = {},
  ) => {
    const [row] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title,
        status: values.status ?? "to-do",
        userId: values.userId ?? null,
        createdBy: ann,
        number: Math.floor(Math.random() * 1_000_000),
      })
      .returning();
    return row!;
  };
  return { workspaceId, project, ann, bob, cat, task };
}

/** The texts Slack received for one person, in order. */
const postsTo = (userId: string) =>
  slack.post.mock.calls
    .filter((call) => (call as unknown[])[1] === `S-${userId}`)
    .map((call) => (call as unknown[])[2] as string);

const taskUrl = (f: { workspaceId: string }, projectId: string, id: string) =>
  `https://baton.test/dashboard/workspace/${f.workspaceId}/project/${projectId}/task/${id}`;

describe("Slack 'assigned to you'", () => {
  it("A1/A6: the board plan sends one DM per owned task, with the creator's name", async () => {
    const f = await fixture();
    const plan = await createTaskPlan({
      workspaceId: f.workspaceId,
      currentUserId: f.ann,
      title: "Points <v2>",
      owner: "Bob Jones",
      subtasks: [{ title: "Return points", owner: "Cat", repo: "API" }],
    });

    const [bobText, ...bobRest] = postsTo(f.bob);
    expect(bobRest).toEqual([]);
    expect(bobText).toMatch(
      new RegExp(
        `^\\*Ann assigned you ${plan.key}\\*\\n<https://baton\\.test/dashboard/workspace/${f.workspaceId}/project/[^/]+/task/${plan.id}\\|${plan.key} Points &lt;v2&gt;>$`,
      ),
    );
    const sub = plan.subtasks[0]!;
    expect(postsTo(f.cat)).toEqual([
      `*Ann assigned you ${sub.key}*\n<${taskUrl(f, f.project.id, sub.id)}|${sub.key} Return points>`,
    ]);
    expect(postsTo(f.ann)).toEqual([]);
    expect(slack.post).toHaveBeenCalledTimes(2);
  });

  it("A2: a task created for yourself sends nothing", async () => {
    const f = await fixture();
    await createTaskPlan({
      workspaceId: f.workspaceId,
      currentUserId: f.ann,
      title: "Mine",
      owner: "Ann",
    });
    await createTaskPlan({
      workspaceId: f.workspaceId,
      currentUserId: f.ann,
      title: "Nobody's",
    });
    expect(slack.post).not.toHaveBeenCalled();

    // Positive control: the same path does send for someone else.
    await createTaskPlan({
      workspaceId: f.workspaceId,
      currentUserId: f.ann,
      title: "Bob's",
      owner: "Bob",
    });
    expect(postsTo(f.bob)).toHaveLength(1);
  });

  it("A3: a reassignment tells the new owner, not a self-assign or an unassign", async () => {
    const f = await fixture();
    const task = await f.task("Emit events", { userId: f.cat });

    await updateTaskAssignee({
      id: task.id,
      userId: f.ann,
      currentUserId: f.ann,
    });
    await updateTaskAssignee({
      id: task.id,
      userId: null,
      currentUserId: f.ann,
    });
    expect(slack.post).not.toHaveBeenCalled();

    await updateTaskAssignee({
      id: task.id,
      userId: f.bob,
      currentUserId: f.ann,
    });
    expect(postsTo(f.bob)).toEqual([
      `*Ann assigned you API-${task.number}*\n<${taskUrl(f, f.project.id, task.id)}|API-${task.number} Emit events>`,
    ]);
    expect(slack.post).toHaveBeenCalledTimes(1);
  });

  it("A4: a done task sends nothing", async () => {
    const f = await fixture();
    const task = await f.task("Shipped", { status: "done" });
    await updateTaskAssignee({
      id: task.id,
      userId: f.bob,
      currentUserId: f.ann,
    });
    expect(slack.post).not.toHaveBeenCalled();
  });

  it("A4: no Slack token sends nothing", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    const f = await fixture();
    await createTaskPlan({
      workspaceId: f.workspaceId,
      currentUserId: f.ann,
      title: "Bob's",
      owner: "Bob",
    });
    const task = await f.task("Emit events");
    await updateTaskAssignee({
      id: task.id,
      userId: f.bob,
      currentUserId: f.ann,
    });
    expect(slack.post).not.toHaveBeenCalled();
  });

  it("sends 'assigned to you' before 'waiting on you' for a blocking task", async () => {
    const f = await fixture();
    const blocker = await f.task("Return points");
    const blocked = await f.task("Show points", { userId: f.cat });
    await db.insert(schema.taskRelationTable).values({
      sourceTaskId: blocker.id,
      targetTaskId: blocked.id,
      relationType: "blocks",
    });

    await updateTaskAssignee({
      id: blocker.id,
      userId: f.bob,
      currentUserId: f.ann,
    });

    const texts = postsTo(f.bob);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatch(/^\*Ann assigned you API-\d+\*/);
    expect(texts[1]).toMatch(/^\*Cat is waiting on you\*/);
  });
});
