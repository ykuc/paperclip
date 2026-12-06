import { describe, expect, it } from "vitest";
import * as notifications from "./deferred-execution-notifications.js";
const participant = { type: "agent", agentId: "po", userId: null };
const scope = { version: 1, pid: 42, startTime: "1234", bootId: "boot", uid: 1000, cwd: "/workspace/task", token: "a".repeat(64), leaseId: "lease", runId: "source" };
const issue = { id: "task", companyId: "company", status: "in_review", statusVersion: 4, assigneeAgentId: "po", assigneeUserId: null, executionWorkspaceId: "workspace", executionPolicy: { stages: [{ id: "stage", type: "approval", participants: [participant] }] }, executionState: { status: "pending", currentStageId: "stage", currentStageType: "approval", currentParticipant: participant, lastDecisionId: "decision", changesRequestedCount: 1 } };
const source = { id: "source", companyId: "company", issueId: "task", agentId: "qa", status: "cancelled", errorCode: "issue_reassigned", resultJson: { reassignmentStopConfirmed: true, issueMutationStopId: "mutation" } };
const lease = { id: "lease", companyId: "company", environmentId: "environment", heartbeatRunId: "source", executionWorkspaceId: "workspace", provider: "ssh", providerLeaseId: "ssh://fixture/task", metadata: { agentId: "qa", remoteCwd: scope.cwd, sshProcessScope: scope, preparedSshWorktree: { cwd: scope.cwd, companyId: "company", environmentId: "environment", logicalTaskId: "task", executionWorkspaceId: "workspace" } } };
const input = { companyId: "company", issueId: "task", agentId: "po", contextSnapshot: { source: "issue.execution_stage", wakeReason: "execution_approval_requested", interruptedRunId: "source", executionStage: { stageId: "stage", stageType: "approval", currentParticipant: participant } } };
const workspace = { id: "workspace", companyId: "company", sourceIssueId: "task", status: "active" };
const environment = { id: "environment", driver: "ssh", status: "active", metadata: { preparedSshWorktrees: { version: 1, bindings: { task: { companyId: "company", logicalTaskId: "task", taskIds: ["task", "alias"], cwd: scope.cwd } } } } };
const db = (overrides: Record<string, unknown> = {}) => ({ query: Object.fromEntries(Object.entries({ issues: issue, heartbeatRuns: source, environmentLeases: lease, executionWorkspaces: workspace, environments: environment, ...overrides }).map(([key, value]) => [key, { findFirst: async () => value }])) });
describe("prepared SSH configured-stage deferred obligation", () => {
  it("derives the exact current stage/round/version from saved authority", async () => {
    expect(await notifications.readExecutionStageWakeObligation(db() as never, input)).toMatchObject({ version: 1, companyId: "company", issueId: "task", agentId: "po", sourceRunId: "source", stageId: "stage", decisionId: "decision", round: 1, statusVersion: 4 });
  });
  it.each([
    { issues: { ...issue, companyId: "foreign" } }, { issues: { ...issue, assigneeAgentId: "foreign" } },
    { issues: { ...issue, executionState: { ...issue.executionState, currentParticipant: { type: "agent", agentId: "foreign" } } } },
    { heartbeatRuns: { ...source, status: "running" } }, { heartbeatRuns: { ...source, resultJson: {} } },
    { heartbeatRuns: { ...source, companyId: "foreign" } }, { heartbeatRuns: { ...source, issueId: "foreign" } },
    { environmentLeases: null }, { environmentLeases: { ...lease, provider: "local" } },
  ])("does not turn forged labels into durable authority %s", async overrides => {
    expect(await notifications.readExecutionStageWakeObligation(db(overrides) as never, input)).toBeNull();
  });
  it("rejects a persisted obligation from an earlier round even when the same role returns", async () => {
    const proof = await notifications.readExecutionStageWakeObligation(db() as never, input);
    const stale = { ...input, contextSnapshot: { ...input.contextSnapshot, executionStageObligation: proof } };
    expect(await notifications.readExecutionStageWakeObligation(db({ issues: { ...issue, executionState: { ...issue.executionState, changesRequestedCount: 2 } } }) as never, stale)).toBeNull();
    expect(await notifications.readExecutionStageWakeObligation(db({ issues: { ...issue, statusVersion: 5 } }) as never, stale)).toBeNull();
  });
  it.each(["execution_review_requested", "execution_changes_requested"])("supports saved %s authority", async reason => {
    const rejecting = reason === "execution_changes_requested";
    const current = { ...issue, status: rejecting ? "in_progress" : "in_review", executionPolicy: { stages: [{ id: "stage", type: "review", participants: [participant] }] }, executionState: { ...issue.executionState, status: rejecting ? "changes_requested" : "pending", currentStageType: "review", returnAssignee: participant } };
    const contextSnapshot = { ...input.contextSnapshot, wakeReason: reason, executionStage: { ...input.contextSnapshot.executionStage, stageType: "review", returnAssignee: participant } };
    expect(await notifications.readExecutionStageWakeObligation(db({ issues: current }) as never, { ...input, contextSnapshot })).not.toBeNull();
  });
});

it("uses the saved physical task key for an enrolled review child alias", async () => {
  expect(await notifications.readExecutionStageWakeObligation(db({ issues: { ...issue, id: "alias" }, heartbeatRuns: { ...source, issueId: "alias" } }) as never, { ...input, issueId: "alias" })).toMatchObject({ issueId: "alias", logicalTaskId: "task" });
});
it("binds an initial review with no previous decision and never derives authority during promotion", async () => {
  expect(await notifications.readExecutionStageWakeObligation(db({ issues: { ...issue, executionState: { ...issue.executionState, lastDecisionId: null } } }) as never, input)).toMatchObject({ decisionId: null });
  expect(await notifications.readExecutionStageWakeObligation(db() as never, { ...input, requireSaved: true })).toBeNull();
});
