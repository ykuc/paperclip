import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialDispatchCommand, initialDispatchEligible, readInitialDispatchConfig } from "./initial-dispatch-command.js";
const company = "11111111-1111-4111-8111-111111111111";
const task = "22222222-2222-4222-8222-222222222222";
const config = { companyId: company, command: ["/usr/bin/node", "/trusted/controller.mjs"] };
const issue = { id: task, companyId: company, status: "todo", assigneeAgentId: null, assigneeUserId: null,
  checkoutRunId: null, executionRunId: null, conversationAgentId: null, conversationUserId: null, conversationState: null, hiddenAt: null };
afterEach(() => vi.useRealTimers());
describe("initial dispatch command", () => {
  it("defaults disabled and rejects partial or invalid operator settings", () => {
    for (const env of [{}, { PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID: company },
      { PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID: company, PAPERCLIP_INITIAL_DISPATCH_COMMAND: '["node"]' },
      { PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID: "foreign", PAPERCLIP_INITIAL_DISPATCH_COMMAND: '["/bin/node"]' }])
      expect(readInitialDispatchConfig(env)).toBeNull();
    expect(readInitialDispatchConfig({ PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID: company,
      PAPERCLIP_INITIAL_DISPATCH_COMMAND: JSON.stringify(config.command) })).toEqual(config);
  });
  it.each([{ companyId: "foreign" }, { assigneeAgentId: task }, { assigneeUserId: "user" },
    { status: "backlog" }, { status: "blocked" }, { executionRunId: task }, { checkoutRunId: task },
    { conversationState: "active" }, { hiddenAt: new Date() }, { id: "--evil" }])("skips ineligible task %j", changes => {
    expect(initialDispatchEligible({ ...issue, ...changes }, company)).toBe(false);
  });
  it("accepts only an unassigned todo task", () => expect(initialDispatchEligible(issue, company)).toBe(true));
  it("runs fixed argv plus task UUID without shell, stdin or captured output", async () => {
    const child = new EventEmitter();
    const spawn = vi.fn(() => child);
    const run = createInitialDispatchCommand(config, spawn as never, vi.fn());
    const pending = run(task);
    expect(spawn).toHaveBeenCalledWith(config.command[0], [config.command[1], "--task", task],
      expect.objectContaining({ shell: false, stdio: "ignore", timeout: 240_000, killSignal: "SIGKILL" }));
    child.emit("close", 0);
    await pending;
  });
  it("serializes commands and logs no child error details", async () => {
    const children: EventEmitter[] = [];
    const spawn = vi.fn(() => { const child = new EventEmitter(); children.push(child); return child; });
    const warn = vi.fn();
    const run = createInitialDispatchCommand(config, spawn as never, warn);
    const first = run(task); const second = run(task);
    expect(spawn).toHaveBeenCalledTimes(1);
    children[0]!.emit("error", new Error("secret"));
    // Error alone must not release the slot while the child is still alive.
    expect(spawn).toHaveBeenCalledTimes(1);
    children[0]!.emit("close", 1); await first;
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledTimes(2);
    children[1]!.emit("close", null, "SIGKILL"); await second;
    expect(warn.mock.calls).toEqual([["Initial dispatch command failed"], ["Initial dispatch command failed"]]);
  });
});
