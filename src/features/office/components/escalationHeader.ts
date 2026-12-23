export const ESCALATION_REASON_LABELS: Record<string, string> = {
  decision: "Decision",
  blocker: "Blocker",
  risk: "Risk",
  conflict: "Conflict",
  scope: "Scope",
};

export type ParsedEscalationHeader = {
  reason: string;
  senderName: string;
  department?: string;
};

// Matches both:
//   **[Escalation · <reason>] From agent: <Name>**
//   **[Escalation · <reason>] From agent: <Name> (<Dept>)**
const ESCALATION_HEADER_RE =
  /^\*\*\[Escalation\s*·\s*(decision|blocker|risk|conflict|scope)\]\s+From agent:\s*([^\n*]+?)(?:\s+\(([^()\n*]+)\))?\s*\*\*/i;

export function parseEscalationHeader(text: unknown): ParsedEscalationHeader | null {
  if (typeof text !== "string" || !text) return null;
  const match = ESCALATION_HEADER_RE.exec(text.trimStart());
  if (!match?.[1] || !match[2]) return null;
  const reason = match[1].toLowerCase();
  const senderName = match[2].trim();
  if (!senderName) return null;
  const department = match[3]?.trim() || undefined;
  return department ? { reason, senderName, department } : { reason, senderName };
}

export function formatEscalationBadgeLabel(reason: string, t: (key: string) => string): string {
  const normalized = reason.trim().toLowerCase();
  const reasonLabel = ESCALATION_REASON_LABELS[normalized]
    ? t(ESCALATION_REASON_LABELS[normalized])
    : normalized;
  return `${t("Escalation")} · ${reasonLabel}`;
}
