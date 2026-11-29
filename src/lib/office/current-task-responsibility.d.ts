import type { CurrentAgentTask, DirectoryTaskSummary } from "@/features/office/operations/agentDirectory";
/** Current work, including real handoff/report obligations; unstarted reservations are excluded. */
export function currentTasksByAgent(tasks: DirectoryTaskSummary[]): Map<string, CurrentAgentTask[]>;

/** Active subset, including review and real open handoffs; excludes parked/reserved work. */
export function activeTasksByAgent(tasks: DirectoryTaskSummary[]): Map<string, CurrentAgentTask[]>;
