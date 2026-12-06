import { parseSshProcessScope } from "@paperclipai/adapter-utils/ssh-process-scope";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { environmentLeases } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { hasBoundRemoteStopReceipt, remoteTerminationReceipt } from "./remote-execution-termination.js";
import { runSshCommand, shellQuote, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import type { EnvironmentDriverAcquireInput } from "./environment-runtime.js";

import { parseObject } from "@paperclipai/adapter-utils/server-utils";

/** A durable final receipt permits retry after the idle witness was disposed. */
export function hasFinalPreparedSshStopReceipt(lease: Parameters<typeof hasBoundRemoteStopReceipt>[0] & {
  status: string; cleanupStatus: string | null;
}): boolean {
  return Boolean(lease.metadata?.preparedSshWorktree &&
    ["released", "expired", "failed"].includes(lease.status) &&
    lease.cleanupStatus === "success" && hasBoundRemoteStopReceipt(lease) &&
    parseObject(lease.metadata.remoteExecutionTermination).sshScopeState === "sealed");
}

/** Disposal remains owed independently of the already verified provider stop. */
export function pendingPreparedSshDisposalCondition() {
  return and(eq(environmentLeases.provider, "ssh"), eq(environmentLeases.cleanupStatus, "success"),
    sql`${environmentLeases.metadata} ? 'preparedSshWorktree'`, inArray(environmentLeases.status, ["released", "expired", "failed"]),
    sql`${environmentLeases.metadata}->'remoteExecutionTermination'->>'sshScopeState' = 'sealed'`,
    sql`${environmentLeases.metadata}->'remoteExecutionTermination'->>'sshScopeDisposal' is distinct from 'complete'`);
}

/** Called only by the host adapter's verified provider-stop callback, never model input. */
export async function recordPreparedSshProviderStopped(db: Db, input: {
  companyId: string; runId: string; agentId: string; leaseId: string; scope: unknown;
}) {
  const lease = await db.query.environmentLeases.findFirst({ where: (row, { eq }) => eq(row.id, input.leaseId) });
  if (!lease?.metadata?.preparedSshWorktree) return;
  const run = await db.query.heartbeatRuns.findFirst({ where: (row, { eq }) => eq(row.id, input.runId) });
  if (
    lease.companyId !== input.companyId ||
    lease.heartbeatRunId !== input.runId ||
    lease.status !== "active" ||
    lease.provider !== "ssh" ||
    lease.metadata.agentId !== input.agentId ||
    !run ||
    run.companyId !== input.companyId ||
    run.agentId !== input.agentId
  ) throw new Error("Prepared SSH stop ownership changed.");
  // Admission may already have cancelled this run. A stop fact remains valid
  // only for the exact host target whose verified drain invoked this callback.
  const pinned = parseSshProcessScope(lease.metadata.sshProcessScope);
  const observed = parseSshProcessScope(input.scope);
  const scopeKeys = ["version", "pid", "startTime", "bootId", "uid", "cwd", "token", "leaseId", "runId"] as const;
  if (!pinned || !observed || pinned.leaseId !== lease.id || pinned.runId !== input.runId ||
      pinned.cwd !== lease.metadata.remoteCwd || scopeKeys.some(key => pinned[key] !== observed[key])) {
    throw new Error("Prepared SSH stop scope changed.");
  }
  const receipt = remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" });
  if (!receipt) throw new Error("Prepared SSH stop identity is missing.");
  await db.update(environmentLeases).set({ metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ remoteExecutionTermination: receipt })}::jsonb` })
    .where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, input.companyId),
      eq(environmentLeases.heartbeatRunId, input.runId), eq(environmentLeases.status, "active"),
      eq(environmentLeases.providerLeaseId, lease.providerLeaseId!)));
}
export function samePreparedSshWorktree(left: unknown, right: unknown): boolean {
  if (left == null || right == null) return left == null && right == null;
  const a = parseObject(left), b = parseObject(right);
  const keys = Object.keys(a);
  return keys.length > 0 && keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}
function fail(): never { throw new Error("Invalid or stale prepared SSH task workspace authority."); }
function canonicalPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value === "/" ||
    path.posix.normalize(value) !== value ||
    value.includes("\0")
  ) return fail();
  return value;
}

// Fixed, read-only probe. Operator metadata is JSON argv, never executable shell/Python.
// Requiring canonical paths rejects every symlink component, including a moved root/store.
export const PREPARED_SSH_PROBE = `import json,os,subprocess,sys
p=json.loads(sys.argv[1])
for k in ('root','cwd','commonGitDir'):
 if os.path.realpath(p[k]) != p[k] or not os.path.isdir(p[k]): raise RuntimeError('noncanonical prepared workspace')
if os.path.commonpath([p['root'],p['cwd']]) != p['root'] or p['root']==p['cwd']: raise RuntimeError('outside prepared root')
if not os.path.isfile(os.path.join(p['cwd'],'.git')) or os.path.islink(os.path.join(p['cwd'],'.git')): raise RuntimeError('not a linked worktree')
def git(*args): return subprocess.check_output(['/usr/bin/git','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-C',p['cwd'],*args],text=True).strip()
if git('rev-parse','--show-toplevel') != p['cwd']: raise RuntimeError('wrong worktree root')
common=os.path.realpath(git('rev-parse','--path-format=absolute','--git-common-dir'))
if os.path.realpath(git('rev-parse','--absolute-git-dir')) == common: raise RuntimeError('not a linked worktree')
branch=git('symbolic-ref','--short','HEAD')
if common != p['commonGitDir'] or branch != p['branch']: raise RuntimeError('wrong Git identity')
print(json.dumps(dict(cwd=p['cwd'],commonGitDir=common,branch=branch)))`;

/** Caller serializes acquire/realize with the native environment lease transaction. */
export async function resolvePreparedSshTaskWorkspace(
  db: Db,
  input: Pick<EnvironmentDriverAcquireInput, "environment" | "companyId" | "executionWorkspaceId" | "issueId" | "heartbeatRunId" | "agentId"> & { leaseId?: string; lockLogicalTask?: boolean },
  config: SshConnectionConfig,
  probe: typeof runSshCommand = runSshCommand,
) {
  // Re-read operator-owned metadata; ignore all caller/model workspace metadata.
  const environment = await db.query.environments.findFirst({ where: (row, { eq }) => eq(row.id, input.environment.id) });
  if (!environment) return fail();
  const raw = parseObject(environment.metadata).preparedSshWorktrees;
  if (raw === undefined) return null;
  const prepared = parseObject(raw);
  if (
    environment.driver !== "ssh" ||
    environment.status !== "active" ||
    prepared.version !== 1 ||
    !input.executionWorkspaceId ||
    !input.issueId ||
    !input.heartbeatRunId ||
    !input.agentId
  ) return fail();
  const workspace = await db.query.executionWorkspaces.findFirst({ where: (row, { eq }) => eq(row.id, input.executionWorkspaceId!) });
  if (
    !workspace ||
    workspace.companyId !== input.companyId ||
    workspace.status !== "active" ||
    !workspace.sourceIssueId
  ) return fail();
  const binding = parseObject(parseObject(prepared.bindings)[workspace.sourceIssueId]);
  if (binding.logicalTaskId !== workspace.sourceIssueId) return fail();
  if (input.lockLogicalTask) await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`prepared-ssh:${input.companyId}:${workspace.sourceIssueId}`}, 0))`);
  const root = canonicalPath(prepared.root), cwd = canonicalPath(binding.cwd), commonGitDir = canonicalPath(prepared.commonGitDir);
  if (
    !cwd.startsWith(`${root}/`) ||
    typeof binding.branch !== "string" ||
    !binding.branch ||
    binding.companyId !== input.companyId ||
    typeof binding.logicalTaskId !== "string" ||
    !Array.isArray(binding.taskIds) ||
    !binding.taskIds.includes(input.issueId)
  ) return fail();
  for (const [id, other] of Object.entries(parseObject(prepared.bindings))) {
    if (id !== workspace.sourceIssueId && (parseObject(other).cwd === cwd || parseObject(other).logicalTaskId === binding.logicalTaskId)) return fail();
  }
  const issue = await db.query.issues.findFirst({ where: (row, { eq }) => eq(row.id, input.issueId!) });
  const run = await db.query.heartbeatRuns.findFirst({ where: (row, { eq }) => eq(row.id, input.heartbeatRunId!) });
  if (
    !workspace ||
    workspace.companyId !== input.companyId ||
    workspace.status !== "active" ||
    workspace.sourceIssueId !== binding.logicalTaskId ||
    !issue ||
    issue.companyId !== input.companyId ||
    issue.executionWorkspaceId !== input.executionWorkspaceId ||
    issue.executionRunId !== input.heartbeatRunId ||
    !run ||
    run.companyId !== input.companyId ||
    run.agentId !== input.agentId ||
    run.status !== "running"
  ) return fail();
  // Unknown remote process outcomes remain blockers until native cleanup settles.
  const blocker = await db.query.environmentLeases.findFirst({
    where: (row, { and, eq, inArray, ne }) => and(
      eq(row.companyId, input.companyId),
      sql`${row.metadata}->'preparedSshWorktree'->>'logicalTaskId' = ${workspace.sourceIssueId}`,
      inArray(row.status, ["active", "pending_cleanup"]),
      input.leaseId ? ne(row.id, input.leaseId) : undefined,
    ),
  });
  if (blocker) return fail();
  const expected = { root, cwd, commonGitDir, branch: binding.branch };
  const result = await probe(config, `/usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null /usr/bin/python3 -I -c ${shellQuote(PREPARED_SSH_PROBE)} ${shellQuote(JSON.stringify(expected))}`, { timeoutMs: 15_000, sourceProfiles: false });
  let observed: Record<string, unknown>;
  try { observed = parseObject(JSON.parse(result.stdout)); } catch { return fail(); }
  if (
    observed.cwd !== cwd ||
    observed.commonGitDir !== commonGitDir ||
    observed.branch !== binding.branch
  ) return fail();
  return { ...expected, companyId: input.companyId, environmentId: environment.id, executionWorkspaceId: input.executionWorkspaceId, logicalTaskId: binding.logicalTaskId };
}
