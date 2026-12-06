import { afterEach, describe, expect, it, vi } from "vitest";
import * as scope from "./ssh-process-scope.js";
import * as ssh from "./ssh.js";
import * as processes from "./server-utils.js";
import { runAdapterExecutionTargetProcess } from "./execution-target.js";
afterEach(() => vi.restoreAllMocks());

describe("native SSH process scope authority", () => {
  it("rejects incomplete, PID-only, and mismatched physical task identities", () => {
    expect(scope.parseSshProcessScope({ pid: 42 })).toBeNull();
    const valid = { version: 1, pid: 42, startTime: "1234", bootId: "b", uid: 1000, cwd: "/workspace/task-a", token: "a".repeat(64), leaseId: "lease-a", runId: "run-a" };
    expect(scope.parseSshProcessScope(valid)).toEqual(valid);
    expect(scope.parseSshProcessScope({ ...valid, pid: -42 })).toBeNull();
    expect(scope.parseSshProcessScope({ ...valid, cwd: "relative" })).toBeNull();
    expect(scope.parseSshProcessScope({ ...valid, startTime: "" })).toBeNull();
  });
});

describe("scoped SSH adapter invocation", () => {
  it("uses the controller cwd for the SSH client and emits stop only after scope verification", async () => {
    const pinned = { version: 1, pid: 42, startTime: "1234", bootId: "b", uid: 1000, cwd: "/workspace/task-a", token: "a".repeat(64), leaseId: "lease-a", runId: "run-a" } as const;
    const order: string[] = [];
    vi.spyOn(ssh, "buildSshSpawnTarget").mockResolvedValue({ command: "ssh", args: [], stdinPrefix: "", cleanup: async () => {} });
    const child = vi.spyOn(processes, "runChildProcess").mockResolvedValue({ exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "", pid: 12, startedAt: "now" });
    vi.spyOn(scope, "stopSshProcessScope").mockImplementation(async () => { order.push("verified-stop"); });
    const stopped = () => { order.push("callback"); };
    const target = { kind: "remote", transport: "ssh", leaseId: pinned.leaseId, remoteCwd: pinned.cwd, sshProcessScope: pinned, spec: { host: "fixture" } } as any;
    await runAdapterExecutionTargetProcess(pinned.runId, target, "provider", [], { cwd: "/unavailable-host-staging", env: {}, timeoutSec: 1, graceSec: .1, onLog: async () => {}, onProcessStopped: stopped });
    expect(child.mock.calls[0]?.[3].cwd).toBe(process.cwd());
    expect(order).toEqual(["verified-stop", "callback"]);
    await runAdapterExecutionTargetProcess("native-session-diagnostic-key", target, "provider", [], { cwd: "/unavailable-host-staging", env: {}, timeoutSec: 1, graceSec: .1, onLog: async () => {} });
    await expect(runAdapterExecutionTargetProcess(pinned.runId, { ...target, leaseId: "other-lease" }, "provider", [], { cwd: "/unavailable-host-staging", env: {}, timeoutSec: 1, graceSec: .1, onLog: async () => {} })).rejects.toThrow("lease authority");
    vi.mocked(scope.stopSshProcessScope).mockRejectedValue(new Error("scope unknown"));
    const unconfirmed = vi.fn();
    await expect(runAdapterExecutionTargetProcess(pinned.runId, target, "provider", [], { cwd: "/unavailable-host-staging", env: {}, timeoutSec: 1, graceSec: .1, onLog: async () => {}, onProcessStopped: unconfirmed })).rejects.toThrow("scope unknown");
    expect(unconfirmed).not.toHaveBeenCalled();
  });
});
