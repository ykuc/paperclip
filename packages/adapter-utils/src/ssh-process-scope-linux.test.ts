import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SSH_PROCESS_SCOPE_PROGRAM, type SshProcessScope } from "./ssh-process-scope.js";

const exec = promisify(execFile);
const image = process.env.PAPERCLIP_SSH_SCOPE_DOCKER_IMAGE;
const container = `paperclip-ssh-scope-${randomUUID()}`;
const docker = async (...args: string[]) => await exec("docker", args, { timeout: 20_000, maxBuffer: 1024 * 1024 });
const operation = async (mode: string, scope: unknown) => (await docker("exec", container, "/usr/bin/python3", "-I", "-c", SSH_PROCESS_SCOPE_PROGRAM, mode, JSON.stringify(scope))).stdout.trim();
const prepare = async (launchTimeoutSec = 120): Promise<SshProcessScope> => JSON.parse(await operation("prepare", {
  cwd: "/tmp", token: randomUUID().replaceAll("-", "").repeat(2), leaseId: randomUUID(), runId: randomUUID(), launchTimeoutSec,
}));
const alive = async (pid: number) => (await docker("exec", container, "/usr/bin/python3", "-I", "-c", "import os,sys; f='/proc/'+sys.argv[1]+'/stat'; print(os.path.exists(f) and open(f).read().rsplit(')',1)[1].split()[0]!='Z')", String(pid))).stdout.trim() === "True";
function launch(scope: SshProcessScope, program: string) {
  const child = spawn("docker", ["exec", "-i", container, "/usr/bin/python3", "-I", "-c", SSH_PROCESS_SCOPE_PROGRAM, "client", JSON.stringify({ ...scope, argv: ["/usr/bin/python3", "-u", "-c", program], env: {} })], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end();
  let output = "";
  let errors = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { errors += String(chunk); });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  return { child, exited, output: () => output, errors: () => errors };
}
async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (true) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error("SSH scope fixture readiness timed out");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

// Opt-in real kernel boundary; the standard suite needs neither Docker nor
// Python. The caller supplies an immutable local image with Python and node.
describe.skipIf(!image)("native SSH Linux process scope", () => {
  beforeAll(async () => { await docker("run", "--rm", "-d", "--name", container, "--network", "none", "--user", "node", "--entrypoint", "/bin/sleep", image!, "300"); });
  afterAll(async () => { await docker("rm", "--force", container); });

  it("stops normal and double-fork setsid descendants, preserves B, and retries a lost stop acknowledgement", async () => {
    const a = await prepare(), b = await prepare();
    const marker = `/tmp/detached-${randomUUID()}`;
    const first = launch(a, `import os,time\nchild=os.fork()\nif child==0:\n os.setsid()\n child=os.fork()\n if child: os._exit(0)\n open(${JSON.stringify(marker)},'w').write(str(os.getpid()))\n time.sleep(200)\n os._exit(0)\nprint(os.getpid(),flush=True)\ntime.sleep(200)`);
    const second = launch(b, "import os,time; print(os.getpid(),flush=True); time.sleep(200)");
    const apid = Number(await until(async () => first.output().trim(), Boolean));
    const bpid = Number(await until(async () => second.output().trim(), Boolean));
    const detached = Number(await until(async () => (await docker("exec", container, "/bin/sh", "-c", `test ! -f ${marker} || cat ${marker}`)).stdout.trim(), Boolean));
    await expect(operation("stop", { ...a, startTime: String(BigInt(a.startTime) + 1n) })).rejects.toThrow();
    await expect(operation("stop", { ...a, bootId: randomUUID() })).rejects.toThrow();
    expect(await alive(apid)).toBe(true);
    expect(await alive(detached)).toBe(true);
    expect(await operation("stop", { ...a, graceSec: .05 })).toBe("stopped");
    expect(await alive(apid)).toBe(false);
    expect(await alive(detached)).toBe(false);
    expect(await alive(bpid)).toBe(true);
    expect(await operation("stop", { ...a, graceSec: .05 })).toBe("stopped");
    await operation("dispose", a);
    // Lost acknowledgement: exact absence is sufficient only for disposal.
    expect(await operation("dispose", a)).toBe("stopped");
    await expect(operation("dispose", { ...b, startTime: String(BigInt(b.startTime) + 1n) })).rejects.toThrow();
    expect(await alive(bpid)).toBe(true);
    await operation("stop", { ...b, graceSec: .05 });
    await operation("dispose", b);
    await Promise.all([first.exited, second.exited]);
  }, 30_000);

  it("tolerates process disappearance during proc enumeration and fails closed for other inspection errors", async () => {
    const a = await prepare(), b = await prepare();
    const first = launch(a, "import os,time; print(os.getpid(),flush=True); time.sleep(200)");
    const second = launch(b, "import os,time; print(os.getpid(),flush=True); time.sleep(200)");
    const apid = Number(await until(async () => first.output().trim(), Boolean));
    const bpid = Number(await until(async () => second.output().trim(), Boolean));
    // The inspecting Python process is always listed in /proc. Make its stat
    // read fail exactly as a process disappearing after listdir would, while
    // leaving the actual owned and unrelated provider processes untouched.
    const inspect = async (code: number) => docker("exec", container, "/usr/bin/python3", "-I", "-c", String.raw`import builtins,os,sys
original_open=builtins.open
def raced_open(name,*args,**kwargs):
 if name=='/proc/%d/stat'%os.getpid():
  sys.stderr.write('injected-proc-inspection-error\n')
  raise OSError(${code},'injected process inspection race')
 return original_open(name,*args,**kwargs)
builtins.open=raced_open
` + SSH_PROCESS_SCOPE_PROGRAM, "drain", JSON.stringify({ ...a, graceSec: .05 }));
    try {
      for (const code of [13, 1, 5]) { // EACCES, EPERM, EIO are not absence.
        await expect(inspect(code)).rejects.toThrow("injected process inspection race");
        expect(await alive(apid)).toBe(true);
        expect(await alive(bpid)).toBe(true);
      }
      for (const code of [3, 2]) { // ESRCH and ENOENT both mean gone.
        const result = await inspect(code);
        expect(result.stderr).toContain("injected-proc-inspection-error");
        expect(result.stdout.trim()).toBe("stopped");
        expect(await alive(apid)).toBe(false);
        expect(await alive(bpid)).toBe(true);
      }
    } finally {
      await operation("stop", a); await operation("dispose", a);
      await operation("stop", b); await operation("dispose", b);
      await Promise.all([first.exited, second.exited]);
    }
  }, 30_000);

  it("supports sequential invocations, expires unpinned prelaunch scopes, and refuses missing leader authority", async () => {
    const scope = await prepare();
    for (let index = 0; index < 2; index++) {
      const child = launch(scope, "print('sequential')");
      expect(await child.exited).toBe(0);
      expect(child.output().trim()).toBe("sequential");
      expect(await operation("drain", { ...scope, graceSec: .05 })).toBe("stopped");
    }
    await operation("stop", scope);
    await operation("dispose", scope);
    const orphan = await prepare(.1);
    await until(async () => await alive(orphan.pid), value => !value);
    await expect(operation("stop", orphan)).rejects.toThrow();
    const missing = await prepare();
    await docker("exec", container, "/bin/kill", "-KILL", String(missing.pid));
    await until(async () => await alive(missing.pid), value => !value);
    await expect(operation("stop", missing)).rejects.toThrow();
  }, 30_000);
});
