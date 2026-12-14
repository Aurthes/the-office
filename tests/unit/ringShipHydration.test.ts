import { CEO_ID } from "@/lib/office/organization";
import { afterEach, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import type { CompanyRoster } from "@/features/retro-office/core/companyLayout";
import { buildShipLayout } from "@/features/ring-ship/layout";
import { useShipLayout } from "@/features/ring-ship/useShipLayout";

afterEach(() => { cleanup(); localStorage.clear(); });
it("preserves a saved cabin while startup metadata is unknown, then hydrates into it", () => {
  const roster: CompanyRoster = { projects: [{ id: "p", name: "Project" }], members: [{ id: "agent", projectId: "p" }] };
  const layout = buildShipLayout(roster), key = "ship-test";
  const spare = layout.cabins.find(c => c.ring === 0 && c.kind === "reserve")!;
  layout.allocation.projects.p.slot = spare.slot;
  const saved = JSON.stringify(layout.allocation); localStorage.setItem(key, saved);
  const hook = renderHook(({ value }: { value: CompanyRoster | null }) => useShipLayout(value, key), { initialProps: { value: null as CompanyRoster | null } });
  expect(localStorage.getItem(key)).toBe(saved);
  hook.rerender({ value: roster });
  expect(hook.result.current.allocation.projects.p.slot).toBe(spare.slot);
  hook.rerender({ value: null });
  expect(JSON.parse(localStorage.getItem(key)!).projects.p.slot).toBe(spare.slot);
  hook.rerender({ value: roster });
  expect(hook.result.current.allocation.projects.p.slot).toBe(spare.slot);
});
it("releases removed projects only for an authoritative empty roster", () => {
  const roster: CompanyRoster = { projects: [{ id: "p", name: "Project" }], members: [] };
  const hook = renderHook(({ value }) => useShipLayout(value, "ship-test"), { initialProps: { value: roster } });
  const before = hook.result.current.allocation.sectors;
  hook.rerender({ value: { projects: [], members: [] } });
  expect(hook.result.current.allocation.projects.p).toBeUndefined();
  expect(hook.result.current.allocation.sectors).toBe(before);
});

it("keeps geometry references when a refreshed roster has unchanged membership and titles", () => {
  const roster: CompanyRoster = { projects: [{ id: "p", name: "Project" }], members: [{ id: "agent", projectId: "p" }] };
  const hook = renderHook(({ value }) => useShipLayout(value, "ship-test"), { initialProps: { value: roster } });
  const before = hook.result.current;
  hook.rerender({ value: { projects: roster.projects.map(p => ({ ...p })), members: roster.members.map(m => ({ ...m })) } });
  expect(hook.result.current).toBe(before);
  hook.rerender({ value: { ...roster, projects: [{ id: "p", name: "Renamed" }] } });
  expect(hook.result.current).not.toBe(before);
  expect(hook.result.current.cabins.find(c => c.projectId === "p")?.name).toBe("Renamed");
});

it.each(["fresh", "saved"])("keeps Infra and the other 34 people on L1 after %s hydration and reload", mode => {
  const teams = [["mm", 8], ["leadlag", 7], ["Infra", 7], ["office", 6], ["alpha", 4], ["QA", 3], ["SI", 1]] as const;
  const roster: CompanyRoster = {
    projects: teams.map(([name], i) => ({ id: String(i), name })),
    members: [
      ...teams.flatMap(([, size], i) => Array.from({ length: size }, (_, n) => ({ id: i + "-" + n, projectId: String(i) }))),
      ...Array.from({ length: 4 }, (_, i) => ({ id: "shared-" + i, projectId: null })),
      { id: CEO_ID, projectId: null },
    ],
  };
  // Reproduce the original generic allocator's saved placement without the Infra preference.
  const legacy = buildShipLayout({ ...roster, projects: roster.projects.map(p => ({ ...p, name: p.id })) });
  expect(legacy.allocation.projects["2"].deck).toBe(1);
  const key = "ship-infra";
  if (mode === "saved") localStorage.setItem(key, JSON.stringify(legacy.allocation));
  const hook = renderHook(({ value }) => useShipLayout(value, key), { initialProps: { value: null as CompanyRoster | null } });
  hook.rerender({ value: roster });
  const layout = hook.result.current;
  const seats = Object.values(layout.seats);
  expect(seats).toHaveLength(41);
  expect(seats.filter(s => s.projectId === "2")).toHaveLength(7);
  expect(seats.every(s => s.deck === 0)).toBe(true);
  expect(new Set(seats.map(s => [s.x, s.z].join(","))).size).toBe(41);
  for (const [id, placement] of Object.entries(legacy.allocation.projects)) {
    if (id !== "2") expect(layout.allocation.projects[id]).toEqual(placement);
  }
  const amenities = (l: typeof layout) => l.cabins.filter(c => !["work", "reserve"].includes(c.kind)).map(c => c.id).sort();
  expect(amenities(layout)).toEqual(amenities(legacy));
  hook.unmount();
  const reload = renderHook(() => useShipLayout(roster, key));
  expect(reload.result.current.allocation).toEqual(layout.allocation);
  expect(reload.result.current.seats).toEqual(layout.seats);
});
