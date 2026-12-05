import { describe, expect, it } from "vitest";
import { assertDispatchSnapshot, assertDispatchAssignmentOnly } from "../services/issue-dispatch-snapshot.js";

const snapshot = { updatedAt: "2026-12-03T00:00:00.000Z", statusVersion: 2, title: "Task", description: null, projectId: null, parentId: null };
const row = { ...snapshot, updatedAt: new Date(snapshot.updatedAt), status: "todo", assigneeAgentId: null, assigneeUserId: null, checkoutRunId: null, executionRunId: null, conversationAgentId: null, conversationUserId: null, conversationState: null };
describe("dispatch assignment snapshot", () => {
  it("accepts an ordinary unassigned todo", () => expect(() => assertDispatchSnapshot(row, snapshot)).not.toThrow());
  it.each([
    { title: "Edited" }, { description: "Edited" }, { updatedAt: new Date("2026-12-03T00:00:01Z") },
    { statusVersion: 3 }, { projectId: "new" }, { parentId: "new" }, { status: "in_progress" },
    { assigneeAgentId: "other" }, { assigneeUserId: "person" }, { checkoutRunId: "run" }, { executionRunId: "run" },
    { conversationAgentId: "agent" }, { conversationUserId: "person" }, { conversationState: "active" },
  ])("rejects changed or owned rows without takeover: %j", (change) => {
    expect(() => assertDispatchSnapshot({ ...row, ...change }, snapshot)).toThrowError(expect.objectContaining({ status: 409, details: { code: "dispatch_snapshot_changed" } }));
  });
  it("allows only a non-null agent assignment", () => {
    expect(() => assertDispatchAssignmentOnly({ assigneeAgentId: "agent", expectedDispatchSnapshot: snapshot })).not.toThrow();
    for (const extra of [{ status: "todo" }, { comment: "hello" }, { assigneeUserId: null }, { expectedStatusVersion: 2 }, { executionState: null }]) {
      expect(() => assertDispatchAssignmentOnly({ assigneeAgentId: "agent", expectedDispatchSnapshot: snapshot, ...extra })).toThrow();
    }
    expect(() => assertDispatchAssignmentOnly({ assigneeAgentId: null, expectedDispatchSnapshot: snapshot })).toThrow();
  });
});
