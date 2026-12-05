import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, expect, it, vi } from "vitest";
import { issueRelations, issues } from "@paperclipai/db";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import { registerIssueRecoveryWork } from "./recovery/work.js";
const hooks = vi.hoisted(() => ({ run: vi.fn(async () => {}), pause: vi.fn(async () => null as object | null) }));
vi.mock("./initial-dispatch-command.js", async original => ({ ...await original<typeof import("./initial-dispatch-command.js")>(),
  createInitialDispatchCommand: () => hooks.run }));
vi.mock("./issue-tree-control.js", () => ({ issueTreeControlService: () => ({ getActivePauseHoldGate: hooks.pause }) }));
const company = "11111111-1111-4111-8111-111111111111", task = "22222222-2222-4222-8222-222222222222";
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); vi.unstubAllEnvs(); vi.useRealTimers(); hooks.run.mockClear(); hooks.pause.mockReset(); hooks.pause.mockResolvedValue(null); });
it("rechecks initial dispatch on boot and native committed task hints; skips pauses and blockers", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  vi.stubEnv("PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID", company);
  vi.stubEnv("PAPERCLIP_INITIAL_DISPATCH_COMMAND", '["/trusted/controller"]');
  const issue = { id: task, companyId: company, status: "todo", assigneeAgentId: null, assigneeUserId: null,
    executionRunId: null, checkoutRunId: null, conversationAgentId: null, conversationUserId: null, conversationState: null, hiddenAt: null };
  let blocked = false;
  const dialect = new PgDialect();
  const execute = vi.fn(async (query: any) => {
    if (dialect.sqlToQuery(query).sql.includes("pg_current_xact_id")) return [{ xid: "42" }];
    throw new Error("No saved pass");
  });
  const query = () => ({ from: (table: unknown) => ({ where: () => {
    const limit = async () => table === issues ? [issue] : table === issueRelations && blocked ? [{ id: task }] : [];
    return { limit, orderBy: () => ({ limit }) };
  } }) });
  const db: any = installDatabaseWorkSignals({ execute, select: query, selectDistinct: query,
    transaction: async (callback: (tx: any) => Promise<unknown>) => callback({ execute, select: query, transaction: db.transaction }) });
  const errors: unknown[] = [];
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: error => errors.push(error) });
  const worker = registerIssueRecoveryWork(db, coordinator, { stranded: async () => {}, orphanBlockers: async () => {},
    recoveryActions: async () => {}, dependencies: async () => ({ enqueueFailed: 0 }), locks: async () => {},
    watchdogs: async () => ({ incomplete: 0 }), schedulingSuppressed: async () => false }, () => true);
  stops.push(() => coordinator.stop(), () => worker.stop());
  await worker.ready;
  expect(errors).toEqual([]);
  expect(hooks.run).toHaveBeenCalledExactlyOnceWith(task);
  const notify = async (companyId = company) => { await db.transaction((tx: object) => notifyIssueRecovery(tx, { companyId, issueId: task }));
    await vi.advanceTimersByTimeAsync(31_000); };
  await notify(); expect(hooks.run).toHaveBeenCalledTimes(2);
  await notify("33333333-3333-4333-8333-333333333333"); expect(hooks.run).toHaveBeenCalledTimes(2);
  hooks.pause.mockResolvedValue({ holdId: task }); await notify(); expect(hooks.run).toHaveBeenCalledTimes(2);
  hooks.pause.mockResolvedValue(null); blocked = true; await notify(); expect(hooks.run).toHaveBeenCalledTimes(2);
  expect(errors).toEqual([]);
});
it("records only the configured company on boot so switching companies catches unchanged tasks", async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  const other = "33333333-3333-4333-8333-333333333333";
  const otherTask = "44444444-4444-4444-8444-444444444444";
  const companies = [company, other];
  const saved = new Set<string>();
  const dialect = new PgDialect();
  const execute = vi.fn(async (statement: any) => {
    const { sql, params } = dialect.sqlToQuery(statement);
    if (sql.includes("pg_current_xact_id")) return [{ xid: "42" }];
    if (sql.includes("insert into issue_recovery_full_passes") && params.includes("initial-dispatch")) {
      // Model the companies selected by the pass INSERT; an unrestricted
      // companies selector falsely records B even though only A was loaded.
      const selected = companies.filter(id => params.includes(id));
      for (const id of selected.length ? selected : companies) saved.add(id);
    }
    return [];
  });
  const query = () => ({ from: (table: unknown) => ({ where: (condition: any) => {
    const { params } = dialect.sqlToQuery(condition);
    const limit = async () => {
      const configured = process.env.PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID!;
      if (table !== issues || !params.includes(configured)) return [];
      if (params.includes("initial-dispatch") && saved.has(configured)) return [];
      return [{ id: configured === company ? task : otherTask, companyId: configured, status: "todo",
        assigneeAgentId: null, assigneeUserId: null, executionRunId: null, checkoutRunId: null,
        conversationAgentId: null, conversationUserId: null, conversationState: null, hiddenAt: null }];
    };
    return { limit, orderBy: () => ({ limit }) };
  } }) });
  // The fake implements the runtime query surface without a real SQL connection.
  const connection = { execute, select: query, selectDistinct: query };
  const db: any = installDatabaseWorkSignals(connection as unknown as Parameters<typeof installDatabaseWorkSignals>[0]);
  vi.stubEnv("PAPERCLIP_INITIAL_DISPATCH_COMMAND", '["/trusted/controller"]');
  const boot = async (companyId: string) => {
    vi.stubEnv("PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID", companyId);
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: error => errors.push(error) });
    const worker = registerIssueRecoveryWork(db, coordinator, { stranded: async () => {}, orphanBlockers: async () => {},
      recoveryActions: async () => {}, dependencies: async () => ({ enqueueFailed: 0 }), locks: async () => {},
      watchdogs: async () => ({ incomplete: 0 }), schedulingSuppressed: async () => false }, () => true);
    await worker.ready;
    await worker.stop(); await coordinator.stop(); expect(errors).toEqual([]);
  };
  await boot(company);
  expect([...saved]).toEqual([company]);
  expect(hooks.run).toHaveBeenCalledExactlyOnceWith(task);
  // No task row changes and still inside the full-pass freshness window.
  await boot(other);
  expect(hooks.run.mock.calls).toEqual([[task], [otherTask]]);
  expect(saved).toEqual(new Set(companies));
});
