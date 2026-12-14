import { expect, it } from "vitest";
import { CAR_RADIUS, liftPose, liftVisible } from "@/features/ring-ship/crewLift";
import { advanceCrew, canvasPoint, syncCrew } from "@/features/ring-ship/crewMotion";
import { buildShipLayout, DECK_STEP, SHIP_CORRIDOR_START, shipPoint } from "@/features/ring-ship/layout";

it.each([[0, 1], [2, 0], [1, 0]] as const)("boards, seals, rides and exits %i → %i", (from, to) => {
  const landing = shipPoint(SHIP_CORRIDOR_START + .75, 0);
  const stages = new Set<string>();
  let previous = from * DECK_STEP;
  for (let frame = 0; frame < 150; frame++) {
    const ride = liftPose(0, landing, from, to, frame / 20);
    expect((ride.y - previous) * (to - from)).toBeGreaterThanOrEqual(0);
    previous = ride.y;
    expect(liftVisible(ride, -1)).toBe(true);
    if (ride.done) {
      expect(ride.z).toBeCloseTo(landing.z);
      expect(ride.y).toBe(to * DECK_STEP);
      stages.add("done");
      break;
    }
    if (ride.walking) {
      expect(ride.open).toBeCloseTo(1);
      expect(ride.y).toBe((ride.entering ? from : to) * DECK_STEP);
      stages.add(ride.entering ? "board" : "exit");
    } else {
      expect(ride.z).toBeCloseTo(CAR_RADIUS);
      if (ride.y !== from * DECK_STEP && ride.y !== to * DECK_STEP) {
        expect(ride.open).toBe(0);
        stages.add("ride");
        for (const deck of [0, 1, 2]) {
          if (Math.abs(ride.y - deck * DECK_STEP) >= 4 || (deck !== from && deck !== to))
            expect(liftVisible(ride, deck)).toBe(false);
        }
      } else if (ride.open > 0 && ride.open < 1) stages.add(ride.y === from * DECK_STEP ? "close" : "open");
    }
  }
  expect([...stages]).toEqual(["board", "close", "ride", "open", "exit", "done"]);
});

it("serializes riders sharing a shaft while another spoke can move independently", () => {
  const members = ["one", "two", "three"].map(id => ({ id, projectId: "office" }));
  const layout = buildShipLayout({ projects: [{ id: "office", name: "Office" }], members });
  const crew = syncCrew(members.map(({ id }) => ({ id, name: id, color: "#abc", item: "", status: "working" as const,
    constructionWorker: true, siteTask: "调整 L2 雨林的灯光" })), layout, new Map(), 0);
  advanceCrew(crew, layout, 0, .05);
  crew.forEach((a, i) => {
    const angle = layout.spokes[i === 2 ? 1 : 0];
    a.route = [shipPoint(SHIP_CORRIDOR_START + .75, angle)];
    a.routeIndex = 0;
    Object.assign(a, canvasPoint(shipPoint(SHIP_CORRIDOR_START + (i === 1 ? 2 : .75), angle)));
  });
  let parallel = false;
  for (let i = 1; i < 260; i++) {
    advanceCrew(crew, layout, i * 50, .05);
    const shafts = crew.flatMap(a => a.fieldwork?.ride ? [a.fieldwork.ride.angle] : []);
    expect(new Set(shafts).size).toBe(shafts.length);
    parallel ||= shafts.length === 2;
  }
  expect(parallel).toBe(true);
  expect(crew.map(a => a.deck)).toEqual([1, 1, 1]);
});

it("walks to a same-deck site without boarding", () => {
  const layout = buildShipLayout({ projects: [{ id: "office", name: "Office" }], members: [{ id: "builder", projectId: "office" }] });
  const crew = syncCrew([{ id: "builder", name: "Builder", color: "#abc", item: "", status: "working",
    constructionWorker: true, siteTask: "调整吧台留声机" }], layout, new Map(), 0);
  let walked = false, boarded = false;
  for (let i = 0; i < 4000 && !crew[0].fieldwork?.geared; i++) {
    advanceCrew(crew, layout, i * 50, .05);
    walked ||= crew[0].state === "walking";
    boarded ||= !!crew[0].fieldwork?.ride;
  }
  expect([walked, boarded, crew[0].fieldwork?.geared]).toEqual([true, false, true]);
});
