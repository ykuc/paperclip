import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const wakeup = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../services/heartbeat.js", async importOriginal => {
  const original = await importOriginal<typeof import("../services/heartbeat.js")>();
  return { ...original, heartbeatService: (...args: Parameters<typeof original.heartbeatService>) => ({ ...original.heartbeatService(...args), wakeup }) };
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("dispatch snapshot route/service contract", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-status-version-route-");
    db = createDb(temporary.connectionString, { maxConnections: 4 });
  });
  afterAll(async () => { await temporary?.cleanup(); });

  async function fixture() {
    wakeup.mockClear();
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Guarded promotion", issuePrefix: `V${companyId.slice(0, 6)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Paused executor", role: "engineer", adapterType: "process", status: "paused" }).returning();
    const [issue] = await db.insert(issues).values({
      companyId, title: "Dispatch task", status: "todo",
    }).returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", companyIds: [companyId], isInstanceAdmin: true, source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return { app, issue: issue!, agent: agent! };
  }


  function snapshot(issue: any) {
    return { updatedAt: issue.updatedAt.toISOString(), statusVersion: issue.statusVersion, title: issue.title,
      description: issue.description, projectId: issue.projectId, parentId: issue.parentId };
  }

  it("assigns a valid unassigned todo through the native route", async () => {
    const { app, issue, agent } = await fixture();
    const response = await request(app).patch(`/api/issues/${issue.id}`).send({ assigneeAgentId: agent.id, expectedDispatchSnapshot: snapshot(issue) });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const saved = await issueService(db).getById(issue.id);
    expect(saved).toMatchObject({ status: "todo", assigneeAgentId: agent.id, assigneeUserId: null });
    await vi.waitFor(() => expect(wakeup).toHaveBeenCalledWith(agent.id, expect.objectContaining({ source: "assignment", reason: "issue_assigned", payload: expect.objectContaining({ issueId: issue.id, mutation: "update" }) })));
  });

  it.each([{ title: "Stale edit" }, { assigneeAgentId: "agent" }, { assigneeUserId: "person" }])("rejects concurrent change at the row lock: %j", async (change) => {
    const { issue, agent } = await fixture();
    const [otherAgent] = await db.insert(agents).values({ companyId: issue.companyId, name: "Concurrent owner", role: "engineer", adapterType: "process", status: "paused" }).returning();
    const next = { ...change, ...(change.assigneeAgentId ? { assigneeAgentId: otherAgent!.id } : {}) };
    let release!: () => void;
    let ready!: () => void;
    const lockReady = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const editDb = createDb(temporary.connectionString, { maxConnections: 1 });
    const probeDb = createDb(temporary.connectionString, { maxConnections: 1 });
    let holderPid = 0;
    let edited: typeof issue;
    const edit = editDb.transaction(async tx => {
      [edited] = await tx.update(issues).set(next).where(eq(issues.id, issue.id)).returning();
      holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
      ready(); await gate;
    });
    await lockReady;
    const assignment = issueService(db).update(issue.id, { assigneeAgentId: agent.id, expectedDispatchSnapshot: snapshot(issue) }).then(value => ({ value }), error => ({ error }));
    let waiting = false;
    try {
      const deadline = Date.now() + 5000;
      while (!waiting && Date.now() < deadline) {
        const [result] = await probeDb.execute<{ waiting: boolean }>(sql`select exists (select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and ${holderPid} = any(pg_blocking_pids(pid))) as waiting`);
        waiting = result!.waiting;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally { release(); await edit; }
    const result = await assignment;
    expect(waiting).toBe(true);
    expect(result).toMatchObject({ error: { status: 409, details: { code: "dispatch_snapshot_changed" } } });
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved).toEqual(edited!);
  });

  it("preserves the guard through the public shared validator", async () => {
    const { app, issue, agent } = await fixture();
    const response = await request(app).patch(`/api/issues/${issue.id}`).send({
      assigneeAgentId: agent.id, expectedDispatchSnapshot: { ...snapshot(issue), title: "Stale snapshot" },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ code: "dispatch_snapshot_changed" });
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved).toEqual(issue);
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("rejects comment and status before route effects", async () => {
    const { app, issue, agent } = await fixture();
    for (const extra of [{ comment: "Do not send" }, { status: "in_progress" }, { assigneeUserId: null }]) {
      const response = await request(app).patch(`/api/issues/${issue.id}`).send({ assigneeAgentId: agent.id, expectedDispatchSnapshot: snapshot(issue), ...extra });
      expect(response.status).toBe(422);
    }
    const [saved] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(saved).toEqual(issue);
  });
});
