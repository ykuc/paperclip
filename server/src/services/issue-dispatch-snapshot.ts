import { conflict, unprocessable } from "../errors.js";

export interface DispatchSnapshot {
  updatedAt: string;
  statusVersion: number;
  title: string;
  description: string | null;
  projectId: string | null;
  parentId: string | null;
}

export function assertDispatchAssignmentOnly(data: Record<string, unknown>) {
  if (typeof data.assigneeAgentId !== "string" || !data.assigneeAgentId.trim() ||
    Object.keys(data).some(key => key !== "assigneeAgentId" && key !== "expectedDispatchSnapshot")) {
    throw unprocessable("expectedDispatchSnapshot requires an agent-assignment-only update");
  }
}

/** Issue-row compare-and-set only; linked documents and dependencies are not locked here. */
export function assertDispatchSnapshot(row: DispatchSnapshotRow, expected: DispatchSnapshot) {
  if (row.status !== "todo" || row.assigneeAgentId != null || row.assigneeUserId != null ||
    row.checkoutRunId != null || row.executionRunId != null || row.conversationAgentId != null ||
    row.conversationUserId != null || row.conversationState != null ||
    row.updatedAt.toISOString() !== expected.updatedAt || row.statusVersion !== expected.statusVersion ||
    row.title !== expected.title || row.description !== expected.description ||
    row.projectId !== expected.projectId || row.parentId !== expected.parentId) {
    throw conflict("The task changed. Read the task again before dispatching.", { code: "dispatch_snapshot_changed" });
  }
}

type DispatchSnapshotRow = Omit<DispatchSnapshot, "updatedAt"> & {
  updatedAt: Date;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  checkoutRunId: string | null;
  executionRunId: string | null;
  conversationAgentId: string | null;
  conversationUserId: string | null;
  conversationState: string | null;
};
