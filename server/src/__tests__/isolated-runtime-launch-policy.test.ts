import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsolatedRuntimeLaunchPolicy } from "../services/heartbeat/isolated-runtime-launch-policy.js";

const config = { command: "/trusted/dispatch", cwd: "/trusted/profile", extraArgs: [], env: { TOKEN: "secret-ref" } };
const agent = { adapterConfig: config, runtimeConfig: { isolatedRuntimeLaunchPolicy: {
  version: 1, command: config.command, cwd: config.cwd, extraArgs: [],
} } };
const check = (effective: Record<string, unknown> = config, retained?: unknown) =>
  assertIsolatedRuntimeLaunchPolicy(agent, effective, { retainedNativeExecutionInput: retained });

describe("isolated runtime prelaunch policy", () => {
  beforeEach(() => { for (const key of Object.keys(process.env).filter(key => /^(?:LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|GIT_CONFIG|GIT_SSH|GIT_EXEC_PATH)/.test(key))) vi.stubEnv(key, undefined); vi.stubEnv("NODE_PATH", undefined); });
  afterEach(() => vi.unstubAllEnvs());
  it("keeps opt-out legacy commands, hooks and retained input unchanged", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy({ runtimeConfig: {}, adapterConfig: {} },
      { command: "pi", workspaceStrategy: { provisionCommand: "host" } }, { retainedNativeExecutionInput: {} })).not.toThrow();
  });
  it("accepts canonical dispatcher and does not mutate its configuration", () => {
    expect(() => check()).not.toThrow();
    expect(config.command).toBe("/trusted/dispatch");
  });
  it.each([
    { command: "pi" }, { args: ["--extension", "/tmp/plugin"] }, { cwd: "/tmp/task" }, { extraArgs: ["--extension", "/tmp/plugin"] },
    { env: { TOKEN: "replacement" } }, { workspaceStrategy: { type: "git_worktree" } },
    { workspaceRuntime: { services: [{ command: "host" }] } },
    { provisionCommand: "touch /tmp/host" }, { runtimeProvisionCommand: "host" },
    { env: { NODE_OPTIONS: "--import=/tmp/plugin" } },
  ])("rejects stale or executable override before any host callback: %j", override => {
    const spawn = vi.fn();
    expect(() => { check({ ...config, ...override }); spawn(); }).toThrow(/isolated runtime/i);
    expect(spawn).not.toHaveBeenCalled();
  });
  it("rejects retained native input before recovery can restore a host hook", () => {
    expect(() => check(config, { workspace: { provisionCommand: "host" } })).toThrow(/retained/i);
  });
  it("revalidates final execution after trusted runtime env injection", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, { ...config, env: { TOKEN: "resolved", PAPERCLIP_RUN_ID: "run" } }, { phase: "final" })).not.toThrow();
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, { ...config, command: "pi" }, { phase: "final" })).toThrow();
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, { ...config, env: { DYLD_INSERT_LIBRARIES: "/tmp/lib" } }, { phase: "final" })).toThrow();
  });
  it.each(["PATH", "HOME", "GIT_SSH_COMMAND", "GIT_CONFIG_GLOBAL"])("rejects unsafe resolved environment %s before host helpers", key => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, { ...config, env: { [key]: "/tmp/untrusted" } }, { phase: "final" })).toThrow();
  });
  it("rejects executable project hooks even when agent_default strips workspace overrides", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, config, { workspaceInputs: [{ workspaceStrategy: { provisionCommand: "host" } }] })).toThrow();
  });
  it("rejects old task-session and workspace bindings before selection or preparation", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, config, { workspaceBindings: [{ cwd: "/old/host/worktree" }] })).toThrow(/retained workspace/);
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, config, { workspaceMode: "shared_workspace" })).toThrow(/workspace mode/);
  });
  it.each(["archived", "cleanup_failed"])("refuses retained %s workspace before it can reopen even at pinned cwd", status => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, config, { workspaceBindings: [{
      status, cwd: config.cwd, mode: "isolated_workspace", strategyType: "git_worktree", providerType: "local_fs",
    }] })).toThrow(/retained workspace/i);
  });
  it("allows a current active dispatcher workspace but not a provisioned legacy binding", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, config, { workspaceBindings: [{
      status: "active", cwd: config.cwd, mode: "adapter_managed", strategyType: "project_primary", providerType: "local_fs",
    }] })).not.toThrow();
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, config, { workspaceBindings: [{
      status: "active", cwd: config.cwd, mode: "isolated_workspace", strategyType: "git_worktree", providerType: "local_fs",
    }] })).toThrow(/retained workspace/i);
  });
  it("allows only explicitly server-created scratch and credential homes", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, { ...config, env: { TMPDIR: "/trusted/scratch" } },
      { phase: "final", scratchDir: "/trusted/scratch" })).not.toThrow();
    expect(() => assertIsolatedRuntimeLaunchPolicy(agent, { ...config, env: { TMPDIR: "/other" } },
      { phase: "final", scratchDir: "/trusted/scratch" })).toThrow();
  });
  it("does not let a canonical task override conceal a stale persisted command", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy({ ...agent, adapterConfig: { ...config, command: "pi" } }, config)).toThrow(/persisted/i);
  });
  it("fails closed for malformed opted-in policies", () => {
    expect(() => assertIsolatedRuntimeLaunchPolicy({ ...agent, runtimeConfig: { isolatedRuntimeLaunchPolicy: {} } }, config)).toThrow();
  });
});
