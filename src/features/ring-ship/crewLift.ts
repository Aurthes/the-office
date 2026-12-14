import { DECK_STEP, SHIP_CORRIDOR_START, shipPoint, type DeckIndex, type ShipPoint } from "./layout";

export const CAR_RADIUS = SHIP_CORRIDOR_START - .94;
const walk = .95, slide = .55;
const smooth = (t: number) => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};

// The navigation body stays at the walkable landing. Only the rig and car
// enter the shaft, both sampled from this one clock, including after a refresh.
export function liftPose(angle: number, landing: ShipPoint, from: DeckIndex, to: DeckIndex, time: number) {
  const depart = walk + slide;
  const duration = 1.8 + .65 * (Math.abs(to - from) - 1);
  const arrive = depart + duration, exit = arrive + slide;
  const center = shipPoint(CAR_RADIUS, angle);
  const inside = smooth(time / walk) - smooth((time - exit) / walk);
  return {
    angle, from, to,
    x: landing.x + (center.x - landing.x) * inside,
    z: landing.z + (center.z - landing.z) * inside,
    y: (from + (to - from) * smooth((time - depart) / duration)) * DECK_STEP,
    open: 1 - smooth((time - walk) / slide) + smooth((time - arrive) / slide),
    walking: time < walk || time >= exit,
    entering: time < walk,
    done: time >= exit + walk,
  };
}
export type LiftPose = ReturnType<typeof liftPose>;

export function liftVisible(ride: LiftPose, deck?: number) {
  return deck === undefined || deck === -1 ||
    ((deck === ride.from || deck === ride.to) && Math.abs(ride.y - deck * DECK_STEP) <= 3);
}
