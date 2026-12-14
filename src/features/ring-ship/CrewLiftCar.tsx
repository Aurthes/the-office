import { useRef, type RefObject } from "react";
import { useFrame } from "@react-three/fiber";
import type { Group } from "three";
import type { RenderAgent } from "@/features/retro-office/core/types";
import type { MovingAgent } from "./crewMotion";
import { CAR_RADIUS, liftVisible } from "./crewLift";

function Panel({ at, size, color, glass = false }: {
  at: [number, number, number]; size: [number, number, number]; color: string; glass?: boolean;
}) {
  return <mesh position={at}>
    <boxGeometry args={size} />
    {glass ? <meshBasicMaterial color={color} transparent opacity={.26} depthWrite={false} />
      : <meshStandardMaterial color={color} metalness={.25} roughness={.42} />}
  </mesh>;
}

// The static guide rails are baked into the hub. Only occupied cars draw.
export function CrewLift({ angle, crew, visibleDeck }: {
  angle: number; crew: RefObject<RenderAgent[]>; visibleDeck: number;
}) {
  const car = useRef<Group>(null), left = useRef<Group>(null), right = useRef<Group>(null);
  useFrame(() => {
    const group = car.current;
    if (!group) return;
    const rider = (crew.current as MovingAgent[]).find(a => a.fieldwork?.ride?.angle === angle);
    const ride = rider?.fieldwork?.ride;
    group.visible = !!ride && liftVisible(ride, visibleDeck);
    if (!ride || !group.visible) return;
    group.position.y = ride.y;
    left.current!.position.x = -(.4 + .76 * ride.open);
    right.current!.position.x = -left.current!.position.x;
  });
  return <group rotation-y={angle}>
    <group ref={car} name="crew-lift" position-z={CAR_RADIUS} visible={false}>
      <Panel at={[0,-.09,0]} size={[2.08,.24,1.86]} color="#344f61" />
      <Panel at={[0,.015,0]} size={[1.84,.04,1.75]} color="#d3e4df" />
      <Panel at={[0,-.08,.94]} size={[1.94,.09,.03]} color="#ffad46" />
      <Panel at={[0,.96,-.83]} size={[1.88,1.88,.1]} color="#34566a" />
      <Panel at={[0,1.64,-.77]} size={[1.48,.08,.04]} color="#83fff1" />
      <Panel at={[0,1.93,0]} size={[2,.06,1.8]} color="#97e2eb" glass />
      <Panel at={[0,1.9,.87]} size={[2.06,.16,.15]} color="#eb9944" />
      {([-1,1] as const).map(side => <group key={side}>
        <Panel at={[side*.94,.96,0]} size={[.05,1.8,1.7]} color="#81dfe8" glass />
        <Panel at={[side*.94,1.9,0]} size={[.14,.14,1.8]} color="#e6efe9" />
        <Panel at={[side*.91,.96,.8]} size={[.16,1.84,.14]} color="#e6efe9" />
        <Panel at={[side*.91,.96,.88]} size={[.06,1.55,.04]} color="#44daca" />
        <group ref={side < 0 ? left : right} position-z={.9}>
          <Panel at={[0,.93,0]} size={[.8,1.78,.04]} color="#48b7de" glass />
          <Panel at={[0,.26,0]} size={[.8,.43,.06]} color="#558093" />
          <Panel at={[-side*.37,.94,0]} size={[.06,1.77,.06]} color="#ffb34b" />
          <Panel at={[0,1.76,0]} size={[.8,.09,.06]} color="#537585" />
        </group>
      </group>)}
    </group>
  </group>;
}
