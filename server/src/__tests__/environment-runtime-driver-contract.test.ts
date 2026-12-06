import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  buildSshEnvLabFixtureConfig,
  getSshEnvLabSupport,
  startSshEnvLabFixture,
  stopSshEnvLabFixture,
} from "@paperclipai/adapter-utils/ssh";
import {
  agents,
  companies,
  companySecretVersions,
  companySecrets,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
} from "@paperclipai/db";
import type { Environment, EnvironmentDriver } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";
import * as sshScopes from "@paperclipai/adapter-utils/ssh-process-scope";
import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { nextEnvironmentCleanupAt } from "../services/environment-cleanup-state.js";
import { hasPendingRunCleanup } from "../services/execution-blocker.js";
import { secretService } from "../services/secrets.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const sshFixtureSupport = await getSshEnvLabSupport();

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping environment runtime driver contract tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

interface RuntimeContractCase {
  name: string;
  driver: EnvironmentDriver;
  config: Record<string, unknown>;
  setup?: () => Promise<() => Promise<void>>;
  expectLease: (lease: {
    providerLeaseId: string | null;
    metadata: Record<string, unknown> | null;
  }, environment: Environment) => void;
}

describeEmbeddedPostgres("environment runtime driver contract", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const fixtureRoots: string[] = [];

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("environment-runtime-contract");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterEach(async () => {
    while (fixtureRoots.length > 0) {
      const root = fixtureRoots.pop();
      if (!root) continue;
      await stopSshEnvLabFixture(path.join(root, "state.json")).catch(() => undefined);
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(environmentLeases);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(environments);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
  });

  async function seedEnvironment(input: {
    driver: EnvironmentDriver;
    config: Record<string, unknown>;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    const runId = randomUUID();
    const now = new Date();
    let config = input.config;

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Contract Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });
    if (typeof config.privateKey === "string" && config.privateKey.length > 0) {
      const secret = await secretService(db).create(companyId, {
        name: `environment-contract-private-key-${randomUUID()}`,
        provider: "local_encrypted",
        value: config.privateKey,
      });
      await secretService(db).createBinding({
        companyId,
        secretId: secret.id,
        targetType: "environment",
        targetId: environmentId,
        configPath: "privateKeySecretRef",
      });
      config = {
        ...config,
        privateKey: null,
        privateKeySecretRef: {
          type: "secret_ref",
          secretId: secret.id,
          version: "latest",
        },
      };
    }
    const existingLocal =
      input.driver === "local"
        ? await db.query.environments.findFirst({
            where: (environment, { eq }) => eq(environment.driver, "local"),
          })
        : null;
    const resolvedEnvironmentId = existingLocal?.id ?? environmentId;
    if (!existingLocal) {
      await db.insert(environments).values({
        id: resolvedEnvironmentId,
        name: `${input.driver} contract`,
        driver: input.driver,
        status: "active",
        config,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      config = (existingLocal.config as Record<string, unknown> | null) ?? {};
    }
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "manual",
      status: "running",
      createdAt: now,
      updatedAt: now,
    });

    return {
      companyId,
      issueId: null,
      runId,
      environment: {
        id: resolvedEnvironmentId,
        name: `${input.driver} contract`,
        description: null,
        driver: input.driver,
        status: "active",
        config,
        envVars: {},
        metadata: null,
        createdAt: now,
        updatedAt: now,
      } satisfies Environment,
    };
  }

  it("settles native cleanup through the SSH bookkeeping release contract", async () => {
    const { companyId, environment, runId } = await seedEnvironment({ driver: "ssh", config: {} });
    const lease = await environmentService(db).acquireLease({ companyId, environmentId: environment.id,
      heartbeatRunId: runId, provider: "ssh", providerLeaseId: "ssh://worker@example.invalid:22/workspace",
      metadata: { driver: "ssh" },
    });
    await db.update(heartbeatRuns).set({ status: "succeeded", runtimeMode: "native", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId));
    expect(await hasPendingRunCleanup(db, companyId, runId)).toBe(true);
    const released = await environmentRuntimeService(db).releaseRunLeases(runId);
    expect(released).toHaveLength(1);
    expect(released[0]?.lease).toMatchObject({ id: lease.id, status: "released", cleanupStatus: null });
    expect(released[0]?.lease.releasedAt).not.toBeNull();
    expect(await hasPendingRunCleanup(db, companyId, runId)).toBe(false);
  });

  it.each((process.env.PAPERCLIP_SSH_SCOPE_DOCKER_IMAGE ? [false, true] : [false]).flatMap(linux => ["release", "destroy"].flatMap(action => ["retry", "recovery"].map(route => ({ linux, action, route })))))("recovers disposal after release persisted its sealed stop receipt ($linux/$action/$route)", async ({ linux, action, route }) => {
    const container = `paperclip-disposal-${randomUUID()}`;
    const docker = async (...args: string[]) => await promisify(execFile)("docker", args, { timeout: 20_000, maxBuffer: 1024 * 1024 });
    const operation = async (mode: string, value: unknown) => (await docker("exec", container, "/usr/bin/python3", "-I", "-c", sshScopes.SSH_PROCESS_SCOPE_PROGRAM, mode, JSON.stringify(value))).stdout.trim();
    const alive = async (pid: number) => (await docker("exec", container, "/usr/bin/python3", "-c", "import os,sys; f='/proc/'+sys.argv[1]+'/stat'; print(os.path.exists(f) and open(f).read().rsplit(')',1)[1].split()[0]!='Z')", String(pid))).stdout.trim() === "True";
    const clients: Array<ReturnType<typeof spawn>> = [];
    let b: sshScopes.SshProcessScope | null = null;
    let bpid = 0, apid = 0;
    let linuxStarted = false;
    let restoreStop = () => {};
    const launch = async (scope: sshScopes.SshProcessScope) => {
      const child = spawn("docker", ["exec", "-i", container, "/usr/bin/python3", "-I", "-c", sshScopes.SSH_PROCESS_SCOPE_PROGRAM, "client", JSON.stringify({ ...scope, argv: ["/usr/bin/python3", "-u", "-c", "import os,time; print(os.getpid(),flush=True); time.sleep(200)"], env: {} })]);
      clients.push(child); child.stdin!.end(); child.stderr!.resume();
      return await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("scope client readiness timed out")), 10_000);
        child.stdout!.once("data", data => { clearTimeout(timeout); resolve(Number(String(data).trim())); });
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.once("close", () => { clearTimeout(timeout); reject(new Error("scope client ended before readiness")); });
      });
    };
    const { companyId, environment, runId } = await seedEnvironment({ driver: "ssh", config: {
      host: "scope.invalid", port: 22, username: "node", remoteWorkspacePath: "/tmp",
    } });
    const svc = environmentService(db);
    const lease = await svc.acquireLease({ companyId, environmentId: environment.id, heartbeatRunId: runId,
      provider: "ssh", providerLeaseId: "ssh://node@scope.invalid:22/tmp", metadata: {
        driver: "ssh", host: "scope.invalid", port: 22, username: "node", remoteCwd: "/tmp",
        preparedSshWorktree: { logicalTaskId: "task" },
      } });
    let scope: sshScopes.SshProcessScope = { version: 1, pid: 42, startTime: "123", bootId: "boot", uid: 1000,
      cwd: "/tmp", token: "a".repeat(64), leaseId: lease.id, runId };
    try {
      if (linux) {
        await docker("run", "--rm", "-d", "--name", container, "--network", "none", "--user", "node", "--entrypoint", "/bin/sleep", process.env.PAPERCLIP_SSH_SCOPE_DOCKER_IMAGE!, "300");
        linuxStarted = true;
        scope = JSON.parse(await operation("prepare", { ...scope, token: "a".repeat(64) }));
        b = JSON.parse(await operation("prepare", { ...scope, token: "b".repeat(64), leaseId: randomUUID(), runId: randomUUID() }));
        apid = await launch(scope); bpid = await launch(b!);
      }
      await svc.updateLeaseMetadata(lease.id, { ...lease.metadata, sshProcessScope: scope,
        remoteExecutionTermination: remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" }) });
      let fail = true;
      const stop = vi.spyOn(sshScopes, "stopSshProcessScope").mockImplementation(async (_config, _scope, _grace, mode) => {
        if (mode === "dispose") {
          expect((await svc.getLeaseById(lease.id))?.metadata?.remoteExecutionTermination).toMatchObject({ sshScopeState: "sealed" });
          if (fail) throw new Error("lost disposal transport");
        }
        if (linux) await operation(mode ?? "stop", _scope);
      });
      restoreStop = () => stop.mockRestore();
      const runtime = environmentRuntimeService(db);
      expect(await runtime.releaseRunLeases(runId, "released", undefined, action === "destroy" ? "destroy" : undefined)).toHaveLength(1);
      let saved = (await svc.getLeaseById(lease.id))!;
      expect(saved).toMatchObject({ status: "released", cleanupStatus: "success", metadata: {
        remoteExecutionTermination: { state: "stopped", sshScopeState: "sealed", sshScopeDisposal: "pending" },
      } });
      expect(await nextEnvironmentCleanupAt(db)).not.toBeNull();
      if (linux) { expect(await alive(apid)).toBe(false); expect(await alive(scope.pid)).toBe(true); expect(await alive(bpid)).toBe(true); }
      fail = false;
      // A fresh runtime proves recovery reads durable released rows, not memory.
      if (route === "recovery") await environmentRuntimeService(db).flushDeferredOrphanCleanups();
      else expect(await environmentRuntimeService(db).releaseRunLeases(runId, "released", undefined, action === "destroy" ? "destroy" : undefined)).toHaveLength(1);
      saved = (await svc.getLeaseById(lease.id))!;
      expect(saved.metadata?.remoteExecutionTermination).toMatchObject({ sshScopeState: "sealed", sshScopeDisposal: "complete" });
      expect(await nextEnvironmentCleanupAt(db)).toBeNull();
      if (linux) {
        expect(await alive(scope.pid)).toBe(false); expect(await alive(bpid)).toBe(true);
        expect(await operation("dispose", scope)).toBe("stopped");
        await expect(operation("dispose", { ...b, startTime: String(BigInt(b!.startTime) + 1n) })).rejects.toThrow();
        expect(await alive(bpid)).toBe(true);
      }
      const calls = stop.mock.calls.length;
      await runtime.releaseRunLeases(runId);
      await runtime.flushDeferredOrphanCleanups();
      expect(stop.mock.calls).toHaveLength(calls);
    } finally {
      restoreStop();
      if (linuxStarted) { await docker("rm", "--force", container); await Promise.all(clients.map(child => new Promise<void>(resolve => { if (child.exitCode !== null) resolve(); else child.once("close", () => resolve()); }))); }
    }
  }, 60_000);

  async function runContract(testCase: RuntimeContractCase) {
    const cleanup = await testCase.setup?.();
    try {
      const runtime = environmentRuntimeService(db);
      const { companyId, environment, issueId, runId } = await seedEnvironment({
        driver: testCase.driver,
        config: testCase.config,
      });

      const acquired = await runtime.acquireRunLease({
        companyId,
        environment,
        issueId,
        heartbeatRunId: runId,
        persistedExecutionWorkspace: null,
      });

      expect(acquired.environment.id).toBe(environment.id);
      expect(acquired.lease.companyId).toBe(companyId);
      expect(acquired.lease.environmentId).toBe(environment.id);
      expect(acquired.lease.issueId).toBeNull();
      expect(acquired.lease.heartbeatRunId).toBe(runId);
      expect(acquired.lease.status).toBe("active");
      expect(acquired.leaseContext).toEqual({
        executionWorkspaceId: null,
        executionWorkspaceMode: null,
      });
      expect(acquired.lease.metadata).toMatchObject({
        driver: testCase.driver,
        executionWorkspaceMode: null,
      });
      testCase.expectLease(acquired.lease, environment);

      const released = await runtime.releaseRunLeases(runId);

      expect(released).toHaveLength(1);
      expect(released[0]?.environment.id).toBe(environment.id);
      expect(released[0]?.lease.id).toBe(acquired.lease.id);
      expect(released[0]?.lease.status).toBe("released");

      const activeRows = await db
        .select()
        .from(environmentLeases)
        .where(eq(environmentLeases.status, "active"));
      expect(activeRows).toHaveLength(0);
      await expect(runtime.releaseRunLeases(runId)).resolves.toEqual([]);
    } finally {
      await cleanup?.();
    }
  }

  const contractCases: RuntimeContractCase[] = [
    {
      name: "local",
      driver: "local",
      config: {},
      expectLease: (lease) => {
        expect(lease.providerLeaseId).toBeNull();
      },
    },
    {
      name: "fake sandbox",
      driver: "sandbox",
      config: {
        provider: "fake",
        image: "ubuntu:24.04",
        reuseLease: false,
      },
      expectLease: (lease) => {
        expect(lease.providerLeaseId).toMatch(/^sandbox:\/\/fake\/[0-9a-f-]+\/[0-9a-f-]+$/);
        expect(lease.metadata).toMatchObject({
          provider: "fake",
          image: "ubuntu:24.04",
          reuseLease: false,
        });
      },
    },
  ];

  for (const testCase of contractCases) {
    it(`${testCase.name} satisfies the acquire/release host contract`, async () => {
      await runContract(testCase);
    });
  }

  it("SSH satisfies the acquire/release host contract", async () => {
    if (!sshFixtureSupport.supported) {
      console.warn(`Skipping SSH driver contract test: ${sshFixtureSupport.reason ?? "unsupported environment"}`);
      return;
    }

    const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-env-runtime-contract-ssh-"));
    fixtureRoots.push(fixtureRoot);
    const fixture = await startSshEnvLabFixture({ statePath: path.join(fixtureRoot, "state.json") });
    const sshConfig = await buildSshEnvLabFixtureConfig(fixture);

    await runContract({
      name: "ssh",
      driver: "ssh",
      config: { ...sshConfig },
      expectLease: (lease) => {
        expect(lease.providerLeaseId).toContain(`ssh://${sshConfig.username}@${sshConfig.host}:${sshConfig.port}`);
        expect(lease.metadata).toMatchObject({
          host: sshConfig.host,
          port: sshConfig.port,
          username: sshConfig.username,
          remoteWorkspacePath: sshConfig.remoteWorkspacePath,
          remoteCwd: sshConfig.remoteWorkspacePath,
        });
      },
    });
  });
});
