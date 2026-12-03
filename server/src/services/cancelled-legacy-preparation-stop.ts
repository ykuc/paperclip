import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { CONVERSATION_ADAPTER_TYPES } from "./conversation-continuation.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";

/** Proves non-dispatch, not process exit. These server-owned records survive
 * controller replacement, so no PID from the old process space is probed.
 * Bootstrap settlement is written under the dispatch fence by
 * settleCancelledLegacyPreparation. Repair suppression happens before the
 * adapter callback; require its independently bound host intent, no-work
 * accounting marker, and executor settlement rather than trusting its code.
 * Every retained execution/cleanup reference must agree in one DB snapshot.
 */
export async function hasCancelledLegacyPreparationStopProof(db: Db, run: typeof heartbeatRuns.$inferSelect): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.status !== "cancelled" || !run.startedAt || !run.finishedAt) return false;
  const recovery = run.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  const settledAt = typeof recovery?.preparationSettledAt === "string" ? new Date(recovery.preparationSettledAt) : null;
  const bootstrap = recovery?.kind === "bootstrap" && recovery.providerWorkStarted === false
    && settledAt !== null && Number.isFinite(settledAt.getTime()) && settledAt >= run.finishedAt;
  const suppressed = run.errorCode === "legacy_disposition_repair_suppressed"
    && run.usageJson?.accountingProviderWorkStarted === false;
  if (!bootstrap && !suppressed) return false;
  const proof = bootstrap ? sql`(
    ${heartbeatRuns.resultJson}#>>'{executionRecovery,kind}' = 'bootstrap'
    and ${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}' = 'false'::jsonb
    and ${heartbeatRuns.resultJson}#>>'{executionRecovery,preparationSettledAt}' = ${recovery!.preparationSettledAt as string}
    and ${heartbeatRuns.finishedAt} <= ${settledAt!.toISOString()}::timestamptz
  )` : sql`(
    ${heartbeatRuns.errorCode} = 'legacy_disposition_repair_suppressed'
    and ${heartbeatRuns.usageJson}->'accountingProviderWorkStarted' = 'false'::jsonb
    and exists (select 1 from ${heartbeatRunEvents} as intent
      where intent.company_id = ${heartbeatRuns.companyId} and intent.run_id = ${heartbeatRuns.id}
        and intent.agent_id = ${heartbeatRuns.agentId}
        and intent.event_type = 'legacy.case_handoff_cleanup_intent'
        and intent.stream = 'system' and intent.level = 'info'
        and intent.source_instance_id is null and intent.source_event_id is null and intent.source_seq is null
        and intent.source_payload_sha256 is null and intent.protocol_schema_version is null
        and intent.created_at between ${heartbeatRuns.startedAt} and ${heartbeatRuns.finishedAt}
        and intent.payload->>'schema' = 'paperclip.legacy-case-handoff-cleanup-intent.v1'
        and intent.payload->>'controllerBootId' = ${heartbeatRuns.controllerBootId}::text
        and intent.payload->>'runStartedAt' = ${run.startedAt.toISOString()}
        and intent.payload->>'issueId' = coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')
        and intent.payload->'processPid' = 'null'::jsonb
        and intent.payload->'processGroupId' = 'null'::jsonb
        and intent.payload->'processStartedAt' = 'null'::jsonb)
  )`;
  const [verified] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.agentId, run.agentId),
    eq(heartbeatRuns.runtimeMode, "legacy"), eq(heartbeatRuns.status, "cancelled"), eq(heartbeatRuns.executionStage, "settled"),
    eq(heartbeatRuns.startedAt, run.startedAt), isNotNull(heartbeatRuns.finishedAt), isNotNull(heartbeatRuns.controllerBootId),
    sql`${heartbeatRuns.startedAt} <= ${heartbeatRuns.finishedAt}`,
    isNull(heartbeatRuns.controllerLeaseExpiresAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.processHostHash), isNull(heartbeatRuns.sessionIdAfter), isNull(heartbeatRuns.externalRunId),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.nativePhase),
    inArray(sql`${heartbeatRuns.runnerProfileJson}#>>'{adapterDispatch,adapterType}'`, [...CONVERSATION_ADAPTER_TYPES]),
    sql`${heartbeatRuns.usageJson}#>'{budgetDispatch,handedOffAt}' is null`,
    sql`coalesce(${heartbeatRuns.resultJson}#>'{executionRecovery,providerWorkStarted}', 'false'::jsonb) = 'false'::jsonb
      and coalesce(${heartbeatRuns.nativeSourceCursors}, '{}'::jsonb) = '{}'::jsonb`,
    sql`${heartbeatRuns.resultJson}->'workspaceRestoreFailure' is null and ${heartbeatRuns.resultJson}->'workspaceRestoreRecovery' is null`,
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])`,
    // Workspace/session preparation can write stdout before dispatch. Its log
    // counters are not launch evidence; the retained execution events below are.
    isNull(heartbeatRuns.exitCode), isNull(heartbeatRuns.signal),
    proof,
    sql`exists (select 1 from ${heartbeatRunEvents} as settled
      where settled.company_id = ${heartbeatRuns.companyId} and settled.run_id = ${heartbeatRuns.id}
        and settled.agent_id = ${heartbeatRuns.agentId} and settled.event_type = 'lifecycle'
        and settled.stream = 'system' and settled.level = 'info' and settled.message = 'task.run.measured'
        and settled.source_instance_id is null and settled.source_event_id is null and settled.source_seq is null
        and settled.source_payload_sha256 is null and settled.protocol_schema_version is null
        and settled.created_at >= ${heartbeatRuns.finishedAt}
        and settled.created_at >= ${bootstrap ? settledAt!.toISOString() : run.finishedAt.toISOString()}::timestamptz
        and settled.payload->>'phase' = 'task.run.measured' and settled.payload->>'outcome' = 'cancelled'
        and settled.payload->'durableSettlement' = 'true'::jsonb)
      and not exists (select 1 from ${heartbeatRunEvents} where
        ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId), eq(heartbeatRunEvents.runId, heartbeatRuns.id),
          or(executionStartedEventPredicate(), isNotNull(heartbeatRunEvents.sourceInstanceId), isNotNull(heartbeatRunEvents.sourceSeq)))})`,
    sql`not exists (select 1 from ${nativeRunFinalizations} where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId}
      and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})
      and not exists (select 1 from ${nativeRunResults} where ${nativeRunResults.companyId} = ${heartbeatRuns.companyId}
      and ${nativeRunResults.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases} where ${environmentLeases.companyId} = ${heartbeatRuns.companyId}
      and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id}
      and (${environmentLeases.provider} is distinct from 'local' or ${environmentLeases.releasedAt} is null
        or ${environmentLeases.status} = 'pending_cleanup' or ${environmentLeases.cleanupStatus} = 'failed'
        or ${environmentLeases.metadata}->'pendingCleanupInFlight' = 'true'::jsonb))`,
  )).limit(1);
  return Boolean(verified);
}
