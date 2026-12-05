import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray } from "drizzle-orm";
import {
  agentWakeupRequests, approvals, issueApprovals, issueRecoveryActions, issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";

export const SERVICE_RESULT_WAKE_REASON = "execution_service_result";
export const SERVICE_RESULT_OBSERVATION_KEY = "serviceResultObservation";

type Issue = Pick<typeof issues.$inferSelect, "id" | "companyId" | "assigneeAgentId" | "assigneeUserId" | "status"
  | "statusVersion" | "lastStatusDecisionId" | "unblockDescriptor">;

/** Actor fields are supplied by the authenticated route/internal caller, never the payload. */
export function isServiceResultOrigin(input: { reason?: string | null; requestedByActorType?: string | null;
  requestedByActorId?: string | null; manualUserWake?: boolean }) {
  return input.reason === SERVICE_RESULT_WAKE_REASON && Boolean(input.requestedByActorId)
    && (input.requestedByActorType === "system" || (input.requestedByActorType === "user" && input.manualUserWake === true));
}

/** This grants observation of a service result, never release of the current wait. */
export async function serviceResultObservation(tx: Db, issue: Issue, agentId: string): Promise<Record<string, unknown> | null> {
  const descriptor = parseObject(issue.unblockDescriptor);
  const owner = parseObject(descriptor.owner);
  const blockedOwnerWait = issue.status === "blocked" && owner.agentId === agentId
    && Object.keys(owner).every(key => key === "agentId")
    && typeof descriptor.action === "string" && Boolean(descriptor.action.trim());
  const parkedOwnerWork = issue.status === "backlog" && issue.unblockDescriptor === null;
  if (issue.assigneeAgentId !== agentId || issue.assigneeUserId || (!blockedOwnerWait && !parkedOwnerWork)) return null;
  const [approval] = await tx.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, and(
    eq(approvals.id, issueApprovals.approvalId), eq(approvals.companyId, issue.companyId),
  )).where(and(eq(issueApprovals.companyId, issue.companyId), eq(issueApprovals.issueId, issue.id),
    inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  if (approval) return null;
  const [interaction] = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, issue.companyId), eq(issueThreadInteractions.issueId, issue.id),
    eq(issueThreadInteractions.status, "pending"), activeIssueInteractionCondition())).limit(1);
  if (interaction) return null;
  const [recovery] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id),
    inArray(issueRecoveryActions.status, ["active", "escalated"]))).limit(1);
  if (recovery) return null;
  return { companyId: issue.companyId, issueId: issue.id, agentId,
    statusVersion: issue.statusVersion, lastStatusDecisionId: issue.lastStatusDecisionId,
    unblockDescriptor: issue.unblockDescriptor };
}

export async function verifyServiceResultObservation(tx: Db, input: {
  issue: Issue; agentId: string; runId: string; wakeupRequestId: string | null; context: Record<string, unknown>;
}) {
  if (input.context.wakeReason !== SERVICE_RESULT_WAKE_REASON || !input.wakeupRequestId) return false;
  const [receipt] = await tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.id, input.wakeupRequestId), eq(agentWakeupRequests.companyId, input.issue.companyId),
    eq(agentWakeupRequests.agentId, input.agentId), eq(agentWakeupRequests.runId, input.runId))).limit(1);
  if (!receipt || !["queued", "claimed"].includes(receipt.status) || !isServiceResultOrigin({ reason: receipt.reason,
    requestedByActorType: receipt.requestedByActorType ?? undefined, requestedByActorId: receipt.requestedByActorId,
    manualUserWake: receipt.payload?.manualUserWake === true })) return false;
  const current = await serviceResultObservation(tx, input.issue, input.agentId);
  return current !== null && isDeepStrictEqual(current, input.context[SERVICE_RESULT_OBSERVATION_KEY]);
}
