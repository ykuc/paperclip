import { describe, expect, it } from "vitest";
import type { Environment, EnvironmentLease } from "@paperclipai/shared";
import { buildWorkspaceRealizationRecordFromDriverInput } from "./workspace-realization.js";

const environment = { id: "env", driver: "ssh" } as Environment;
function record(metadata: Record<string, unknown>) {
  return buildWorkspaceRealizationRecordFromDriverInput({
    environment,
    lease: { id: "lease", environmentId: "env", companyId: "company", executionWorkspaceId: "workspace", issueId: "task", heartbeatRunId: "run", provider: "ssh", providerLeaseId: "ssh://runtime/tasks/a", metadata } as EnvironmentLease,
    workspace: { localPath: "/host/staging", remotePath: "/untrusted", metadata: { mode: "in_place", authoritativeRoot: "/untrusted" } },
  });
}
describe("SSH prepared workspace realization", () => {
  it("propagates the lease-owned in-place authoritative root", () => {
    expect(record({ remoteCwd: "/tasks/a", workspaceRealization: { mode: "in_place", authoritativeRoot: "/tasks/a" } })).toMatchObject({ mode: "in_place", authoritativeRoot: "/tasks/a", remote: { path: "/tasks/a" }, leaseId: "lease", environmentId: "env", outboundRestorePaths: [] });
  });
  it("leaves ordinary SSH as copy despite model supplied workspace metadata", () => {
    expect(record({ remoteCwd: "/shared" })).toMatchObject({ mode: "copy", authoritativeRoot: "/host/staging", remote: { path: "/shared" } });
  });
});
