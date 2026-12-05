import { managedAiHomeEnvironment } from "@paperclipai/adapter-utils/managed-ai-runtime-env";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export class IsolatedRuntimeLaunchPolicyError extends Error {
  readonly code = "isolated_runtime_launch_policy_rejected";
  readonly permanent = true;
  constructor(reason: string) { super(`Isolated runtime launch policy rejected: ${reason}`); }
}

const loaderEnv = /^(?:LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|PYTHONPATH$|PYTHONHOME$|BASH_ENV$|ENV$|ZDOTDIR$|PERL5OPT$|PERL5LIB$|RUBYOPT$|RUBYLIB$|GIT_SSH(?:_COMMAND)?$|GIT_CONFIG(?:_|$)|GIT_EXEC_PATH$)/i;
function reject(reason: string): never { throw new IsolatedRuntimeLaunchPolicyError(reason); }

export function hasIsolatedRuntimeLaunchPolicy(agent: { runtimeConfig?: unknown }): boolean {
  return Object.hasOwn(object(agent.runtimeConfig), "isolatedRuntimeLaunchPolicy");
}

function rejectHostHooks(value: unknown): void {
  if (Array.isArray(value)) { value.forEach(rejectHostHooks); return; }
  for (const [key, child] of Object.entries(object(value))) {
    if (["provisionCommand", "runtimeProvisionCommand", "cleanupCommand", "teardownCommand"].includes(key) && child != null && child !== "") {
      reject("host workspace provisioning is not allowed");
    }
    if (["services", "runtimeServices"].includes(key) && Array.isArray(child) && child.length) reject("host workspace services are not allowed");
    if (typeof child === "object") rejectHostHooks(child);
  }
}

/** Opt-in launch fence, NOT a sandbox. The deployment owns the dispatcher and
 * isolation implementation. Always pass the original persisted agent, never a
 * task-merged runtimeConfig. No policy means unchanged legacy behavior.
 *
 * v1 pins command/cwd/extraArgs. Initial env must equal persisted adapter env;
 * final env may contain resolved secrets and trusted run identity injection.
 * Retained native execution contracts predate this fence and must be drained or
 * explicitly migrated to a fresh invocation, rather than replayed on the host.
 * The dispatcher owns GitHub publication; Core does not stage legacy host Git
 * helpers for it. Managed connection adoption and remote environment probes are
 * unsupported for these profiles; ordinary local lifecycle probes remain valid.
 */
export function assertIsolatedRuntimeLaunchPolicy(
  agent: { runtimeConfig?: unknown; adapterConfig?: unknown; adapterType?: string },
  config: Record<string, unknown>,
  options: { phase?: "initial" | "final"; retainedNativeExecutionInput?: unknown; workspaceInputs?: unknown[]; workspaceBindings?: unknown[]; workspaceMode?: string; adapterType?: string; managedHome?: string; scratchDir?: string } = {},
): void {
  const runtime = object(agent.runtimeConfig);
  if (!("isolatedRuntimeLaunchPolicy" in runtime)) return;
  const policy = object(runtime.isolatedRuntimeLaunchPolicy);
  if (policy.version !== 1 || typeof policy.command !== "string" || !isAbsolute(policy.command)
    || typeof policy.cwd !== "string" || !isAbsolute(policy.cwd)
    || !Array.isArray(policy.extraArgs) || !policy.extraArgs.every(value => typeof value === "string")) {
    reject("invalid persisted policy");
  }
  const persisted = object(agent.adapterConfig);
  if (persisted.command !== policy.command || persisted.cwd !== policy.cwd
    || !isDeepStrictEqual(persisted.extraArgs ?? [], policy.extraArgs)
    || (persisted.args != null && !isDeepStrictEqual(persisted.args, []))) reject("persisted dispatcher configuration changed");
  if (options.adapterType !== undefined && options.adapterType !== agent.adapterType) reject("adapter type changed");
  if (config.args != null && !isDeepStrictEqual(config.args, [])) reject("legacy argument aliases are not allowed");
  if (config.command !== policy.command || config.cwd !== policy.cwd
    || !isDeepStrictEqual(config.extraArgs ?? [], policy.extraArgs)) reject("dispatcher command, cwd or arguments changed");
  if (options.workspaceMode !== undefined && options.workspaceMode !== "agent_default") reject("host workspace mode requires explicit migration");
  for (const binding of options.workspaceBindings ?? []) {
    if (binding == null) continue;
    const retained = object(binding);
    const cwd = retained.cwd;
    if (cwd != null && cwd !== policy.cwd) reject("retained workspace cwd requires explicit migration");
    // Only the active, inert agent-default bootstrap record may be retained.
    // A closed/provisioned record can restore files during environment selection,
    // before the later dispatch fence has an opportunity to reject it.
    if ((retained.status != null && retained.status !== "active")
      || (retained.mode != null && retained.mode !== "adapter_managed")
      || (retained.providerType != null && retained.providerType !== "local_fs")
      || (retained.strategyType != null && retained.strategyType !== "project_primary")
      || (retained.id != null && cwd !== policy.cwd)) reject("retained workspace requires explicit migration");
    rejectHostHooks(binding);
  }
  if (options.retainedNativeExecutionInput != null) reject("retained native execution input requires explicit migration");
  if (Object.keys(object(config.workspaceStrategy)).length) reject("host workspace strategy is not allowed");
  rejectHostHooks(config);
  for (const input of options.workspaceInputs ?? []) rejectHostHooks(input);
  if (options.phase !== "final" && !isDeepStrictEqual(object(config.env), object(object(agent.adapterConfig).env))) {
    reject("task environment overrides are not allowed");
  }
  // These values can affect host helpers before the dispatcher starts. Only
  // the original profile may set them, never project/routine/environment merges.
  const originalEnv = { ...object(object(agent.adapterConfig).env), ...(options.managedHome ? managedAiHomeEnvironment(options.managedHome) : {}) };
  if (options.scratchDir && originalEnv.TMPDIR == null) originalEnv.TMPDIR = options.scratchDir;
  for (const key of ["PATH", "HOME", "SHELL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) {
    if (!isDeepStrictEqual(object(config.env)[key], originalEnv[key])) reject(`host process environment changed: ${key}`);
  }
  for (const env of [object(config.env), process.env]) {
    if (Object.keys(env).some(key => loaderEnv.test(key) && env[key] != null && env[key] !== "")) {
      reject("host interpreter loader environment is not allowed");
    }
  }
}
