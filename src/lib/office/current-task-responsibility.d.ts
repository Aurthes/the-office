import type { CurrentAgentTask, DirectoryTaskSummary } from "@/features/office/operations/agentDirectory";
/** Current work, including real handoff/report obligations; unstarted reservations are excluded. */
export function currentTasksByAgent(tasks: DirectoryTaskSummary[]): Map<string, CurrentAgentTask[]>;
