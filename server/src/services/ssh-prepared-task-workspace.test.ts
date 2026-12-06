import { describe, expect, it, vi } from "vitest";
import type { runSshCommand } from "@paperclipai/adapter-utils/ssh";
import { hasFinalPreparedSshStopReceipt, recordPreparedSshProviderStopped, resolvePreparedSshTaskWorkspace, samePreparedSshWorktree } from "./ssh-prepared-task-workspace.js";

const binding = { companyId: "company", logicalTaskId: "task", taskIds: ["task", "qa"], cwd: "/workspace/tasks/a", branch: "task/a" };
const metadata = { preparedSshWorktrees: { version: 1, root: "/workspace/tasks", commonGitDir: "/workspace/repositories/repo.git", bindings: { task: binding } } };
function fixture(overrides: Record<string, unknown> = {}) {
  const rows = {
    environments: { id: "env", driver: "ssh", status: "active", metadata },
    executionWorkspaces: { id: "workspace", companyId: "company", sourceIssueId: "task", status: "active" },
    issues: { id: "qa", companyId: "company", executionWorkspaceId: "workspace", executionRunId: "run" },
    heartbeatRuns: { id: "run", companyId: "company", agentId: "agent", status: "running" },
    environmentLeases: null,
    ...overrides,
  };
  const db = { query: Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, { findFirst: vi.fn(async () => value) }])) };
  const probe = vi.fn<typeof runSshCommand>(async () => ({ stdout: JSON.stringify({ cwd: binding.cwd, commonGitDir: metadata.preparedSshWorktrees.commonGitDir, branch: binding.branch }), stderr: "" }));
  return { db, probe };
}
const input = { environment: { id: "env" }, companyId: "company", executionWorkspaceId: "workspace", issueId: "qa", heartbeatRunId: "run", agentId: "agent" };
const resolve = (f: ReturnType<typeof fixture>, request = input) => resolvePreparedSshTaskWorkspace(f.db as never, request as never, {} as never, f.probe);

describe("operator-prepared SSH task workspace", () => {
  it("resolves a logical task stage to its prepared in-place root", async () => {
    const f = fixture();
    expect(await resolve(f)).toMatchObject({ cwd: binding.cwd, branch: binding.branch, logicalTaskId: "task" });
    expect(f.probe).toHaveBeenCalledOnce();
    expect(f.probe.mock.calls[0]?.[1]).toContain("/usr/bin/python3 -I -c");
    expect(f.probe.mock.calls[0]?.[2]).toMatchObject({ sourceProfiles: false });
  });
  it("keeps ordinary SSH copy-mode when the saved environment has no opt-in", async () => {
    const f = fixture({ environments: { id: "env", metadata: null } });
    expect(await resolve(f)).toBeNull();
    expect(f.probe).not.toHaveBeenCalled();
  });
  it.each([
    { executionWorkspaces: { companyId: "other", sourceIssueId: "task", status: "active" } },
    { issues: { companyId: "company", executionWorkspaceId: "workspace", executionRunId: "stale" } },
    { heartbeatRuns: { companyId: "company", agentId: "other", status: "running" } },
    { environmentLeases: { heartbeatRunId: "other-run" } },
    { environments: { id: "env", driver: "ssh", status: "active", metadata: { preparedSshWorktrees: { ...metadata.preparedSshWorktrees, bindings: {} } } } },
  ])("rejects foreign, stale or missing authority before remote access: %j", async (rows) => {
    const f = fixture(rows);
    await expect(resolve(f)).rejects.toThrow(/prepared SSH/i);
    expect(f.probe).not.toHaveBeenCalled();
  });
  it("rejects traversal and a remote identity mismatch", async () => {
    const f = fixture();
    f.probe.mockResolvedValue({ stdout: JSON.stringify({ cwd: "/escape", commonGitDir: "/wrong", branch: "wrong" }), stderr: "" });
    await expect(resolve(f)).rejects.toThrow(/prepared SSH/i);
    const traversed = fixture({ environments: { id: "env", driver: "ssh", status: "active", metadata: { preparedSshWorktrees: { ...metadata.preparedSshWorktrees, bindings: { task: { ...binding, cwd: "/workspace/tasks/../escape" } } } } } });
    await expect(resolve(traversed)).rejects.toThrow(/prepared SSH/i);
    expect(traversed.probe).not.toHaveBeenCalled();
  });
});

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PREPARED_SSH_PROBE } from "./ssh-prepared-task-workspace.js";
const exec = promisify(execFile);
it("validates real linked worktrees without touching staged or untracked changes; rejects symlink/store/branch mismatch", async () => {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "prepared-ssh-")));
  try {
    const store = path.join(temp, "repo.git"), root = path.join(temp, "tasks");
    await mkdir(root);
    await exec("git", ["init", "--bare", store]);
    // Seed the bare store without requiring the developer's global Git identity.
    const seed = path.join(temp, "seed");
    await exec("git", ["clone", store, seed]);
    await writeFile(path.join(seed, "file"), "base\n");
    await exec("git", ["-C", seed, "add", "file"]);
    await exec("git", ["-C", seed, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "seed"]);
    await exec("git", ["-C", seed, "push", "origin", "HEAD"]);
    const a = path.join(root, "a"), b = path.join(root, "b");
    await exec("git", ["--git-dir", store, "worktree", "add", "-b", "task/a", a, "HEAD"]);
    await exec("git", ["--git-dir", store, "worktree", "add", "-b", "task/b", b, "HEAD"]);
    await writeFile(path.join(a, "file"), "staged\n");
    await exec("git", ["-C", a, "add", "file"]);
    await writeFile(path.join(a, "untracked"), "keep");
    const probe = (overrides = {}) => exec("python3", ["-c", PREPARED_SSH_PROBE, JSON.stringify({ root, cwd: a, commonGitDir: store, branch: "task/a", ...overrides })]);
    expect(JSON.parse((await probe()).stdout).cwd).toBe(a);
    expect(JSON.parse((await probe({ cwd: b, branch: "task/b" })).stdout).cwd).toBe(b);
    await expect(probe({ commonGitDir: seed })).rejects.toThrow();
    await expect(probe({ branch: "task/b" })).rejects.toThrow();
    const link = path.join(root, "link"); await symlink(a, link);
    await expect(probe({ cwd: link })).rejects.toThrow();
    expect(await readFile(path.join(a, "untracked"), "utf8")).toBe("keep");
    expect((await exec("git", ["-C", a, "diff", "--cached", "--name-only"])).stdout.trim()).toBe("file");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

it("compares pinned JSONB identity independently of object key order", () => {
  expect(samePreparedSshWorktree({ cwd: "/a", companyId: "c" }, { companyId: "c", cwd: "/a" })).toBe(true);
  expect(samePreparedSshWorktree({ cwd: "/a" }, { cwd: "/b" })).toBe(false);
});

describe("prepared SSH host stop callback authority", () => {
  const scope = { version: 1, pid: 42, startTime: "1234", bootId: "boot", uid: 1000, cwd: binding.cwd, token: "a".repeat(64), leaseId: "lease", runId: "run" };
  function stoppedFixture(status = "running") {
    const lease = { id: "lease", companyId: "company", heartbeatRunId: "run", status: "active", provider: "ssh", providerLeaseId: "ssh://fixture/task", metadata: { preparedSshWorktree: binding, sshProcessScope: scope, remoteCwd: binding.cwd, agentId: "agent" } };
    const f = fixture({ environmentLeases: lease, heartbeatRuns: { id: "run", companyId: "company", agentId: "agent", status } });
    const write = vi.fn(async () => []);
    return { db: { ...f.db, update: vi.fn(() => ({ set: () => ({ where: write }) })) }, write };
  }
  const input = { companyId: "company", runId: "run", agentId: "agent", leaseId: "lease", scope };
  it("records a verified host callback after cancellation without granting execution", async () => {
    const f = stoppedFixture("cancelled");
    await expect(recordPreparedSshProviderStopped(f.db as never, input)).resolves.toBeUndefined();
    expect(f.write).toHaveBeenCalledOnce();
  });
  it.each([undefined, { ...scope, token: "b".repeat(64) }, { ...scope, startTime: "9999" }, { ...scope, bootId: "foreign" }])("rejects missing or stale observed scope %s before recording a receipt", async observed => {
    const f = stoppedFixture();
    await expect(recordPreparedSshProviderStopped(f.db as never, { ...input, scope: observed } as never)).rejects.toThrow("scope");
    expect(f.write).not.toHaveBeenCalled();
  });
});

describe("final prepared SSH cleanup receipt", () => {
  const receipt = { schema: "paperclip.remote-termination.v1", companyId: "company", runId: "run", leaseId: "lease", provider: "ssh", providerLeaseId: "ssh://fixture/task", state: "stopped", sshScopeState: "sealed" };
  const lease = { id: "lease", companyId: "company", heartbeatRunId: "run", provider: "ssh", providerLeaseId: "ssh://fixture/task", status: "released", cleanupStatus: "success", metadata: { preparedSshWorktree: binding, remoteExecutionTermination: receipt } };
  it.each(["released", "expired", "failed"])("recognizes already settled %s without changing its outcome", status => {
    expect(hasFinalPreparedSshStopReceipt({ ...lease, status })).toBe(true);
  });
  it.each([
    { ...lease, status: "active" }, { ...lease, status: "pending_cleanup" }, { ...lease, cleanupStatus: null },
    { ...lease, companyId: "foreign" }, { ...lease, heartbeatRunId: "foreign" }, { ...lease, providerLeaseId: "foreign" },
    { ...lease, metadata: { ...lease.metadata, remoteExecutionTermination: { ...receipt, sshScopeState: undefined } } },
  ])("refuses an unfinished or unbound receipt %s", value => {
    expect(hasFinalPreparedSshStopReceipt(value)).toBe(false);
  });
});
