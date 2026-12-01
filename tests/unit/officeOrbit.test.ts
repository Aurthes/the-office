import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as THREE from "three";
import { OrbitControls } from "three-stdlib";
import type { RootState } from "@react-three/fiber";
import { CameraRig } from "@/features/ring-ship/RingShipOffice";
import { buildShipLayout, shipDeck } from "@/features/ring-ship/layout";
const harness = vi.hoisted(() => ({ state: undefined as unknown as RootState, frames: new Map<number, (state: RootState, delta: number) => void>() }));
vi.mock("@react-three/fiber", async original => ({ ...await original<typeof import("@react-three/fiber")>(), useThree: () => harness.state,
  useFrame: (cb: (state: RootState, delta: number) => void, priority = 0) => { harness.frames.set(priority, cb); } }));
afterEach(() => { cleanup(); harness.frames.clear(); });
function scene() {
  const camera = new THREE.OrthographicCamera(-640,640,430,-430,.1,5000), canvas = document.createElement("canvas");
  camera.position.set(30,50,40);
  const controls = new OrbitControls(camera,canvas); controls.enableDamping = true; controls.dampingFactor = .15;
  harness.state = { camera, size: { width:1280,height:860 }, gl:{ domElement:canvas } } as unknown as RootState;
  const props = { layout:shipDeck(buildShipLayout({ projects:[],members:[] }),0),focus:{ id:"",request:0 },controlsRef:{current:controls},lookupRef:{current:new Map()},deck:0 as const,whole:false,busy:false,orbitSpeed:1.5 };
  const view = render(createElement(CameraRig,props));
  const frames = (n:number,hz=60) => { for(let i=0;i<n;i++) { for (const [,cb] of [...harness.frames, [-1, () => { if(controls.enabled) controls.update(); }] as const].sort((a,b)=>a[0]-b[0])) cb(harness.state,1/hz); } };
  frames(2);
  return { camera,controls,props,view,frames };
}
it("moves the actual camera at degrees/second across frame rates, preserves target, height and zoom, and stops at zero", () => {
  const s=scene(); const target=s.controls.target.clone(), y=s.camera.position.y, zoom=s.camera.zoom;
  const measure=(hz:number,speed:number)=>{s.view.rerender(createElement(CameraRig,{...s.props,orbitSpeed:speed}));const a=s.controls.getAzimuthalAngle();s.frames(hz,hz);return Math.abs(s.controls.getAzimuthalAngle()-a)*180/Math.PI;};
  expect(measure(30,1.5)).toBeCloseTo(1.5,6);expect(measure(120,1.5)).toBeCloseTo(1.5,6);expect(measure(60,3)).toBeCloseTo(3,6);
  expect(s.controls.target.distanceTo(target)).toBeLessThan(1e-9);expect(s.camera.position.y).toBeCloseTo(y,9);expect(s.camera.zoom).toBe(zoom);
  s.view.rerender(createElement(CameraRig,{...s.props,orbitSpeed:0}));const position=s.camera.position.clone();s.frames(60);expect(s.camera.position.distanceTo(position)).toBeLessThan(1e-9);s.controls.dispose();
});
it("yields to disabled controls, travel and manual orbit, then resumes after manual release without disrupting focus", () => {
  const s=scene();
  s.controls.enabled=false;const position=s.camera.position.clone();s.frames(4);expect(s.camera.position.distanceTo(position)).toBeLessThan(1e-9);
  s.controls.enabled=true;s.view.rerender(createElement(CameraRig,{...s.props,busy:true}));s.frames(4);expect(s.camera.position.distanceTo(position)).toBeLessThan(1e-9);
  s.view.rerender(createElement(CameraRig,s.props));s.frames(2);
  s.controls.dispatchEvent({type:"start",target:s.controls});s.camera.position.copy(s.controls.target).add(new THREE.Vector3(-12,8,5));s.camera.zoom=47;s.controls.update();const manual=s.camera.position.clone();s.frames(5);expect(s.camera.position.distanceTo(manual)).toBeLessThan(1e-9);expect(s.camera.zoom).toBe(47);
  s.controls.dispatchEvent({type:"end",target:s.controls});s.frames(5);expect(s.camera.position.distanceTo(manual)).toBeGreaterThan(.001);
  const navigationFocus={point:{x:3,z:4},deck:0 as const};s.view.rerender(createElement(CameraRig,{...s.props,navigationFocus}));s.frames(120);expect(s.controls.target.distanceTo(new THREE.Vector3(3,2.6,4))).toBeLessThan(.01);s.controls.dispose();
});
