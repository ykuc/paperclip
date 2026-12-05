import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type InitialDispatchConfig = { companyId: string; command: string[] };
/** Operator-owned settings only. Never read commands from a task or request. */
export function readInitialDispatchConfig(env: NodeJS.ProcessEnv = process.env): InitialDispatchConfig | null {
  const companyId = env.PAPERCLIP_INITIAL_DISPATCH_COMPANY_ID;
  if (!companyId || !UUID.test(companyId)) return null;
  try {
    const command: unknown = JSON.parse(env.PAPERCLIP_INITIAL_DISPATCH_COMMAND ?? "null");
    if (!Array.isArray(command) || command.length === 0 || !command.every(arg => typeof arg === "string" && !arg.includes("\0"))
      || !isAbsolute(command[0])) return null;
    return { companyId: companyId.toLowerCase(), command };
  } catch { return null; }
}
export function initialDispatchEligible(issue: { id: string; companyId: string; status: string;
  assigneeAgentId: string | null; assigneeUserId: string | null; executionRunId: string | null; checkoutRunId: string | null;
  conversationAgentId: string | null; conversationUserId: string | null; conversationState: string | null; hiddenAt: Date | null }, companyId: string) {
  return UUID.test(issue.id) && issue.companyId === companyId && issue.status === "todo"
    && issue.assigneeAgentId === null && issue.assigneeUserId === null && issue.executionRunId === null
    && issue.checkoutRunId === null && issue.conversationAgentId === null && issue.conversationUserId === null
    && issue.conversationState === null && issue.hiddenAt === null;
}
/** One child at a time, including shutdown after a timeout/error. No output is retained. */
export function createInitialDispatchCommand(config: InitialDispatchConfig, spawnChild = spawn,
  warn: (message: string) => void = () => {}) {
  let tail: Promise<void> | null = null;
  return (taskId: string): Promise<void> => {
    if (!UUID.test(taskId)) return Promise.resolve();
    const start = () => new Promise<void>(resolve => {
      try {
        const child = spawnChild(config.command[0]!, [...config.command.slice(1), "--task", taskId], {
          shell: false, stdio: "ignore", timeout: 240_000, killSignal: "SIGKILL",
        });
        let failed = false;
        child.on("error", () => { failed = true; });
        child.once("close", (code, signal) => {
          if (failed || code !== 0 || signal) warn("Initial dispatch command failed");
          resolve();
        });
      } catch { warn("Initial dispatch command failed"); resolve(); }
    });
    const pending = tail ? tail.then(start) : start();
    tail = pending;
    void pending.then(() => { if (tail === pending) tail = null; });
    return pending;
  };
}
