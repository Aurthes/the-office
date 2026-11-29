export type PublicProgress = { source: "commentary" | "plan" | "summary"; text: string };
export function shortProgress(value: unknown): string | undefined;
export function publicProgress(item: { type: string; phase?: string | null; text?: unknown; summary?: unknown }): PublicProgress | null;
export function latestProgress(items: Iterable<{ publicProgress?: PublicProgress | null }>): PublicProgress | null;
