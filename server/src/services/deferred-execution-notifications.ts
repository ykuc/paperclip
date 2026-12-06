import { parseObject } from "@paperclipai/adapter-utils/server-utils";
import { parseSshProcessScope } from "@paperclipai/adapter-utils/ssh-process-scope";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

export type DeferredExecutionScope = { companyId: string; requestId?: string };
export type DeferredReceiptRecoveryOptions = {
  companyId?: string;
  requestId?: string;
  onError?: (error: unknown) => void;
  onDeferredDeadline?: (at: number) => void;
};

const ASSIGNMENT_WAKE_REASON = "issue_assigned";

export const assignmentWakePayloadSql =
  sql`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' = ${ASSIGNMENT_WAKE_REASON}`;

export function isAssignmentWakePayload(payload: Record<string, unknown> | null | undefined): boolean {
  const context = payload?._paperclipWakeContext;
  return context !== null && typeof context === "object" && !Array.isArray(context)
    && (context as Record<string, unknown>).wakeReason === ASSIGNMENT_WAKE_REASON;
}

const EXECUTION_STAGE_WAKE_REASONS = ["execution_review_requested", "execution_approval_requested", "execution_changes_requested"];
export function isExecutionStageWakeContext(context: Record<string, unknown>): boolean {
  return context.source === "issue.execution_stage" && EXECUTION_STAGE_WAKE_REASONS.includes(String(context.wakeReason));
}
export function hasSavedExecutionStageObligation(context: Record<string, unknown>): boolean {
  const saved = parseObject(context.executionStageObligation);
  return isExecutionStageWakeContext(context) && saved.version === 1 &&
    ["companyId", "issueId", "agentId", "sourceRunId", "stageId"].every(key => typeof saved[key] === "string") &&
    Number.isSafeInteger(saved.round) && Number.isSafeInteger(saved.statusVersion) &&
    (saved.decisionId === null || typeof saved.decisionId === "string");
}
export const executionStageWakePayloadSql = sql`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,executionStageObligation,version}' = '1'`;

/** Labels select a candidate; saved policy, task ownership and the exact
 * prepared SSH predecessor establish its obligation. Call inside the existing
 * issue lock at admission/promotion. There is no remote work or idle polling. */
export async function readExecutionStageWakeObligation(db: Db, input: {
  companyId: string; issueId: string; agentId: string; contextSnapshot: Record<string, unknown>; requireSaved?: boolean;
}): Promise<Record<string, unknown> | null> {
  const context = input.contextSnapshot;
  if (!isExecutionStageWakeContext(context) || typeof context.interruptedRunId !== "string" ||
      (input.requireSaved && !hasSavedExecutionStageObligation(context))) return null;
  const issue = await db.query.issues.findFirst({ where: (row, { and, eq }) => and(eq(row.companyId, input.companyId), eq(row.id, input.issueId)) });
  if (!issue || issue.companyId !== input.companyId || issue.id !== input.issueId ||
      issue.assigneeAgentId !== input.agentId || issue.assigneeUserId) return null;
  const state = parseObject(issue.executionState);
  const stage = parseObject(context.executionStage);
  const changesRequested = context.wakeReason === "execution_changes_requested";
  const principal = parseObject(changesRequested ? state.returnAssignee : state.currentParticipant);
  const expectedReason = changesRequested ? "execution_changes_requested"
    : state.currentStageType === "approval" ? "execution_approval_requested" : "execution_review_requested";
  if (state.status !== (changesRequested ? "changes_requested" : "pending") ||
      issue.status !== (changesRequested ? "in_progress" : "in_review") ||
      context.wakeReason !== expectedReason || principal.type !== "agent" || principal.agentId !== input.agentId ||
      typeof state.currentStageId !== "string" || stage.stageId !== state.currentStageId ||
      stage.stageType !== state.currentStageType || (state.lastDecisionId !== null && state.lastDecisionId !== undefined &&
        typeof state.lastDecisionId !== "string")) return null;
  const policyStages = parseObject(issue.executionPolicy).stages;
  const policyStage = Array.isArray(policyStages) ? policyStages.map(parseObject).find(row => row.id === state.currentStageId) : null;
  if (!policyStage || policyStage.type !== state.currentStageType || (!changesRequested &&
      (!Array.isArray(policyStage.participants) || !policyStage.participants.some(value => {
        const participant = parseObject(value); return participant.type === "agent" && participant.agentId === input.agentId;
      })))) return null;
  const source = await db.query.heartbeatRuns.findFirst({ where: (row, { and, eq }) => and(eq(row.companyId, input.companyId), eq(row.id, context.interruptedRunId as string)) });
  if (!source || source.companyId !== input.companyId || source.id !== context.interruptedRunId ||
      source.issueId !== input.issueId || source.agentId === input.agentId || source.status !== "cancelled" ||
      source.errorCode !== "issue_reassigned" || source.resultJson?.reassignmentStopConfirmed !== true ||
      typeof source.resultJson.issueMutationStopId !== "string") return null;
  const workspace = issue.executionWorkspaceId ? await db.query.executionWorkspaces.findFirst({
    where: (row, { and, eq }) => and(eq(row.companyId, input.companyId), eq(row.id, issue.executionWorkspaceId!)),
  }) : null;
  if (!workspace || workspace.companyId !== input.companyId || workspace.id !== issue.executionWorkspaceId ||
      !workspace.sourceIssueId || workspace.status !== "active") return null;
  const lease = await db.query.environmentLeases.findFirst({ where: (row, { and, eq }) => and(eq(row.companyId, input.companyId), eq(row.heartbeatRunId, source.id), eq(row.provider, "ssh")) });
  const prepared = parseObject(lease?.metadata?.preparedSshWorktree);
  const scope = parseSshProcessScope(lease?.metadata?.sshProcessScope);
  if (!lease || lease.provider !== "ssh" || lease.companyId !== input.companyId || lease.heartbeatRunId !== source.id ||
      lease.executionWorkspaceId !== issue.executionWorkspaceId || lease.metadata?.agentId !== source.agentId ||
      typeof lease.providerLeaseId !== "string" || !lease.providerLeaseId || prepared.logicalTaskId !== workspace.sourceIssueId ||
      prepared.companyId !== input.companyId || prepared.environmentId !== lease.environmentId ||
      prepared.executionWorkspaceId !== lease.executionWorkspaceId || !scope || scope.leaseId !== lease.id ||
      scope.runId !== source.id || scope.cwd !== lease.metadata?.remoteCwd || scope.cwd !== prepared.cwd) return null;
  const environmentId = lease.environmentId;
  if (!environmentId) return null;
  const environment = await db.query.environments.findFirst({ where: (row, { eq }) => eq(row.id, environmentId) });
  const configured = parseObject(parseObject(environment?.metadata).preparedSshWorktrees);
  const binding = parseObject(parseObject(configured.bindings)[workspace.sourceIssueId]);
  if (!environment || environment.status !== "active" || environment.driver !== "ssh" || configured.version !== 1 ||
      binding.companyId !== input.companyId || binding.logicalTaskId !== workspace.sourceIssueId ||
      !Array.isArray(binding.taskIds) || !binding.taskIds.includes(input.issueId) || binding.cwd !== scope.cwd) return null;
  const proof = { version: 1, companyId: input.companyId, issueId: input.issueId, agentId: input.agentId,
    sourceRunId: source.id, stageId: state.currentStageId, decisionId: state.lastDecisionId ?? null,
    round: state.changesRequestedCount ?? 0, statusVersion: issue.statusVersion,
    logicalTaskId: workspace.sourceIssueId, executionWorkspaceId: workspace.id };
  if (context.executionStageObligation !== undefined) {
    const saved = parseObject(context.executionStageObligation);
    if (Object.entries(proof).some(([key, value]) => saved[key] !== value)) return null;
  }
  return proof;
}

function hint(scope: DeferredExecutionScope) {
  return JSON.stringify({ companyId: scope.companyId, requestId: scope.requestId });
}

export async function notifyDeferredExecutionWork(tx: object, scope: DeferredExecutionScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.deferredExecutionReceipts, hint(scope));
}

/** The last gate holding one issue's saved wakes cleared (its run reached a
 * terminal status or released its environment). Hint each saved wake by id: a
 * company hint can wait out the worker's reconstruction interval, which left
 * a delivered-looking task with an unread message. */
export async function notifyDeferredWakesForIssue(tx: object, scope: { companyId: string; issueId: string }) {
  const wakes = await (tx as Pick<Db, "select">).select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, scope.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${scope.issueId}`,
  )).limit(25);
  for (const wake of wakes) await notifyDeferredExecutionWork(tx, { companyId: scope.companyId, requestId: wake.id });
}

export async function notifyNativeStatusWakeWork(tx: object, scope: DeferredExecutionScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeStatusWakeIntents, hint(scope));
}

export async function notifyTaskRetrySettlement(tx: object, scope: DeferredExecutionScope) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.taskRetryReceiptSettlement, hint(scope));
}

export async function notifyDeferredExecutionEligibility(tx: object, scope?: { companyId: string }) {
  // Only an actual continuation obligation may wake this passive worker.
  // Empty eligibility hints during idle drain must not keep maintenance active.
  const pending = await (tx as Pick<Db, "execute">).execute<{ pendingPreparationContinuation: boolean }>(sql`
    select exists (select 1 from issue_recovery_actions
      where evidence ? 'systemRecovery' and evidence#>>'{systemRecovery,state}' = 'complete'
        and evidence->>'bootstrapPreparationSettledAt' is not null
        and coalesce(evidence->>'bootstrapPreparationContinuation', 'pending') in ('pending', 'deferred')
        ${scope ? sql`and company_id = ${scope.companyId}::uuid` : sql``}
    ) as "pendingPreparationContinuation"`);
  if (pending[0]?.pendingPreparationContinuation === true)
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.workspaceRecovery, scope ? JSON.stringify({ companyId: scope.companyId }) : "*");
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeProcessSessions, scope ? JSON.stringify({ companyId: scope.companyId }) : "*");
  if (scope) {
    await notifyDeferredExecutionWork(tx, scope);
    await notifyNativeStatusWakeWork(tx, scope);
  } else {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.deferredExecutionReceipts, "*");
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.nativeStatusWakeIntents, "*");
  }
}
