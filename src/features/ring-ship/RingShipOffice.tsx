"use client";
import type { PoolHost } from "@/lib/monitoring/types";
import { useServerSnapshot } from "./useServerSnapshot";
import { ServerRackInfo } from "./ServerRackInfo";
import { ServerTerminal } from "./ServerTerminal";

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentRef, type RefObject } from "react";
import { registerFurniture } from "./furnitureCollisions";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Environment, Lightformer, OrbitControls } from "@react-three/drei";
import { useShipSidebarSpace } from "./useShipSidebarSpace";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import * as THREE from "three";
import { BrainCircuit, CalendarClock, Monitor, Home, Layers3, Settings2, Volume2, VolumeX, X } from "lucide-react";
import type { RetroOffice3D } from "@/features/retro-office/RetroOffice3D";
import type { OfficeAgent, RenderAgent } from "@/features/retro-office/core/types";
import type { CompanyRoster } from "@/features/retro-office/core/companyLayout";
import { AGENT_SCALE } from "@/features/retro-office/core/constants";
import { createDuckAppearanceFromSeed, normalizeDuckAppearance } from "@/lib/avatars/duck";
import { DuckCrewModel } from "./DuckCrewModel";
import { CompanyWorkAreaMenu } from "@/features/office/components/CompanyWorkAreaMenu";
import { SettingsPanel } from "@/features/office/components/panels/SettingsPanel";
import { cabinAngle, CLONING_LAB_WIDTH, DECK_NAMES, DECK_STEP, DECKS, PUBLIC_DESCRIPTIONS, SHARED_PROJECT_ID, shipDeck, type DeckIndex, type ShipLayout, type ShipPoint } from "./layout";
import { updateServerActivity } from "./machineRoomLayout";
import { buildShipGeometry, disposeShipGeometry, SHIP_MODELS, shipModelUrl, type ModelTemplates } from "./geometry";
import { useShipLayout } from "./useShipLayout";
import { getAgentActivity, workChatter } from "@/features/retro-office/core/agentActivity";
import { paintCrewNameplate } from "./crewNameplate";
import { chatCameraPose } from "./chatCamera";
import { DEFAULT_ORBIT_SPEED } from "@/lib/studio/experience";
import { shipCameraPose } from "./cameraPose";
import { buildShell } from "./shell";
import { createShipShadowSchedule } from "./shipShadows";
import { CrewLift } from "./CrewLiftCar";
import { LiftEntry, LiftJourney, LiftOverlay, type LiftTrip } from "./ShipLift";
import { ReturnPodBay, ReturnPodJourney, type ReturnFlight } from "./ReturnPodBay";
import { CloningLab, type CloneFlight } from "./CloningLab";
import { HibernationBay } from "./HibernationBay";
import { CLONE_LABELS, cloningPoint, rejoinCrewAfterClone, type CloneArrival, type CloneRequest, type CloneResult, type CloneStage } from "./cloneMotion";
import { returnRoute, RETURN_LABELS, type ArchiveResult, type ReturnStage, type ReturnTransfer } from "./returnPodMotion";
import { FieldCamp } from "./FieldCamp";
import { SITE_ACTIVITIES } from "./fieldwork";
import { advanceCrew, syncCrew, worldPoint, type MovingAgent } from "./crewMotion";
import { BREAK_CHATTER, BREAK_ROOM, breakAction } from "./breakRoomLayout";
import { computeCanvasFrameloop, useRenderActivity } from "./useRenderActivity";
import { useUiText } from "@/lib/i18n/ui-language";
import { DepartmentOverviewButton, MonitorRoomScreen, ServerRoomScreen, TaskRoomScreen } from "./MonitorRoom";
import { TaskBoard } from "./TaskBoard";
import { TaskWhiteboard } from "./TaskWhiteboard";
import { TeaserBoard } from "./TeaserBoard";
import { TeaserDashboard } from "./TeaserDashboard";
import { ScheduledTasks } from "./ScheduledTasks";
import { GalaxyBackdrop } from "./GalaxyBackdrop";
import { STAR_SYSTEMS, starSystem } from "./galaxy";
import { NavigationConsole, NavigationOverlay, navigationConsolePose, useStarNavigation } from "./StarNavigation";
import { WarpJourney } from "./WarpJourney";
import { MonitorDashboard, ServerRoomDashboard } from "./MonitorDashboard";
import type { FirefightHandler } from "@/lib/monitoring/firefighter";
import { SpaceActivity } from "./SpaceActivity";
import { SpaceTrafficNotice } from "./SpaceTrafficNotice";
import { ResetCouponNotice } from "./ResetCouponNotice";
import { emptySpaceMotion } from "./space-activity";
import { ListeningBar } from "./ListeningBar";
import { ShipCompanions } from "./ShipCompanions";
import { companionBody, type CompanionKind, type CompanionState } from "./companionMotion";
import { MusicPlayerDialog } from "./MusicPlayerDialog";
import { AiComputationCore } from "./AiComputationCore";
import { BackendAiCenter } from "./BackendAiCenter";
import { useAiCenterTarget } from "./useAiCenterTarget";
import { ShipObjectScene, ShipObjectCard } from "./ShipObjectInteraction";
import { departmentResourceAt, shipObjectCameraPose, type ShipObject } from "./shipObjects";
import { useDuckFocusAudio } from "./useDuckFocusAudio";

type Props = ComponentProps<typeof RetroOffice3D> & { navigationPreview?: boolean; musicPreview?: boolean; onFirefight?: FirefightHandler;
  cloneRequest?: CloneRequest | null; onForkSession?: (id: string, requestId: string, name?: string, lastTurnId?: string) => Promise<string>; onCloneFinished?: () => void;
};
const RenderProbe = lazy(() => import("./RenderProbePanel"));
type Controls = ComponentRef<typeof OrbitControls>;
const EMPTY_ROSTER: CompanyRoster = { projects: [], members: [] };
let modelCache: ModelTemplates | undefined;
let modelPromise: Promise<ModelTemplates> | undefined;
function useModels() {
  const [models, setModels] = useState<ModelTemplates>(() => modelCache || {});
  useEffect(() => {
    let active = true;
    if (!modelPromise) {
      const loader = new GLTFLoader();
      modelPromise = Promise.allSettled(SHIP_MODELS.map(name => loader.loadAsync(shipModelUrl(name)))).then(results => {
        modelCache = Object.fromEntries(results.flatMap((result, index) => result.status === "fulfilled" ? [[SHIP_MODELS[index], result.value.scene]] : [])) as ModelTemplates;
        return modelCache;
      });
    }
    void modelPromise.then(value => { if (active) setModels(value); });
    return () => { active = false; };
  }, []);
  return models;
}
function ShipHull({ layout, deck, whole, busy }: { layout: ShipLayout; deck: DeckIndex; whole: boolean; busy: boolean }) {
  const shells = useMemo(() => {
    const bottom=buildShell(shipDeck(layout,0)), upper=buildShell(shipDeck(layout,1));
    return { bottom, upper, copies:[bottom.group,upper.group,upper.group.clone(true)] };
  }, [layout]);
  const copies=shells.copies;
  useEffect(() => () => {disposeShipGeometry(shells.bottom.group);disposeShipGeometry(shells.upper.group);}, [shells]);
  return <>{copies.map((object, index) => <primitive key={index} object={object} position={[0, index * DECK_STEP, 0]} visible={whole || busy || index === deck} dispose={null} />)}
    <group visible={whole || busy}>
      <mesh position={[0, DECK_STEP - 2.5, 0]}><cylinderGeometry args={[2.05, 2.05, DECK_STEP * 2 + 8, 32]} /><meshStandardMaterial color="#9ab3ba" /></mesh>
      {DECKS.map(index => <mesh key={index} position={[0, index * DECK_STEP - 0.7, 0]}><cylinderGeometry args={[2.48, 2.48, 0.2, 32]} /><meshStandardMaterial color="#d6a466" /></mesh>)}
    </group>
  </>;
}
function StaticShip({ layout, enabled, selectedId, onSelect, serverHosts }: { layout: ShipLayout; enabled: boolean; selectedId?: string; serverHosts?: readonly PoolHost[]; onSelect: (object: ShipObject) => void }) {
  const t = useUiText();
  const models = useModels();
  const group = useMemo(() => buildShipGeometry(layout, models, t, serverHosts), [layout, models, t, serverHosts]);
  useLayoutEffect(() => registerFurniture(layout, group.userData.shipCollisionBoxes), [layout, group]);
  const activity = useRef<THREE.MeshStandardMaterial[]>([]);
  useEffect(() => {
    activity.current = group.children.flatMap(object => {
      const material = (object as THREE.Mesh).material as THREE.MeshStandardMaterial;
      return typeof material?.userData.serverActivityPhase === "number" ? [material] : [];
    });
    return () => disposeShipGeometry(group);
  }, [group]);
  useFrame(({ clock }) => {
    updateServerActivity(activity.current, clock.elapsedTime);
  });
  return <ShipObjectScene group={group} enabled={enabled} selectedId={selectedId} onSelect={onSelect} />;
}
function Lighting({ radius, view, travelling, dimmed = false }: { radius: number; view: number; travelling: boolean; dimmed?: boolean }) {
  const sunlight = useRef<THREE.DirectionalLight>(null);
  const schedule = useMemo(() => createShipShadowSchedule(), []);
  useFrame(({ camera, clock, size }) => {
    const shadow = sunlight.current?.shadow;
    if (!shadow) return;
    const pixelsPerUnit = size.height * camera.projectionMatrix.elements[5] / 2;
    const next = schedule(clock.elapsedTime, pixelsPerUnit, view, travelling);
    if (shadow.mapSize.x !== next.size) {
      shadow.mapSize.set(next.size, next.size);
      shadow.map?.setSize(next.size, next.size);
      shadow.needsUpdate = true;
    }
    if (next.update || !shadow.map) shadow.needsUpdate = true;
  }, 0.5);
  const intensity = dimmed ? .12 : 1;
  return <>
    <Environment resolution={64} frames={1} environmentIntensity={0.6 * intensity}>
      <Lightformer intensity={2} position={[0, 8, 0]} rotation={[Math.PI / 2, 0, 0]} scale={[12, 12, 1]} />
      <Lightformer intensity={1.3} position={[-8, 3, 0]} rotation={[0, Math.PI / 2, 0]} scale={[8, 6, 1]} />
    </Environment>
    <hemisphereLight args={["#c9e4f1", "#667078", 0.85 * intensity]} />
    <directionalLight ref={sunlight} position={[-45, 80, 55]} intensity={2.6 * intensity} color="#ffe7c7" castShadow shadow-autoUpdate={false} shadow-mapSize={[2048, 2048]}
      shadow-camera-left={-radius - 3} shadow-camera-right={radius + 3} shadow-camera-top={radius + 3} shadow-camera-bottom={-radius - 3} shadow-camera-far={250} shadow-normalBias={0.035} />
    <directionalLight position={[25, 12, -25]} intensity={0.65 * intensity} color="#a0d7ed" />
  </>;
}
export function CameraRig({ layout, focus, controlsRef, lookupRef, chatAgentId, chatExpanded, deck, whole, busy, podFocus, navigationFocus, objectFocus, cloneFocus, orbitSpeed = 0 }: { orbitSpeed?: number; cloneFocus?: { point: ShipPoint; angle: number; deck: DeckIndex } | null; objectFocus?: ShipObject | null; navigationFocus?: { point: ShipPoint; deck: DeckIndex } | null; podFocus?: { point: ShipPoint; launch: boolean } | null; deck: DeckIndex; whole: boolean; busy: boolean; layout: ShipLayout; focus: { id: string; request: number }; controlsRef: RefObject<Controls | null>; lookupRef: RefObject<Map<string, RenderAgent>>; chatAgentId?: string | null; chatExpanded?: boolean }) {
  const { size, camera, gl } = useThree();
  const previousView = useRef<{ target: THREE.Vector3; position: THREE.Vector3; zoom: number } | null>(null);
  const previousNavigationView = useRef<{ target: THREE.Vector3; position: THREE.Vector3; zoom: number } | null>(null);
  const followed = useRef<{ id: string; x: number; z: number } | null>(null);
  const move = useRef<{ target: THREE.Vector3; position: THREE.Vector3; zoom: number; instant?: boolean } | null>(null);
  const followSpace = useRef(false);
  const viewIntent = useRef<unknown[] | null>(null), manualView = useRef(false);
  const npcCenter = useRef<THREE.Vector3 | null>(null);
  const npcDelta = useRef(new THREE.Vector3());
  const interacting = useRef(false);
  useEffect(() => {
    const intent = [focus.id, focus.request, size.width, size.height, chatAgentId, chatExpanded, deck, whole, busy, podFocus, navigationFocus, objectFocus, cloneFocus];
    const initial = viewIntent.current === null;
    if (!viewIntent.current?.every((value, index) => Object.is(value, intent[index]))) manualView.current = false;
    viewIntent.current = intent;
    followSpace.current = !!objectFocus?.space;
    npcCenter.current = null;
    if (cloneFocus && controlsRef.current) {
      const target = new THREE.Vector3(cloneFocus.point.x, cloneFocus.deck * DECK_STEP + .9, cloneFocus.point.z);
      const offset = new THREE.Vector3(8,7,-11).applyAxisAngle(new THREE.Vector3(0,1,0),cloneFocus.angle);
      move.current={target,position:target.clone().add(offset),zoom:Math.min(size.width/10,size.height/8,100),instant:true};
      previousView.current=null;previousNavigationView.current=null;followed.current=null;return;
    }
    if (busy) { move.current = null; return; }
    const controls = controlsRef.current;
    if (navigationFocus && controls) {
      if (!previousNavigationView.current) previousNavigationView.current = { target: controls.target.clone(), position: camera.position.clone(), zoom: camera.zoom };
      const { point, deck: navigationDeck } = navigationFocus;
      const target = new THREE.Vector3(point.x, navigationDeck * DECK_STEP + 2.6, point.z);
      const offset = new THREE.Vector3(0, 9, 6).applyAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(point.x, point.z));
      move.current = { target, position: target.clone().add(offset), zoom: Math.min(size.width / 7.8, size.height / 6.5, 110) };
      return;
    }
    if (previousNavigationView.current) { move.current = previousNavigationView.current; previousNavigationView.current = null; manualView.current = true; return; }
    const targetAgentId = chatAgentId || (layout.seats[focus.id] ? focus.id : null);
    const person = targetAgentId ? lookupRef.current.get(targetAgentId) : null;
    const point = person ? worldPoint(person) : targetAgentId ? layout.seats[targetAgentId] : null;
    if (targetAgentId && point && controls) {
      if (chatAgentId && !previousView.current) previousView.current = { target: controls.target.clone(), position: camera.position.clone(), zoom: camera.zoom };
      if (!chatAgentId) previousView.current = null;
      const panel = chatAgentId ? document.querySelector(".office-session-chat")?.getBoundingClientRect() : null;
      const left = panel ? panel.left - gl.domElement.getBoundingClientRect().left : size.width;
      move.current = chatCameraPose(point, size.width, size.height, left, deck * DECK_STEP);
      followed.current = { id: targetAgentId, x: point.x, z: point.z };
      return;
    }
    followed.current = null;
    if (previousView.current) { move.current = previousView.current; previousView.current = null; followed.current = null; manualView.current = true; return; }
    if (podFocus) {
      const {point,launch}=podFocus;
      const target = new THREE.Vector3(point.x,launch?-8.3:1.1,point.z);
      const offset = (launch?new THREE.Vector3(-5,-2.8,9):new THREE.Vector3(-9,7,-11)).applyAxisAngle(new THREE.Vector3(0,1,0),Math.atan2(point.x,point.z));
      move.current={target,position:target.clone().add(offset),zoom:Math.max(.2,Math.min(size.width/(launch?15:16),size.height/(launch?17:11),100))};return;
    }
    if (objectFocus && controls) {
      move.current = shipObjectCameraPose(objectFocus, size.width, size.height, camera.position, controls.target);
      if (objectFocus.npc) {
        npcCenter.current = objectFocus.bounds.getCenter(new THREE.Vector3());
        npcCenter.current.y += objectFocus.deck * DECK_STEP;
      }
      return;
    }
    // Roster refreshes update geometry, but must not undo a chosen orbit/zoom.
    if (!manualView.current) move.current = { ...shipCameraPose(layout, size.width, size.height, deck, whole, focus.id), instant: initial };
  }, [layout, focus, size.width, size.height, camera, gl, controlsRef, lookupRef, chatAgentId, chatExpanded, deck, whole, busy, podFocus, navigationFocus, objectFocus, cloneFocus]);
  useEffect(() => {
    const controls = controlsRef.current;
    const stop = () => { interacting.current = true; manualView.current = true; move.current = null; followSpace.current = false; if (!chatAgentId) followed.current = null; };
    const end = () => { interacting.current = false; };
    controls?.addEventListener("start", stop);
    controls?.addEventListener("end", end);
    return () => { controls?.removeEventListener("start", stop); controls?.removeEventListener("end", end); };
  }, [controlsRef, chatAgentId]);
  // Drei updates OrbitControls at -1. Decide camera ownership before that update.
  useFrame((_, delta) => {
    const controls = controlsRef.current;
    if (!controls) return;
    const dt = Math.min(delta, 0.05);
    controls.autoRotate = orbitSpeed > 0 && controls.enabled && !busy && !cloneFocus && !interacting.current
      && !move.current && !followSpace.current && !npcCenter.current && !followed.current;
    // three-stdlib measures speed per 60 Hz update (1 = 6 degrees/second).
    controls.autoRotateSpeed = orbitSpeed * dt * 10;
    // Auto motion has no damping tail: zero and camera handoffs stop it immediately.
    // Manual orbit retains the existing damping.
    controls.enableDamping = !busy && !controls.autoRotate;
  }, -2);
  useFrame((state, delta) => {
    if (busy) return;
    const camera = state.camera, controls = controlsRef.current;
    if (objectFocus?.npc && npcCenter.current && controls) {
      // Translate with the NPC while preserving the user's orbit, zoom and offset.
      const offset = objectFocus.bounds.getCenter(npcDelta.current);
      offset.y += objectFocus.deck * DECK_STEP;
      offset.sub(npcCenter.current); npcCenter.current.add(offset);
      camera.position.add(offset); controls.target.add(offset);
      move.current?.position.add(offset); move.current?.target.add(offset);
    }
    if (objectFocus?.space && followSpace.current && controls) move.current = shipObjectCameraPose(objectFocus, size.width, size.height, camera.position, controls.target);
    const person = followed.current && lookupRef.current.get(followed.current.id);
    if (person && followed.current) {
      const point = worldPoint(person);
      if (Math.hypot(point.x - followed.current.x, point.z - followed.current.z) > 0.1) {
        const panel = chatAgentId ? document.querySelector(".office-session-chat")?.getBoundingClientRect() : null;
        move.current = chatCameraPose(point, size.width, size.height, panel ? panel.left - gl.domElement.getBoundingClientRect().left : size.width, deck * DECK_STEP);
        followed.current = { ...followed.current, x: point.x, z: point.z };
      }
    }
    const next = move.current;
    if (!next || !controls) return;
    controls.autoRotate = false;
    if(next.instant){camera.position.copy(next.position);controls.target.copy(next.target);camera.zoom=next.zoom;camera.updateProjectionMatrix();controls.update();move.current=null;return;}
    const rate = 1 - Math.exp(-delta * 7);
    camera.position.lerp(next.position, rate); controls.target.lerp(next.target, rate);
    camera.zoom = THREE.MathUtils.lerp(camera.zoom, next.zoom, rate); camera.updateProjectionMatrix();
    controls.update();
    if (camera.position.distanceToSquared(next.position) < 0.001 && Math.abs(camera.zoom - next.zoom) < 0.005) move.current = null;
  });
  return null;
}

function CabinTargets({ layout, focus, onSelect }: { layout: ShipLayout; focus: string; onSelect: (id: string) => void }) {
  const step = Math.PI * 2 / layout.allocation.sectors;
  return <>{layout.cabins.map(cabin => {
    const ring = layout.rings[cabin.ring], selected = cabin.id === focus || cabin.projectId === focus;
    const span = cabin.kind === "cloning" ? Math.min(step,CLONING_LAB_WIDTH/ring.radius) : step;
    return <mesh key={cabin.id} position={[0, 0.075, 0]} rotation={[-Math.PI / 2, 0, 0]}
      onClick={event => { event.stopPropagation(); if (event.delta < 6) onSelect(cabin.projectId || cabin.id); }}>
      <ringGeometry args={[ring.radius - ring.depth / 2 + 0.1, ring.radius + ring.depth / 2 - 0.1, 24, 1, cabinAngle(layout,cabin.slot) - span/2 - Math.PI / 2, span]} />
      <meshBasicMaterial side={THREE.DoubleSide} color={cabin.color} transparent opacity={selected && cabin.kind!=="return" ? 0.15 : 0} depthWrite={false} />
    </mesh>;
  })}</>;
}

type NameplatePlacement = { frame: number; rects: Array<{ x: number; y: number; width: number; height: number }> };
// A small per-frame animation buffer, independent of React state and props.
function placeNameplate(frame: NameplatePlacement, time: number, x: number, y: number, width: number, height: number) {
  if (frame.frame !== time) { frame.frame = time; frame.rects = []; }
  let lift = 0;
  for (let attempt = 0; attempt <= frame.rects.length; attempt++) {
    if (!frame.rects.some(r => x < r.x + r.width + 3 && x + width + 3 > r.x && y - lift < r.y + r.height + 3 && y - lift + height + 3 > r.y)) break;
    lift += height + 4;
  }
  frame.rects.push({ x, y: y - lift, width, height });
  return lift;
}

function Crew({ agents, layout, focus, onOpen, lookupRef, chatAgentId, companionsRef, arrivalsRef, visibleDeck, onDeckChange }: { visibleDeck: number; onDeckChange: (id: string, deck: DeckIndex) => void; arrivalsRef: RefObject<Map<string, CloneArrival>>; agents: OfficeAgent[]; layout: ShipLayout; focus: string; onOpen: (id: string) => void; lookupRef: RefObject<Map<string, RenderAgent>>; chatAgentId?: string | null; companionsRef: RefObject<Map<CompanionKind, CompanionState>> }) {
  const agentsRef = useRef<RenderAgent[]>([]);
  const nameplatePlacement = useRef<NameplatePlacement>({ frame: -1, rects: [] });
  const [hovered, setHovered] = useState<string | null>(null);
  const unhover = useCallback(() => setHovered(null), []);
  const initialPositions = useMemo(() => Object.fromEntries(Object.values(layout.seats).map(seat => [seat.agentId, [seat.x, 0, seat.z] as [number, number, number]])), [layout]);
  useEffect(() => {
    const values = syncCrew(agents, layout, lookupRef.current, performance.now());
    for (const agent of values) {
      const arrival=arrivalsRef.current.get(agent.id);
      if(arrival){rejoinCrewAfterClone(agent,layout,arrival);arrivalsRef.current.delete(agent.id);}
    }
    for (const a of values) { const prior = lookupRef.current.get(a.id) as MovingAgent | undefined; if (prior && prior.deck !== a.deck) onDeckChange(a.id, a.deck); }
    agentsRef.current = values; lookupRef.current = new Map(values.map(a => [a.id, a]));
  }, [agents, layout, lookupRef, arrivalsRef, onDeckChange]);
  useFrame((state, delta) => {
    const crew = agentsRef.current as MovingAgent[], prior = crew.map(a => a.deck);
    advanceCrew(crew, layout, performance.now(), delta, chatAgentId, [...companionsRef.current.values()].map(companionBody));
    crew.forEach((a, i) => { if (a.deck !== prior[i]) onDeckChange(a.id, a.deck); });
  }, -1);
  return <>{layout.spokes.map(angle => <CrewLift key={angle} angle={angle} crew={agentsRef} visibleDeck={visibleDeck} />)}
  {agents.map(agent => {
    const seat = layout.seats[agent.id]; if (!seat) return null;
    return <group key={agent.id}>
      <DuckCrewModel agentId={agent.id} appearance={agent.avatarProfile?.duck} constructionWorker={agent.constructionWorker} homeDeck={seat.deck} visibleDeck={visibleDeck}
        agentsRef={agentsRef} agentLookupRef={lookupRef} initialPosition={initialPositions[agent.id]}
        onHover={setHovered} onUnhover={unhover} onClick={onOpen} />
      {agent.constructionWorker ? <FieldCamp agentId={agent.id} lookup={lookupRef} layout={layout} visibleDeck={visibleDeck} /> : null}
      <CrewLabel visibleDeck={visibleDeck} deck={seat.deck} agent={agent} lookupRef={lookupRef} placement={nameplatePlacement} onOpen={onOpen} expanded={hovered === agent.id || focus === seat.projectId || !!agent.needsInput || !!agent.needsReview || !!agent.retrying} />
    </group>;
  })}</>;
}
function CrewLabel({ agent, lookupRef, placement, expanded, onOpen, deck, visibleDeck }: { visibleDeck: number; deck: DeckIndex; agent: OfficeAgent; lookupRef: RefObject<Map<string, RenderAgent>>; placement: RefObject<NameplatePlacement>; expanded: boolean; onOpen: (id: string) => void }) {
  const ref = useRef<THREE.Sprite>(null);
  const leader = useRef<THREE.BufferGeometry>(null);
  const leaderLine = useRef<THREE.LineSegments>(null);
  const leaderPositions = useMemo(() => new Float32Array(6), []);
  const vectors = useMemo(() => ({ anchor: new THREE.Vector3(), up: new THREE.Vector3(), projected: new THREE.Vector3(), bottom: new THREE.Vector3() }), []);
  const t = useUiText();
  const activity = getAgentActivity(agent);
  const { name, color, status, turnStatus, needsInput, needsReview, retrying, title } = agent;
  const { bodyHeight, headwear, eyeHeight } = normalizeDuckAppearance(agent.avatarProfile?.duck);
  const lastBubble = useRef("");
  const lastPaint = useRef(-1);
  const textureRef = useRef<THREE.CanvasTexture | null>(null);
  const texture = useMemo(() => {
    const canvas = document.createElement("canvas");
    paintCrewNameplate(canvas, { name, color, status, turnStatus, needsInput, needsReview, retrying, title }, expanded, activity.kind === "working" ? "" : activity.marker, 0, t);
    const result = new THREE.CanvasTexture(canvas); result.colorSpace = THREE.SRGBColorSpace; return result;
  }, [name, color, status, turnStatus, needsInput, needsReview, retrying, title, activity, expanded, t]);
  useEffect(() => { textureRef.current = texture; lastBubble.current = ""; return () => texture.dispose(); }, [texture]);
  useFrame(state => {
    const value = lookupRef.current.get(agent.id); if (!ref.current) return;
    // Identity is always shown for every placed crew member. Alert state only
    // adds a marker/details; it must never decide whether a name exists.
    const moving = value as MovingAgent | undefined, actualDeck = moving?.deck ?? deck;
    ref.current.visible = !!value && !moving?.kirbyPose && !moving?.fieldwork?.ride && actualDeck === visibleDeck;
    if (leaderLine.current) leaderLine.current.visible = ref.current.visible;
    if (!value || !ref.current.visible) return;
    const field = moving?.fieldwork, visit = moving?.breakVisit;
    const casual = !field && activity.kind === "idle" && value.state === "sitting" && !!visit;
    if (activity.kind === "working" || casual || lastBubble.current) {
      const seconds = state.clock.elapsedTime + value.phaseOffset;
      const smallTalk = casual && seconds % 14 < 3 ? BREAK_CHATTER[breakAction(visit)][Math.floor(seconds / 14) % 2] : "";
      const work = field ? field.time < 2.2 ? SITE_ACTIVITIES[field.phase] : "" : workChatter(agent.id, state.clock.elapsedTime * 1000);
      const bubble = t(activity.kind === "working" ? work : smallTalk);
      const currentTexture = textureRef.current, tick = Math.floor(state.clock.elapsedTime * 3);
      if (currentTexture && (bubble !== lastBubble.current || (!bubble && tick !== lastPaint.current))) {
        paintCrewNameplate(currentTexture.image as HTMLCanvasElement, agent, expanded, bubble, state.clock.elapsedTime * Math.PI * 2 / 3, t, casual);
        currentTexture.needsUpdate = true; lastBubble.current = bubble; lastPaint.current = tick;
      }
    }
    const p = worldPoint(value), width = expanded ? 160 : 84;
    const height = expanded ? 36 : agent.title ? 32 : 21;
    const zoom = state.camera.zoom;
    const seatedLift = value.state === "sitting" ? Math.max(0, (visit ? BREAK_ROOM.seatHeight : value.workstation?.seatHeight ?? .4) - .08 - .065 * AGENT_SCALE) : 0;
    const headY = moving?.sleepPose ? moving.sleepPose.y + 1.2 - Math.abs(Math.sin(moving.sleepPose.tilt)) * .6 : .16 + (moving?.fieldwork?.geared ? .75 : headwear === "none" ? .65 : .72 + Math.max(0, eyeHeight - 1) * .3) * bodyHeight * AGENT_SCALE + seatedLift;
    vectors.anchor.set(p.x, headY + actualDeck * DECK_STEP, p.z);
    vectors.projected.copy(vectors.anchor).project(state.camera);
    const x = (vectors.projected.x + 1) * state.size.width / 2 - width / 2;
    const y = (1 - vectors.projected.y) * state.size.height / 2 - height - 6;
    const lift = placeNameplate(placement.current, state.clock.elapsedTime, x, y, width, height);
    vectors.up.setFromMatrixColumn(state.camera.matrixWorld, 1).normalize();
    ref.current.scale.set(width / zoom, height / zoom, 1);
    ref.current.position.copy(vectors.anchor).addScaledVector(vectors.up, (6 + height / 2 + lift) / zoom);
    vectors.bottom.copy(vectors.anchor).addScaledVector(vectors.up, (6 + lift) / zoom);
    const line = leader.current?.getAttribute("position");
    if (line) { line.setXYZ(0, vectors.anchor.x, vectors.anchor.y, vectors.anchor.z); line.setXYZ(1, vectors.bottom.x, vectors.bottom.y, vectors.bottom.z); line.needsUpdate = true; }
  });
  return <><sprite ref={ref} name="crew-nameplate" visible={false} renderOrder={100}
    onPointerOver={event => { const canvas = event.nativeEvent.target; if (canvas instanceof HTMLCanvasElement) canvas.title = agent.name; }}
    onPointerOut={event => { const canvas = event.nativeEvent.target; if (canvas instanceof HTMLCanvasElement) canvas.removeAttribute("title"); }}
    onClick={event => { event.stopPropagation(); onOpen(agent.id); }}>
    <spriteMaterial map={texture} depthTest={false} depthWrite={false} toneMapped={false} />
  </sprite><lineSegments ref={leaderLine} frustumCulled={false} renderOrder={99}>
    <bufferGeometry ref={leader}><bufferAttribute attach="attributes-position" args={[leaderPositions, 3]} /></bufferGeometry>
    <lineBasicMaterial color={agent.color} transparent opacity={0.6} depthTest={false} depthWrite={false} />
  </lineSegments></>;
}

export function RingShipOffice(props: Props) {
  const [renderProbeEnabled] = useState(() => typeof window !== "undefined" && ["1", "shadows"].includes(new URLSearchParams(window.location.search).get("renderProbe") || ""));
  const [probeShadows, setProbeShadows] = useState(true);
  const t = useUiText();
  const { agents, companyRoster, companyActions, onOpenTeaserBoard, onCloseTeaserBoard, gatewayStatus = "disconnected", officeTitle = "Orbital Headquarters", storageNamespace = "default", gatewayUrl = "", officeCenterSignal = 0, navigationPreview = true } = props;
  const roster = companyRoster || EMPTY_ROSTER;
  const layout = useShipLayout(companyRoster || null, `claw3d:ship:v1:${storageNamespace}:${gatewayUrl}`);
  const patchExperience = props.experience?.patch;
  const recordGalaxy = useCallback((galaxy: typeof STAR_SYSTEMS[number]["id"]) => patchExperience?.({ galaxy }), [patchExperience]);
  const { state: navigation, dispatch: navigate } = useStarNavigation(`claw3d:star-system:${storageNamespace}`, props.experience ? { ready: props.experience.ready, galaxy: props.experience.value.galaxy, onArrive: recordGalaxy } : undefined);
  const system = navigationPreview ? starSystem(navigation.current) : STAR_SYSTEMS[0];
  const listeningSystem = navigation.phase === "idle" && !navigation.arrived && props.experience?.value.galaxy ? starSystem(props.experience.value.galaxy) : system;
  const activityEnabled = navigationPreview;
  const spaceMotion = useRef(emptySpaceMotion()), spaceCaption = useRef<HTMLElement | null>(null);
  const navigationOpen = navigationPreview && navigation.phase !== "idle";
  const commandCabin = layout.cabins.find(cabin => cabin.kind === "monitor");
  const navigationFocus = useMemo(() => navigationOpen && navigation.phase !== "warp" && commandCabin ? { point: navigationConsolePose(layout, commandCabin).point, deck: commandCabin.deck } : null, [navigationOpen, navigation.phase, commandCabin, layout]);
  const completeWarp = useCallback(() => navigate({ type: "complete" }), [navigate]);
  const [deck, setDeck] = useState<DeckIndex>(() => commandCabin?.deck ?? 0), [whole, setWhole] = useState(false), [liftOpen, setLiftOpen] = useState(false);
  const [trip, setTrip] = useState<LiftTrip | null>(null);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [serversOpen, setServersOpen] = useState(false);
  const [serversView, setServersView] = useState<"servers" | "local">("servers");
  const [terminalHost, setTerminalHost] = useState<string | null>(null);
  const serverFleet = useServerSnapshot(true);
  const serverHostKey = JSON.stringify(serverFleet.snapshot?.servers.map(({ alias, group, active, family }) => ({ alias, group, active, family })) ?? []);
  const serverHosts = useMemo(() => JSON.parse(serverHostKey) as PoolHost[], [serverHostKey]);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [localTodoOpen, setLocalTodoOpen] = useState(false);
  const [localTeasersOpen, setLocalTeasersOpen] = useState(false);
  const teasersOpen = props.teaserBoardOpen ?? localTeasersOpen;
  const todoOpen = props.taskBoardOpen ?? localTodoOpen;
  const [musicOpen, setMusicOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const usage = useAiCenterTarget(props.atmAnalytics?.client, gatewayStatus === "connected");
  const [cloneFlight,setCloneFlight]=useState<CloneFlight|null>(null),[cloneState,setCloneState]=useState<CloneStage>("synchronizing"),[cloneError,setCloneError]=useState(""),[clonedAgentId,setClonedAgentId]=useState<string|null>(null);
  const cloneResultRef=useRef<CloneResult>({status:"pending"}),cloneSeen=useRef("");
  const cloneArrivals=useRef(new Map<string,CloneArrival>()),cloneOrigin=useRef<CloneArrival|null>(null);
  const cloningCabin=layout.cabins.find(c=>c.kind==="cloning");
  const [inspectedObject, setInspectedObject] = useState<ShipObject | null>(null);
  const closeObject = useCallback(() => setInspectedObject(null), []);
  const openMonitor = () => { closeObject(); setMonitorOpen(true); };
  const openServers = () => { closeObject(); setServersView("servers"); setServersOpen(true); };
  const openBackgroundProcesses = () => { closeObject(); setServersView("local"); setServersOpen(true); };
  const openTasks = () => { closeObject(); setTasksOpen(true); };
  const openTeasers = useCallback(() => { closeObject(); if (onOpenTeaserBoard) onOpenTeaserBoard(); else setLocalTeasersOpen(true); }, [closeObject, onOpenTeaserBoard]);
  const openAiCenter = () => { closeObject(); setAiOpen(true); };
  const overlayRef = useRef<HTMLDivElement>(null);
  const shipRootRef = useRef<HTMLDivElement>(null), summaryRef = useRef<HTMLDivElement>(null);
  useShipSidebarSpace(shipRootRef, summaryRef);
  const pendingFocus = useRef("");
  const busy = !!trip;
  const [crewDecks, setCrewDecks] = useState<Record<string, DeckIndex>>({});
  const crewDeckChanged = useCallback((id: string, value: DeckIndex) => setCrewDecks(previous => previous[id] === value ? previous : { ...previous, [id]: value }), []);
  const chatDeck = props.activeChatAgentId ? crewDecks[props.activeChatAgentId] ?? layout.seats[props.activeChatAgentId]?.deck : undefined;
  const visibleDeck = cloneFlight && cloningCabin ? cloningCabin.deck : !busy && chatDeck !== undefined ? chatDeck : deck;
  const shipView = whole && !props.activeChatAgentId && !cloneFlight;
  const decks = useMemo(() => DECKS.map(d => shipDeck(layout, d)), [layout]);
  const currentLayout = decks[visibleDeck];
  const visibleAgents = useMemo(() => agents.filter(a => currentLayout.seats[a.id]), [agents, currentLayout]);
  const counts = decks.map(d => agents.filter(a => d.seats[a.id]).length);
  // Start at the real Control Center once; later selections remain explicit.
  const [focus, setFocus] = useState({ id: props.musicPreview ? "public:bar" : commandCabin?.id ?? "", request: 0 });
  const arriveSystem = useCallback(() => {
    setWhole(false);
    setFocus(previous => ({ id: "", request: previous.request + 1 }));
    navigate({ type: "arrive" });
  }, [navigate]);
  const [menuOpen, setMenuOpen] = useState(false), [settingsOpen, setSettingsOpen] = useState(false);
  const controlsRef = useRef<Controls>(null);
  const crewLookupRef = useRef(new Map<string, RenderAgent>());
  const cloneRequest=props.cloneRequest,onForkSession=props.onForkSession,onCloneFinished=props.onCloneFinished;
  useEffect(()=>{
    if(!cloneRequest||cloneSeen.current===cloneRequest.requestId||!onForkSession)return;
    const frame=requestAnimationFrame(()=>{
      cloneSeen.current=cloneRequest.requestId;
      const source=agents.find(a=>a.id===cloneRequest.agentId),seat=layout.seats[cloneRequest.agentId];
      if(!source||!seat||!cloningCabin){setCloneError(t("Cloning laboratory is not ready"));onCloneFinished?.();return;}
      const previous=crewLookupRef.current.get(source.id);
      cloneOrigin.current={point:previous?worldPoint(previous):seat,deck:(previous as MovingAgent | undefined)?.deck ?? seat.deck};
      cloneResultRef.current={status:"pending"};setCloneState("synchronizing");setCloneError("");setClonedAgentId(null);
      setCloneFlight({requestId:cloneRequest.requestId,agentId:source.id,name:source.name,appearance:source.avatarProfile?.duck});
      setDeck(cloningCabin.deck);setWhole(false);setTrip(null);setLiftOpen(false);setInspectedObject(null);
      setMonitorOpen(false);setServersOpen(false);setTerminalHost(null);setTasksOpen(false);setLocalTeasersOpen(false);onCloseTeaserBoard?.();setMusicOpen(false);setAiOpen(false);setSettingsOpen(false);
      setFocus(previous=>({id:cloningCabin.id,request:previous.request+1}));
      void onForkSession(source.id,cloneRequest.requestId,cloneRequest.name,cloneRequest.lastTurnId).then(threadId=>{
        cloneResultRef.current={status:"confirmed",threadId,at:performance.now()};
        setCloneFlight(previous=>previous?{...previous,cloneAppearance:createDuckAppearanceFromSeed(threadId)}:previous);
        setClonedAgentId(threadId);
      },cause=>{cloneResultRef.current={status:"failed",error:cause instanceof Error?cause.message:t("Cloning was not confirmed")};});
    });
    return()=>cancelAnimationFrame(frame);
  },[cloneRequest,onForkSession,onCloneFinished,onCloseTeaserBoard,agents,layout,cloningCabin,t]);
  const cloneComplete=useCallback((points:ShipPoint[])=>{
    if(!cloneFlight)return;
    const result=cloneResultRef.current;
    if(result.status==="confirmed"&&cloningCabin){
      cloneArrivals.current.set(cloneFlight.agentId,{point:points[0],deck:cloningCabin.deck,cabinId:cloningCabin.id});
      cloneArrivals.current.set(result.threadId,{point:points[1],deck:cloningCabin.deck,cabinId:cloningCabin.id});
    }else{
      if(cloneOrigin.current)cloneArrivals.current.set(cloneFlight.agentId,cloneOrigin.current);
      if(result.status==="failed")setCloneError(result.error);
    }
    setCloneFlight(null);onCloneFinished?.();
  },[cloneFlight,cloningCabin,onCloneFinished]);
  const cloneFocus=useMemo(()=>cloneFlight&&cloningCabin?{point:cloningPoint(layout,cloningCabin,0,.1),angle:cabinAngle(layout,cloningCabin.slot),deck:cloningCabin.deck}:null,[cloneFlight,cloningCabin,layout]);
  const companionsRef = useRef(new Map<CompanionKind, CompanionState>());
  const [returnFlight, setReturnFlight] = useState<ReturnFlight | null>(null);
  const [returnStage, setReturnStage] = useState<ReturnStage>("walking");
  const [returnError, setReturnError] = useState("");
  const archiveResultRef = useRef<ArchiveResult>({status:"pending"});
  const returnTransferRef = useRef<ReturnTransfer>({});
  const returnRideRef = useRef<string|null>(null);
  const returnSeenRef = useRef("");
  const request = props.returnRequest, archive = props.onArchiveSession, onReturnFinished = props.onReturnFinished;
  useEffect(() => {
    if (!request || request.requestId === returnSeenRef.current || !archive || busy) return;
    // Sample the external scene's current pose after its frame is committed.
    const frame = requestAnimationFrame(() => {
    returnSeenRef.current = request.requestId;
    const agent = agents.find(a => a.id === request.agentId), seat = layout.seats[request.agentId];
    if (!agent || !seat) { onReturnFinished?.(); return; }
    const rendered = crewLookupRef.current.get(agent.id);
    const sourceDeck = (rendered as MovingAgent | undefined)?.deck ?? seat.deck;
    const route = returnRoute(layout, { ...seat, deck: sourceDeck }, rendered ? worldPoint(rendered) : seat);
    setInspectedObject(null);setDeck(sourceDeck);setWhole(false);setLiftOpen(false);
    setReturnFlight({...route,agentId:agent.id,requestId:request.requestId,name:agent.name,appearance:agent.avatarProfile?.duck});
    setReturnStage("walking");setReturnError("");archiveResultRef.current={status:"pending"};
    returnTransferRef.current={};returnRideRef.current=null;
    // The real operation starts independently of visual frame rate. A removed
    // roster row must not remove the captured passenger before launch finishes.
    void archive(agent.id,request.requestId).then(()=>{
      archiveResultRef.current={status:"confirmed",at:performance.now()};
    },error=>{
      const message=error instanceof Error?error.message:"请在 Codex 中核对归档结果";
      archiveResultRef.current={status:"failed",error:message};setReturnError(message);
    });
    });
    return () => cancelAnimationFrame(frame);
  }, [request, archive, agents, layout, onReturnFinished, busy]);
  const returnComplete = useCallback(() => {
    setFocus(previous=>previous.id===returnFlight?.bayId?{id:"",request:previous.request+1}:previous);
    setReturnFlight(null);onReturnFinished?.();
  }, [onReturnFinished,returnFlight]);
  const returnPhaseChanged = useCallback((stage:ReturnStage)=>{
    setReturnStage(stage);
    if (stage==="transferring" && returnFlight) {
      if (props.activeChatAgentId || busy) returnTransferRef.current.completedAt=performance.now();
      else {
        returnRideRef.current=returnFlight.requestId;
        setTrip({from:returnFlight.sourceDeck,to:0,id:performance.now()});
      }
    }
    if (["boarding","sealing","waiting","launching"].includes(stage) && !props.activeChatAgentId && !busy && returnFlight) {
      setDeck(0);setWhole(false);setFocus(previous=>({id:returnFlight.bayId,request:previous.request+1}));
    }
  }, [props.activeChatAgentId,returnFlight,busy]);
  const returnCamera=useMemo(()=>returnFlight && ["boarding","sealing","waiting","launching","done"].includes(returnStage) && visibleDeck===0 && !shipView
    // Frame the exit while the hatch seals, before the short muzzle flash.
    ? {point:returnFlight.pod,launch:["sealing","waiting","launching","done"].includes(returnStage)}:null,[returnFlight,returnStage,visibleDeck,shipView]);
  const { onOpenTaskBoard } = props;
  const openTaskBoard = useCallback(() => {
    closeObject(); if (onOpenTaskBoard) onOpenTaskBoard(); else setLocalTodoOpen(true);
    const cabin = layout.cabins.find(c => c.kind === "monitor");
    if (cabin) { setDeck(cabin.deck); setWhole(false); setFocus(previous => ({ id: cabin.id, request: previous.request + 1 })); }
  }, [layout, closeObject, onOpenTaskBoard]);
  const validFocus = currentLayout.seats[focus.id] || currentLayout.cabins.some(c => c.id === focus.id || c.projectId === focus.id) ? focus.id : "";
  const cameraFocus = useMemo(() => ({ id: validFocus, request: focus.request + officeCenterSignal }), [validFocus, focus.request, officeCenterSignal]);
  const selected = currentLayout.cabins.find(c => c.id === validFocus || c.projectId === validFocus);
  const objectEnabled = !busy && !cloneFlight && !navigationOpen && !props.activeChatAgentId && !returnFlight && !monitorOpen && !serversOpen && !terminalHost && !tasksOpen && !todoOpen && !teasersOpen && !musicOpen && !settingsOpen && !aiOpen;
  const objectFocus = objectEnabled && inspectedObject && (inspectedObject.space ? inspectedObject.space.seed === system.seed : !shipView && inspectedObject.deck === visibleDeck && currentLayout.cabins.some(c => c.id === inspectedObject.cabinId)) ? inspectedObject : null;
  const duckFocus = !busy && !cloneFlight && !navigationOpen && !returnFlight && !monitorOpen && !serversOpen && !terminalHost && !tasksOpen && !todoOpen && !teasersOpen && !musicOpen && !settingsOpen && !aiOpen && !shipView
    ? props.activeChatAgentId || (!objectFocus && currentLayout.seats[validFocus] ? validFocus : null) : null;
  const duckAudio = useDuckFocusAudio(duckFocus, agents);
  const openDepartmentResource = props.organization?.openDepartmentResource;
  const inspectObject = useCallback((object: ShipObject) => {
    if (object.kind === "departmentToolbox" || object.kind === "departmentLibrary") {
      const destination = objectEnabled ? departmentResourceAt(currentLayout, object, visibleDeck) : null;
      if (destination && openDepartmentResource) {
        closeObject();
        openDepartmentResource(destination.id, destination.page);
      }
      return;
    }
    if (object.kind === "taskWhiteboard") { openTaskBoard(); return; }
    if (object.kind === "teaserBoard") { openTeasers(); return; }
    setInspectedObject(object); setFocus(previous => ({ id: "", request: previous.request + 1 }));
    if (!object.space) setDeck(object.deck); setWhole(false); setLiftOpen(false);
  }, [openTaskBoard, openTeasers, currentLayout, visibleDeck, closeObject, objectEnabled, openDepartmentResource]);
  const reserveCount = layout.cabins.filter(c => c.kind === "reserve").length;
  const travel = useCallback((destination: DeckIndex, id = "") => {
    if (busy || destination === visibleDeck) return;
    setInspectedObject(null);
    pendingFocus.current = id; setLiftOpen(false); setMenuOpen(false);
    setTrip({ from: visibleDeck, to: destination, id: performance.now() });
  }, [busy, visibleDeck]);
  const select = useCallback((id: string) => {
    if (busy) return;
    setInspectedObject(null);
    const cabin = layout.cabins.find(c => c.id === id || c.projectId === id);
    if (cabin && cabin.deck !== visibleDeck) { travel(cabin.deck, id); return; }
    if (cabin?.kind === "monitor") setMonitorOpen(true);
    if (cabin?.kind === "ai") setAiOpen(true);
    setWhole(false); setLiftOpen(false); setFocus(previous => ({ id, request: previous.request + 1 }));
  }, [busy, layout, visibleDeck, travel]);
  const arrive = useCallback((destination: DeckIndex) => { setDeck(destination); setWhole(false); }, []);
  const complete = useCallback(() => {
    setTrip(null);
    if(returnRideRef.current){returnTransferRef.current.completedAt=performance.now();returnRideRef.current=null;}
    else setFocus(previous => ({ id: pendingFocus.current, request: previous.request + 1 }));
  }, []);
  const onAgentChatSelect = props.onAgentChatSelect;
  const open = useCallback((id: string) => { if (busy) return; setInspectedObject(null); setLiftOpen(false); onAgentChatSelect?.(id); }, [onAgentChatSelect, busy]);
  const areas = [
    ...[SHARED_PROJECT_ID, ...roster.projects.map(p => p.id)].map(id => {
      const cabins = layout.cabins.filter(c => c.projectId === id);
      return cabins[0] ? { id, name: `${id === SHARED_PROJECT_ID ? t(cabins[0].name) : cabins[0].name} · L${cabins[0].deck + 1}`, agentIds: cabins.flatMap(c => c.agentIds) } : null;
    }).filter((a): a is { id: string; name: string; agentIds: string[] } => !!a),
    ...currentLayout.cabins.filter(c => c.kind !== "work" && c.kind !== "reserve").map(c => ({ id: c.id, name: t(c.name), agentIds: [] as string[], countLabel: t(" · Common cabin") })),
    ...layout.rings.flatMap(ring => {
      const cabin = currentLayout.cabins.find(c => c.ring === ring.index && c.kind === "reserve");
      return cabin ? [{ id: cabin.id, name: t(["Inner ring reserve cabins", "Middle ring reserve cabins", "Outer ring reserve cabins"][ring.index]), agentIds: [] as string[], countLabel: t(" · Standby") }] : [];
    }),
  ];
  const { hidden: documentHidden, isLeader: canvasLeader } = useRenderActivity();
  const canvasOccluded = monitorOpen || serversOpen || todoOpen || teasersOpen || !!terminalHost || aiOpen || tasksOpen || settingsOpen || musicOpen || Boolean(props.chatExpanded);
  const canvasFrameloop = computeCanvasFrameloop({ hidden: documentHidden, occluded: canvasOccluded, isLeader: canvasLeader });
  const canvasPaused = canvasFrameloop !== "always";
  const crewAgents = useMemo(
    () => agents.filter(a => a.id !== returnFlight?.agentId && a.id !== cloneFlight?.agentId && !(cloneFlight && a.id === clonedAgentId)),
    [agents, returnFlight?.agentId, cloneFlight, clonedAgentId],
  );
  const button = "flex h-9 min-w-9 items-center justify-center rounded-lg border border-white/15 bg-[#122735]/90 px-2 text-xs text-[#b8cccf] hover:border-[#d7af77]/70";
  return <div ref={shipRootRef} className={`ship-office relative h-full w-full overflow-hidden bg-[#081421] text-[#deebea]${navigationOpen ? " star-navigation-active" : ""}`} data-star-system={system.id} data-navigation-phase={navigationPreview ? navigation.phase : undefined} data-ship-focused-person={props.activeChatAgentId || (currentLayout.seats[validFocus] ? validFocus : undefined)} data-ship-deck={visibleDeck} data-ship-mode={shipView ? "ship" : "deck"} data-ship-travelling={busy} data-ship-visible-crew={visibleAgents.length} data-ship-sectors={layout.allocation.sectors} data-ship-reserves={reserveCount} data-ship-projects={roster.projects.length} data-ship-placed={agents.filter(agent => layout.seats[agent.id]).length}>
    {renderProbeEnabled ? <Suspense fallback={null}><RenderProbe onShadowsChange={setProbeShadows} /></Suspense> : null}
    <Canvas orthographic frameloop={canvasFrameloop} dpr={[0.85, 1.25]} camera={{ position: [25, 40, 36], zoom: 12, near: 0.1, far: 5000 }} shadows={probeShadows}
      gl={{ antialias: true, powerPreference: "default" }} onPointerMissed={() => { setLiftOpen(false); closeObject(); }} onCreated={({ gl }) => { gl.toneMapping = THREE.ACESFilmicToneMapping; gl.toneMappingExposure = 0.95; gl.domElement.dataset.shipReady = "true"; }}>
      <GalaxyBackdrop system={system} motion={activityEnabled ? spaceMotion : undefined} paused={canvasPaused} />
      {activityEnabled ? <SpaceActivity radius={layout.radius} seed={system.seed} paused={navigationOpen || busy || canvasPaused} motion={spaceMotion} caption={spaceCaption} enabled={objectEnabled} selected={objectFocus} onSelect={inspectObject} onExpire={closeObject} /> : null}
      <Lighting radius={layout.radius} view={shipView || busy ? -1 : visibleDeck} travelling={busy} dimmed={navigationOpen && navigation.phase !== "warp"} />
      <ShipHull layout={layout} deck={visibleDeck} whole={shipView} busy={busy} />
      {decks.map((value, index) => <group key={index} position={[0, index * DECK_STEP, 0]} visible={shipView || busy || index === visibleDeck}>
        <StaticShip layout={value} serverHosts={serverHosts} enabled={objectEnabled && (shipView || index === visibleDeck)} selectedId={objectFocus?.id} onSelect={inspectObject} /><ReturnPodBay layout={value} active={!!returnFlight}/>
        {index === 0 ? <ShipCompanions layout={value} active={!busy && (shipView || visibleDeck === 0)} enabled={objectEnabled && (shipView || visibleDeck === 0)} selectedId={objectFocus?.id} onSelect={inspectObject} companionsRef={companionsRef} crewRef={shipView ? undefined : crewLookupRef} chatAgentId={props.activeChatAgentId} /> : null}
        {value.cabins.filter(c => c.kind === "quarters").map(cabin => <HibernationBay key={cabin.id} layout={value} cabin={cabin} lookupRef={crewLookupRef} onOpen={open} interactive={objectEnabled && !shipView && index === visibleDeck} />)}
        {value.cabins.filter(c => c.kind === "ai").map(cabin => <AiComputationCore key={cabin.id} layout={value} cabin={cabin} interactive={objectEnabled && !shipView && index === visibleDeck} onOpen={() => select(cabin.id)} />)}
      </group>)}
      {!shipView && !busy ? <group position={[0, visibleDeck * DECK_STEP, 0]}>
        <CabinTargets layout={currentLayout} focus={validFocus} onSelect={select} />
        {visibleDeck === 0 ? currentLayout.cabins.filter(c => c.kind === "bar").map(cabin => <ListeningBar key={cabin.id} layout={currentLayout} cabin={cabin} interactive={objectEnabled} onSelect={inspectObject} onOpen={() => { closeObject(); setMusicOpen(true); }} />) : null}
        {objectEnabled ? currentLayout.cabins.filter(c => c.kind === "break").map(cabin => <TeaserBoard key={cabin.id} layout={currentLayout} cabin={cabin} onOpen={openTeasers} />) : null}
        {currentLayout.cabins.filter(c => c.kind === "monitor").map(cabin => <group key={cabin.id}>
          {!navigationOpen ? <MonitorRoomScreen layout={currentLayout} cabin={cabin} onOpen={openMonitor} /> : null}
          {!navigationOpen && props.organization?.openDepartment ? <DepartmentOverviewButton layout={currentLayout} cabin={cabin} onOpen={() => props.organization?.openDepartment?.()} /> : null}
          {!navigationOpen ? <TaskWhiteboard layout={currentLayout} cabin={cabin} onOpen={openTaskBoard} /> : null}
          {!navigationOpen ? <TaskRoomScreen layout={currentLayout} cabin={cabin} onOpen={openTasks} /> : null}
          {navigationPreview ? <NavigationConsole layout={currentLayout} cabin={cabin} state={navigation} onAction={action => { closeObject(); navigate(action); }} disabled={busy || !!returnFlight || !!props.activeChatAgentId || navigation.phase === "warp" || props.experience?.ready === false} /> : null}
        </group>)}
        {visibleDeck === 0 && !navigationOpen ? currentLayout.cabins.filter(c => c.kind === "servers").map(cabin => <ServerRoomScreen key={cabin.id} layout={currentLayout} cabin={cabin} hosts={serverHosts} showLabels={objectEnabled && selected?.id === cabin.id} onOpen={openServers} />) : null}
      </group> : null}
      {!busy ? <Crew agents={crewAgents} layout={layout} visibleDeck={shipView ? -1 : visibleDeck} onDeckChange={crewDeckChanged} focus={validFocus} onOpen={open} lookupRef={crewLookupRef} chatAgentId={props.activeChatAgentId} companionsRef={companionsRef} arrivalsRef={cloneArrivals} /> : null}
      {cloningCabin ? <group visible={shipView||visibleDeck===cloningCabin.deck}><CloningLab layout={layout} cabin={cloningCabin} flight={cloneFlight} resultRef={cloneResultRef} onStage={setCloneState} onComplete={cloneComplete} interactive={objectEnabled&&(shipView||visibleDeck===cloningCabin.deck)} selectedId={objectFocus?.id} onSelect={inspectObject}/></group>:null}
      {returnFlight ? <group visible={!shipView}>
        <ReturnPodJourney key={returnFlight.requestId} flight={returnFlight} resultRef={archiveResultRef} transferRef={returnTransferRef} displayDeck={visibleDeck} onStage={returnPhaseChanged} onComplete={returnComplete}/>
      </group>:null}
      <OrbitControls ref={controlsRef} makeDefault enabled={!busy && !cloneFlight && !(navigationPreview && (navigation.phase === "confirm" || navigation.phase === "warp"))} enableDamping={!busy} dampingFactor={0.15} minZoom={0.15} maxZoom={110} minPolarAngle={0.12} maxPolarAngle={Math.PI * 0.72} />
      <CameraRig orbitSpeed={props.experience?.ready === false ? 0 : props.experience?.value.orbitSpeed ?? DEFAULT_ORBIT_SPEED} layout={layout} focus={cameraFocus} controlsRef={controlsRef} lookupRef={crewLookupRef} chatAgentId={props.activeChatAgentId} chatExpanded={props.chatExpanded} deck={visibleDeck} whole={shipView} busy={busy}
        podFocus={returnCamera} navigationFocus={navigationFocus} objectFocus={objectFocus} cloneFocus={cloneFocus}/>
      <LiftEntry deck={visibleDeck} whole={shipView} open={liftOpen} disabled={busy || !!props.activeChatAgentId || navigationOpen} counts={counts} onOpen={() => { closeObject(); setLiftOpen(true); }} onClose={() => setLiftOpen(false)} onTravel={travel} />
      <LiftJourney trip={trip} layout={layout} controlsRef={controlsRef} overlayRef={overlayRef} onArrive={arrive} onComplete={complete} />
    </Canvas>
    <div className="ship-alerts">
      {objectEnabled && usage.target?.provider === "codex" && usage.scoped ? <ResetCouponNotice key={usage.target.revision} client={usage.scoped} onOpen={openAiCenter} /> : null}
      {activityEnabled ? <SpaceTrafficNotice key={system.id} motion={spaceMotion} seed={system.seed} paused={!objectEnabled || canvasPaused} /> : null}
    </div>
    <fieldset className="contents" disabled={busy||!!cloneFlight}>
    <div className="ship-heading pointer-events-none absolute left-1/2 top-5 z-10 -translate-x-1/2 text-center">
      <div className="truncate text-xs font-semibold uppercase tracking-[0.28em] text-[#e3c894]">{officeTitle}</div>
      <div className="mt-1 text-[9px] tracking-[0.3em] text-[#9bb8bf]">{shipView ? t("Whole ship · 3 decks") : t("L{0} · {1} · {2} sessions", { "0": visibleDeck + 1, "1": t(DECK_NAMES[visibleDeck]), "2": visibleAgents.length })}</div>
    </div>
    <div className="ship-toolbar absolute right-3 top-3 z-20 flex items-center gap-2">
      <div title={`Runtime: Codex (${gatewayStatus})`} className={`max-md:hidden rounded-lg border px-2 py-2 text-[10px] uppercase tracking-wider ${gatewayStatus === "connected" ? "border-emerald-300/25 bg-emerald-400/10 text-emerald-200" : "border-amber-300/25 bg-amber-400/10 text-amber-100"}`}><span className="max-md:hidden">CODEX · </span>{t(gatewayStatus)}</div>
      <button className={button} title={t("Deck overview")} aria-label={t("Deck overview")} onClick={() => select("")}><Home size={15} /></button>
      <button className={button} title={t("Whole ship")} aria-label={t("Whole ship")} aria-pressed={shipView} onClick={() => { closeObject(); setWhole(value => !value); setLiftOpen(false); setFocus(previous => ({ id: "", request: previous.request + 1 })); }}><Layers3 size={15} /></button>
      <button className={button} title={t("Open AI Center")} aria-label={t("Open AI Center")} onClick={openAiCenter}><BrainCircuit size={15} /></button>
      {duckAudio.available ? <button className={button} title={t(duckAudio.muted ? "Unmute duck voices" : "Mute duck voices")} aria-label={t(duckAudio.muted ? "Unmute duck voices" : "Mute duck voices")} aria-pressed={duckAudio.muted} onClick={duckAudio.toggleMuted}>{duckAudio.muted ? <VolumeX size={15} /> : <Volume2 size={15} />}</button> : null}
      <button className={button} title={t("Settings")} aria-label={t("Settings")} onClick={() => { closeObject(); setSettingsOpen(true); }}><Settings2 size={15} /></button>
    </div>
    <div className="ship-sidebar">
      <CompanyWorkAreaMenu areas={areas} activeId={validFocus} sessionCount={agents.length} open={menuOpen} onOpenChange={setMenuOpen} onSelect={select} actions={companyActions} description={t("Use the central lift to change decks · Empty cabins are ready to use")} />

    </div>
    </fieldset>
    <div className="ship-bottom-hud">
    <fieldset className="contents" disabled={busy}>
    <div ref={summaryRef} className="ship-summary pointer-events-none rounded-xl border border-white/10 bg-[#102531]/90 px-4 py-3">
      <div className="text-xs text-[#e1cb9f]">{selected ? (selected.kind === "work" && selected.projectId !== SHARED_PROJECT_ID ? selected.name : t(selected.name)) : shipView ? t("Three-ring ship · Whole ship") : `L${visibleDeck + 1} · ${t(DECK_NAMES[visibleDeck])}`}</div>
      <div className="mt-1 text-[11px] text-[#9fb9c2]">{selected ? t(PUBLIC_DESCRIPTIONS[selected.kind]) : t("{0} projects · {1} sessions · {2} reserve cabins", { "0": roster.projects.length, "1": agents.length, "2": reserveCount })}</div>
      {selected?.kind === "monitor" ? <button type="button" onClick={openTaskBoard} className="pointer-events-auto mt-2 flex min-h-10 items-center gap-2 rounded-lg border border-[#71d3c8]/40 px-3 text-xs text-[#b7eee0] hover:bg-white/10">{t("Open task board")}</button> : null}
      {selected?.kind === "monitor" ? <button type="button" onClick={openMonitor} className="pointer-events-auto mt-2 flex min-h-10 items-center gap-2 rounded-lg border border-[#71d3c8]/40 px-3 text-xs text-[#b7eee0] hover:bg-white/10">{t("Open monitoring dashboard")} <Monitor size={13} /></button> : null}
      {selected?.kind === "monitor" ? <button type="button" onClick={openTasks} className="pointer-events-auto mt-2 flex min-h-10 items-center gap-2 rounded-lg border border-[#d3ad78]/40 px-3 text-xs text-[#e8c899] hover:bg-white/10">{t("Open scheduled tasks")} <CalendarClock size={13} /></button> : null}
      {selected?.kind === "servers" && visibleDeck === 0 ? <button type="button" onClick={openServers} className="pointer-events-auto mt-2 flex min-h-10 items-center gap-2 rounded-lg border border-blue-200/40 px-3 text-xs text-blue-100 hover:bg-white/10">{t("Open server fleet status")} <Monitor size={13} /></button> : null}
      {selected?.kind === "ai" ? <button type="button" onClick={openAiCenter} className="pointer-events-auto mt-2 flex min-h-10 items-center gap-2 rounded-lg border border-[#86e6de]/40 px-3 text-xs text-[#b7eee0] hover:bg-white/10">{t("Open AI Center")} <BrainCircuit size={13} /></button> : null}
      {selected?.kind === "break" ? <button type="button" onClick={openTeasers} className="pointer-events-auto mt-2 flex min-h-10 items-center gap-2 rounded-lg border border-[#d3ad78]/40 px-3 text-xs text-[#e8c899] hover:bg-white/10">{t("Open teaser board")}</button> : null}
      {navigationPreview && selected?.kind === "monitor" ? <button type="button" onClick={() => { closeObject(); navigate({ type: "open" }); }} className="pointer-events-auto mt-2 min-h-10 rounded-lg border border-[#9dc7d3]/40 px-3 text-xs text-[#c6e0e9]">{t("Open star chart")}</button> : null}
      <div className="mt-1 text-[9px] text-[#829da9]">{(() => {
        const working = agents.filter(a => getAgentActivity(a).kind === "working").length;
        const retrying = agents.filter(a => getAgentActivity(a).kind === "retrying").length;
        const idle = agents.filter(a => a.status === "idle").length;
        return retrying > 0
          ? t("{working} working · {retrying} retrying · {idle} idle · Drag to rotate · Scroll to zoom · Use the central lift to change decks", { working, retrying, idle })
          : t("{working} working · {idle} idle · Drag to rotate · Scroll to zoom · Use the central lift to change decks", { working, idle });
      })()}</div>
    </div>
    </fieldset>
    <div className="ship-bottom-right">
    {objectFocus ? <ShipObjectCard object={objectFocus} customRoom={currentLayout.cabins.some(c => c.id === objectFocus.cabinId && !!c.projectId && c.projectId !== SHARED_PROJECT_ID)} onClose={closeObject}>{objectFocus.serverAlias ? <ServerRackInfo row={serverFleet.snapshot?.servers.find(row => row.alias === objectFocus.serverAlias)} onTerminal={setTerminalHost} onBackgroundProcesses={openBackgroundProcesses} /> : null}</ShipObjectCard> : null}
    {navigationPreview && !navigationOpen ? <div className="star-location"><span style={{ color: system.color }}>{t(system.name)}</span><small>{t(system.description)}</small>{activityEnabled ? <small ref={spaceCaption} className="star-cruise-status">{t("Cruising")}</small> : null}</div> : null}
    </div>
    </div>
    <MusicPlayerDialog autoPlay={!props.experience} preferences={props.experience} autoSceneChange={navigation.arrived} open={musicOpen} scene={listeningSystem.id} sceneName={listeningSystem.name} onOpen={() => setMusicOpen(true)} onClose={() => setMusicOpen(false)} />
    {navigationOpen && navigation.phase !== "warp" ? <NavigationOverlay state={navigation} onAction={navigate} /> : null}
    {navigationPreview && navigation.phase === "warp" && navigation.destination ? <WarpJourney destination={starSystem(navigation.destination)} onArrive={arriveSystem} onComplete={completeWarp} /> : null}
    <MonitorDashboard open={monitorOpen} onClose={() => setMonitorOpen(false)} />
    {!onOpenTeaserBoard && teasersOpen ? <TeaserDashboard onClose={() => setLocalTeasersOpen(false)} onOpenSession={!busy && onAgentChatSelect ? open : undefined} /> : null}
    {serversOpen ? <ServerRoomDashboard fleet={serverFleet} open initialView={serversView} onClose={() => setServersOpen(false)} onFirefight={props.onFirefight} /> : null}
    {terminalHost ? <ServerTerminal alias={terminalHost} onClose={() => setTerminalHost(null)} /> : null}
    {!props.onOpenTaskBoard ? <TaskBoard open={localTodoOpen} onClose={() => setLocalTodoOpen(false)} onOpenSession={open} client={props.atmAnalytics?.client} connected={gatewayStatus === "connected"} /> : null}
    <ScheduledTasks open={tasksOpen} onClose={() => setTasksOpen(false)} onOpenSession={open} client={props.atmAnalytics?.client} connected={gatewayStatus === "connected"} />
    <BackendAiCenter onOpenSession={open} open={aiOpen} onClose={() => { setAiOpen(false); usage.select("codex"); }} owner={props.atmAnalytics?.client} usage={usage} connected={gatewayStatus === "connected"} />
    <LiftOverlay trip={trip} overlayRef={overlayRef} />
    {cloneFlight ? <div role="status" aria-live="polite" data-clone-stage={cloneState} className="absolute bottom-20 sm:bottom-5 left-1/2 z-30 w-[min(420px,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-teal-200/30 bg-[#101e29]/95 px-4 py-3 text-center shadow-xl"><div className="text-xs text-teal-100">{cloneFlight.name}</div><p className="mt-1 text-xs text-teal-100">{t(CLONE_LABELS[cloneState])}</p><p className="mt-1 text-[10px] text-white/55">{t("Context and settings are inherited. Appearance is randomized. Scheduled tasks are not copied.")}</p></div>:null}
    {cloneError ? <div role="alert" className="absolute bottom-20 left-1/2 z-30 w-[min(420px,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-rose-200/30 bg-[#101e29]/95 p-4 text-xs text-rose-100">{t(cloneError)}<button type="button" className="ml-3 underline" onClick={()=>setCloneError("")}>{t("Dismiss")}</button></div>:null}
    {returnFlight ? <div role="status" aria-live="polite" className="absolute bottom-20 sm:bottom-4 left-1/2 z-30 w-[min(420px,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-amber-200/25 bg-[#101e29]/95 px-4 py-3 text-center shadow-xl">
      <div className="truncate text-xs text-amber-100">{returnFlight.name}</div>
      <p className="mt-1 text-xs text-amber-100">{t(RETURN_LABELS[returnStage])}</p>
      {returnError ? <><p className="mt-2 text-xs text-rose-200">{t(returnError)}</p><button className="mt-2 text-xs underline" onClick={returnComplete}>{t("Return to office · Check the session")}</button></>:<p className="mt-1 text-[10px] text-white/45">{t("History is preserved.")}</p>}
    </div>:null}
    <div className={settingsOpen ? "absolute inset-0 z-40 flex justify-end bg-black/40 p-3 backdrop-blur-sm" : "hidden"} onKeyDown={event => { if (event.key === "Escape") setSettingsOpen(false); }}>
      <div role="dialog" aria-label={t("Settings")} className="w-full max-w-sm overflow-auto rounded-xl border border-white/15 bg-[#071522] shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 text-xs"><span>{t("Settings")}</span><button className={button} aria-label={t("Close studio settings")} onClick={() => setSettingsOpen(false)}><X size={14} /></button></div>
        {settingsOpen ? <SettingsPanel {...props} onOpenUsage={provider => {
          if (usage.providers.some(p => p.id === provider)) {
            usage.select(provider);
            openAiCenter();
          } else usage.retry();
        }} officeTitle={officeTitle} officeTitleLoaded={!!props.officeTitleLoaded} onOfficeTitleChange={value => props.onOfficeTitleChange?.(value)} /> : null}
      </div>
    </div>
  </div>;
}
