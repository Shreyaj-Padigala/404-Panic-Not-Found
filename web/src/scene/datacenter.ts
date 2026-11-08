// Interactive 3D data center (Three.js).
//   - two rows of server racks with blinking LEDs (decorative)
//   - Compute Resource 1 & 2: status-colored light bars, floor rings, live CPU meters, labels
//   - cooling (CRAC units, spinning fans, cold-air particles), electrical (UPS/PDU, energy
//     pulses along cable trays), facility water (chiller + flowing pipes) — SIMULATED tags
//   - bloom glow, orbit controls, hover/click picking, smooth camera fly-to
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export type PickId = 'compute-1' | 'compute-2' | 'cooling' | 'water' | 'electrical';
export type SceneState = {
  resources: Array<{ id: string; status: string; cpu: number; mem: number; disk: number; assigned: boolean }>;
  facility: Array<{ id: string; status: string; value: number; unit: string }>;
};

const STATUS_HEX: Record<string, number> = { healthy: 0x2bffb4, normal: 0x2bffb4, warning: 0xffad33, critical: 0xff3b5c, offline: 0x5d6a7e };
const ACCENT = 0x3cf0ff;

type Pickable = {
  id: PickId;
  group: THREE.Group;
  accents: THREE.MeshStandardMaterial[]; // tinted by status
  ring?: THREE.Mesh;
  light?: THREE.PointLight;
  meter?: THREE.Mesh; // CPU bar (compute)
  label: CSS2DObject;
  status: string;
  focus: THREE.Vector3;
};

export class DataCenter {
  private renderer: THREE.WebGLRenderer;
  private labels: CSS2DRenderer;
  private composer: EffectComposer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private clock = new THREE.Clock();
  private picks = new Map<PickId, Pickable>();
  private hitTargets: THREE.Object3D[] = [];
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2(-9, -9);
  private hovered: Pickable | null = null;
  private selected: PickId | null = null;
  private fans: THREE.Object3D[] = [];
  private flowTextures: THREE.Texture[] = [];
  private particles: Array<{ points: THREE.Points; speed: number; from: THREE.Vector3; to: THREE.Vector3; spread: THREE.Vector3 }> = [];
  private leds!: THREE.InstancedMesh;
  private ledPhase: Float32Array = new Float32Array(0);
  private tween: { from: THREE.Vector3; to: THREE.Vector3; tFrom: THREE.Vector3; tTo: THREE.Vector3; t: number; dur: number } | null = null;
  private selectCb: (id: PickId | null) => void = () => {};
  private raf = 0;
  private disposed = false;
  private paused = false;
  private lastFrame = 0;
  /** Software/low-end GPU (or ?lite=1): no bloom, lower resolution, ~30 fps cap. */
  readonly lite: boolean;

  constructor(private host: HTMLElement) {
    const w = host.clientWidth;
    const hgt = host.clientHeight;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    const gl = this.renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
    this.lite = /swiftshader|llvmpipe|software|basic render/i.test(gpu) || new URLSearchParams(location.search).has('lite');
    this.renderer.setPixelRatio(this.lite ? 0.75 : Math.min(window.devicePixelRatio, 1.75));
    this.renderer.setSize(w, hgt);
    console.info(`[scene] renderer: ${gpu || 'unknown'} — ${this.lite ? 'lite' : 'full'} mode`);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    host.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.setSize(w, hgt);
    this.labels.domElement.className = 'scene-labels';
    host.appendChild(this.labels.domElement);

    this.scene.background = new THREE.Color(0x03060d);
    this.scene.fog = new THREE.FogExp2(0x03060d, 0.016);
    // Soft studio reflections so metal racks read clearly (very low intensity keeps the mood).
    if (!this.lite) {
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      this.scene.environmentIntensity = 0.35;
    }

    this.camera = new THREE.PerspectiveCamera(42, w / hgt, 0.1, 200);
    this.camera.position.set(22, 17, 24);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.minDistance = 7;
    this.controls.maxDistance = 46;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.target.set(0, 0.8, 0);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    if (!this.lite) this.composer.addPass(new UnrealBloomPass(new THREE.Vector2(w, hgt), 0.55, 0.5, 0.32));
    this.composer.addPass(new OutputPass());

    this.buildRoom();
    this.buildFloor();
    this.buildRacks();
    this.buildCompute('compute-1', new THREE.Vector3(-1.4, 0, -3.1), 0);
    this.buildCompute('compute-2', new THREE.Vector3(1.4, 0, 3.1), Math.PI);
    this.buildCooling();
    this.buildElectrical();
    this.buildWater();

    // Intro fly-in.
    this.flyTo(new THREE.Vector3(13, 9.5, 15), new THREE.Vector3(0, 0.8, 0), 2.2);

    const el = this.renderer.domElement;
    el.addEventListener('pointermove', this.onPointerMove);
    el.addEventListener('pointerleave', () => this.pointer.set(-9, -9));
    el.addEventListener('click', this.onClick);
    window.addEventListener('resize', this.onResize);
    this.loop();
  }

  /** While a full-screen panel covers the scene, render ~2 fps to keep the UI smooth and save GPU. */
  setPaused(paused: boolean) {
    this.paused = paused;
  }

  onSelect(cb: (id: PickId | null) => void) {
    this.selectCb = cb;
  }

  // ------------------------------------------------------------------ construction
  private std(color: number, opts: Partial<THREE.MeshStandardMaterialParameters> = {}) {
    return new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.6, ...opts });
  }

  private buildRoom() {
    this.scene.add(new THREE.HemisphereLight(0x6f9cff, 0x0a0f1a, 1.1));
    this.scene.add(new THREE.AmbientLight(0x2a3a55, this.lite ? 1.6 : 0.6));
    const key = new THREE.DirectionalLight(0xcfe2ff, 1.3);
    key.position.set(10, 20, 8);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0x8b7bff, 0.6);
    rim.position.set(-12, 8, -14);
    this.scene.add(rim);
    // Overhead fill lights above both aisles (full mode only).
    for (const z of [-5.2, 0, 5.2]) {
      if (!this.lite) {
        const fill = new THREE.PointLight(0x6fb8ff, 10, 14, 1.8);
        fill.position.set(0, 4.2, z);
        this.scene.add(fill);
      }
    }
  }

  private buildFloor() {
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(34, 24), this.std(0x070b14, { roughness: 0.32, metalness: 0.85 }));
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);

    // Raised-floor tile grid + perimeter glow.
    const grid = new THREE.GridHelper(34, 34, 0x2a6f9e, 0x163a5a);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.7;
    grid.position.y = 0.005;
    grid.scale.z = 24 / 34;
    this.scene.add(grid);
    const edge = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(34, 0.01, 24)),
      new THREE.LineBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.55 }),
    );
    edge.position.y = 0.01;
    this.scene.add(edge);

    // Cold aisle glow strip between the rows.
    const aisle = new THREE.Mesh(new THREE.PlaneGeometry(20, 1.6), new THREE.MeshBasicMaterial({ color: 0x1a6dff, transparent: true, opacity: 0.08 }));
    aisle.rotation.x = -Math.PI / 2;
    aisle.position.y = 0.012;
    this.scene.add(aisle);

    // Back wall panels (subtle).
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(34, 7), this.std(0x060a12, { roughness: 0.9, metalness: 0.2 }));
    wall.position.set(0, 3.5, -12);
    this.scene.add(wall);
    for (let i = -16; i <= 16; i += 4) {
      const stripe = new THREE.Mesh(new THREE.PlaneGeometry(0.04, 6.4), new THREE.MeshBasicMaterial({ color: 0x14324d }));
      stripe.position.set(i, 3.5, -11.98);
      this.scene.add(stripe);
    }
  }

  private buildRacks() {
    const ledPositions: THREE.Vector3[] = [];
    const placements: Array<[number, number, number]> = [];
    for (const [z, rot] of [
      [-3.1, 0],
      [3.1, Math.PI],
    ] as const) {
      for (let i = -6; i <= 6; i++) {
        const x = i * 1.4;
        if ((z < 0 && Math.abs(x - -1.4) < 0.1) || (z > 0 && Math.abs(x - 1.4) < 0.1)) continue; // compute racks
        placements.push([x, z, rot]);
      }
    }
    // Static decorative racks are merged into three meshes (bodies, fronts/units, edge lines):
    // ~300 draw calls become 3, which keeps the scene fast on any GPU.
    const bodies: THREE.BufferGeometry[] = [];
    const fronts: THREE.BufferGeometry[] = [];
    const edges: THREE.BufferGeometry[] = [];
    const bodyBox = new THREE.BoxGeometry(1.2, 2.5, 1.15);
    const edgeBox = new THREE.EdgesGeometry(bodyBox);
    for (const [x, z, rot] of placements) {
      const m = new THREE.Matrix4().makeRotationY(rot).setPosition(x, 0, z);
      const at = (g: THREE.BufferGeometry, ox: number, oy: number, oz: number) => g.clone().applyMatrix4(new THREE.Matrix4().makeTranslation(ox, oy, oz)).applyMatrix4(m);
      bodies.push(at(bodyBox, 0, 1.25, 0));
      edges.push(at(edgeBox, 0, 1.25, 0));
      fronts.push(at(new THREE.PlaneGeometry(1.02, 2.3), 0, 1.25, 0.576));
      for (let u = 0; u < 9; u++) fronts.push(at(new THREE.BoxGeometry(0.96, 0.17, 0.02), 0, 0.32 + u * 0.24, 0.585));
      const dir = rot === 0 ? 1 : -1;
      for (let u = 0; u < 9; u++) for (let k = 0; k < 2; k++) ledPositions.push(new THREE.Vector3(x + dir * (0.32 + k * 0.08), 0.32 + u * 0.24, z + dir * 0.6));
    }
    this.scene.add(new THREE.Mesh(mergeGeometries(bodies), this.std(0x1a2436, { roughness: 0.38, metalness: 0.75 })));
    this.scene.add(new THREE.Mesh(mergeGeometries(fronts.map((g) => (g.index ? g.toNonIndexed() : g))), this.std(0x0b1220, { roughness: 0.4, metalness: 0.6 })));
    this.scene.add(new THREE.LineSegments(mergeGeometries(edges), new THREE.LineBasicMaterial({ color: 0x3cf0ff, transparent: true, opacity: 0.22 })));
    const geo = new THREE.SphereGeometry(0.022, 6, 6);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
    this.leds = new THREE.InstancedMesh(geo, mat, ledPositions.length);
    const m = new THREE.Matrix4();
    ledPositions.forEach((p, i) => {
      m.setPosition(p);
      this.leds.setMatrixAt(i, m);
      this.leds.setColorAt(i, new THREE.Color(Math.random() < 0.85 ? 0x2bffb4 : 0x3cf0ff));
    });
    this.ledPhase = Float32Array.from(ledPositions, () => Math.random() * 100);
    this.scene.add(this.leds);
  }

  private label(title: string, sub: string, simulated = false) {
    const el = document.createElement('div');
    el.className = 'tag';
    el.innerHTML = `<div class="tag-title">${title}${simulated ? '<span class="tag-sim">SIMULATED</span>' : ''}</div><div class="tag-sub">${sub}</div>`;
    return new CSS2DObject(el);
  }

  private register(p: Omit<Pickable, 'status'>) {
    const full: Pickable = { ...p, status: 'healthy' };
    for (const m of p.accents) m.userData.base = m.color.getHex(); // identity color for "normal"
    this.picks.set(p.id, full);
    p.group.traverse((o) => {
      o.userData.pickId = p.id;
      if ((o as THREE.Mesh).isMesh) this.hitTargets.push(o);
    });
    p.label.element.addEventListener('click', () => this.select(p.id));
    p.label.element.style.pointerEvents = 'auto';
  }

  private buildCompute(id: PickId, pos: THREE.Vector3, rot: number) {
    const g = new THREE.Group();
    g.position.copy(pos);
    g.rotation.y = rot;
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.25, 2.7, 1.2), this.std(0x101a2b, { roughness: 0.3, metalness: 0.9 }));
    body.position.y = 1.35;
    g.add(body);
    const accent = this.std(0x2bffb4, { emissive: 0x2bffb4, emissiveIntensity: 1.6, roughness: 0.2 });
    const accent2 = accent.clone(); // crown: kept dimmer so it doesn't bloom into a slab
    accent2.userData.scale = 0.8;
    // Vertical light bars on both front edges + top crown.
    for (const x of [-0.6, 0.6]) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(0.05, 2.6, 0.05), accent);
      bar.position.set(x, 1.35, 0.6);
      g.add(bar);
    }
    // Crown: a thin glowing frame around the top edge (not a solid slab).
    for (const [w, d, x, z] of [
      [1.3, 0.05, 0, 0.6],
      [1.3, 0.05, 0, -0.6],
      [0.05, 1.25, 0.63, 0],
      [0.05, 1.25, -0.63, 0],
    ] as const) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(w, 0.05, d), accent2);
      bar.position.set(x, 2.73, z);
      g.add(bar);
    }
    // Glass front with server units.
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 2.5), new THREE.MeshPhysicalMaterial({ color: 0x0a1c2e, roughness: 0.1, metalness: 0.1, transmission: 0.2, transparent: true, opacity: 0.7 }));
    glass.position.set(0, 1.35, 0.605);
    g.add(glass);
    for (let u = 0; u < 10; u++) {
      const unit = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.16, 0.02), this.std(0x16243a, { emissive: 0x0b2a44, emissiveIntensity: 0.6 }));
      unit.position.set(-0.05, 0.3 + u * 0.235, 0.6);
      g.add(unit);
    }
    // CPU meter: a glowing vertical bar whose height is the live CPU %.
    const meterTrack = new THREE.Mesh(new THREE.BoxGeometry(0.07, 2.3, 0.02), new THREE.MeshBasicMaterial({ color: 0x0c1a2a }));
    meterTrack.position.set(0.5, 1.35, 0.615);
    g.add(meterTrack);
    const meterMat = new THREE.MeshBasicMaterial({ color: 0x2bffb4, toneMapped: false });
    const meter = new THREE.Mesh(new THREE.BoxGeometry(0.07, 1, 0.025), meterMat);
    meter.position.set(0.5, 0.2, 0.62);
    g.add(meter);
    // Floor ring + light.
    const ring = new THREE.Mesh(new THREE.RingGeometry(1.25, 1.42, 64), new THREE.MeshBasicMaterial({ color: 0x2bffb4, transparent: true, opacity: 0.8, side: THREE.DoubleSide, toneMapped: false }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(pos.x, 0.02, pos.z);
    this.scene.add(ring);
    const light = new THREE.PointLight(0x2bffb4, 6, 6, 1.6);
    light.position.set(0, 1.6, 1.6);
    g.add(light);
    this.scene.add(g);

    const label = this.label(id === 'compute-1' ? 'COMPUTE RESOURCE 1' : 'COMPUTE RESOURCE 2', 'waiting for telemetry…');
    label.position.set(0, 3.45, 0);
    g.add(label);
    this.register({ id, group: g, accents: [accent, accent2], ring, light, meter, label, focus: pos.clone().add(new THREE.Vector3(0, 1.3, 0)) });
  }

  private buildCooling() {
    const g = new THREE.Group();
    const accent = this.std(0x3cf0ff, { emissive: 0x3cf0ff, emissiveIntensity: 1.2 });
    for (const x of [-7.5, 7.5]) {
      const unit = new THREE.Group();
      unit.position.set(x, 0, -9.6);
      const body = new THREE.Mesh(new THREE.BoxGeometry(3.2, 2.6, 1.4), this.std(0x0f1726, { metalness: 0.75, roughness: 0.4 }));
      body.position.y = 1.3;
      unit.add(body);
      for (const fx of [-0.8, 0.8]) {
        const housing = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.08, 32), this.std(0x0a1220));
        housing.rotation.x = Math.PI / 2;
        housing.position.set(fx, 1.55, 0.72);
        unit.add(housing);
        const fan = new THREE.Group();
        for (let b = 0; b < 5; b++) {
          const blade = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.52, 0.02), this.std(0x7fb6d8, { metalness: 0.9, roughness: 0.25 }));
          blade.position.y = 0.26;
          const pivot = new THREE.Group();
          pivot.rotation.z = (b / 5) * Math.PI * 2;
          pivot.add(blade);
          fan.add(pivot);
        }
        fan.position.set(fx, 1.55, 0.78);
        unit.add(fan);
        this.fans.push(fan);
        const glow = new THREE.Mesh(new THREE.TorusGeometry(0.63, 0.025, 8, 48), accent);
        glow.position.set(fx, 1.55, 0.77);
        unit.add(glow);
      }
      const strip = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.05, 0.05), accent);
      strip.position.set(0, 0.35, 0.72);
      unit.add(strip);
      g.add(unit);
      // Cold-air particles flowing from the unit into the cold aisle.
      this.addFlow(new THREE.Vector3(x, 0.4, -8.6), new THREE.Vector3(x * 0.15, 0.6, 0), new THREE.Vector3(1.4, 0.5, 0.6), 0x6fd8ff, 160, 0.35);
    }
    this.scene.add(g);
    const label = this.label('COOLING SYSTEM', 'supply air —', true);
    label.position.set(0, 3.4, -9.6);
    g.add(label);
    this.register({ id: 'cooling', group: g, accents: [accent], label, focus: new THREE.Vector3(0, 1.4, -9.2) });
  }

  private dashedTexture(color: string) {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 8;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillRect(0, 0, 128, 8);
    const grad = ctx.createLinearGradient(0, 0, 64, 0);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(1, color);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 8);
    const t = new THREE.CanvasTexture(c);
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    this.flowTextures.push(t);
    return t;
  }

  private pipe(points: THREE.Vector3[], radius: number, color: number, flowColor: string, repeat: number) {
    const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.05);
    const shell = new THREE.Mesh(new THREE.TubeGeometry(curve, 120, radius, 12), this.std(0x0e1726, { metalness: 0.85, roughness: 0.3, transparent: true, opacity: 0.55 }));
    const tex = this.dashedTexture(flowColor);
    tex.repeat.set(repeat, 1);
    const flowMat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, color, toneMapped: false, depthWrite: false, blending: THREE.AdditiveBlending });
    const flow = new THREE.Mesh(new THREE.TubeGeometry(curve, 120, radius * 0.7, 8), flowMat);
    return { shell, flow, flowMat };
  }

  private buildElectrical() {
    const g = new THREE.Group();
    const accent = this.std(0xffd84d, { emissive: 0xffd84d, emissiveIntensity: 1.3 });
    for (let i = 0; i < 3; i++) {
      const cab = new THREE.Mesh(new THREE.BoxGeometry(1.0, 2.3, 1.2), this.std(0x111827, { metalness: 0.8 }));
      cab.position.set(-14.6, 1.15, -3 + i * 1.2);
      g.add(cab);
      const panel = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.4), accent);
      panel.position.set(-14.09, 1.7, -3 + i * 1.2);
      panel.rotation.y = Math.PI / 2;
      g.add(panel);
    }
    // Overhead cable trays to both rack rows with travelling energy pulses.
    for (const z of [-3.1, 3.1]) {
      const { shell, flow } = this.pipe([new THREE.Vector3(-14.1, 2.3, z * 0.4), new THREE.Vector3(-12, 3.1, z), new THREE.Vector3(9.5, 3.1, z)], 0.07, 0xffd84d, 'rgba(255,216,77,1)', 14);
      g.add(shell, flow);
    }
    this.scene.add(g);
    const label = this.label('ELECTRICAL', 'power demand —', true);
    label.position.set(-14.6, 3.2, -1.8);
    g.add(label);
    this.register({ id: 'electrical', group: g, accents: [accent], label, focus: new THREE.Vector3(-13.5, 1.4, -1.8) });
  }

  private buildWater() {
    const g = new THREE.Group();
    const accent = this.std(0x2f8bff, { emissive: 0x2f8bff, emissiveIntensity: 1.2 });
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.1, 2.8, 40), this.std(0x0e1a2c, { metalness: 0.9, roughness: 0.25 }));
    tank.position.set(14.2, 1.4, -7.5);
    g.add(tank);
    for (const y of [0.5, 1.4, 2.3]) {
      const band = new THREE.Mesh(new THREE.TorusGeometry(1.12, 0.03, 8, 48), accent);
      band.rotation.x = Math.PI / 2;
      band.position.set(14.2, y, -7.5);
      g.add(band);
    }
    const chiller = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.4, 2.2), this.std(0x101828, { metalness: 0.8 }));
    chiller.position.set(14.2, 0.7, -3.8);
    g.add(chiller);
    // Supply/return loops to both CRAC units.
    for (const [x, off] of [
      [-7.5, 0.25],
      [7.5, -0.25],
    ] as const) {
      const { shell, flow } = this.pipe([new THREE.Vector3(13.4, 0.9 + off, -7.5), new THREE.Vector3(11, 0.4 + off, -10.6), new THREE.Vector3(x, 0.4 + off, -10.6)], 0.09, 0x2f8bff, 'rgba(90,170,255,1)', 10);
      g.add(shell, flow);
    }
    this.scene.add(g);
    const label = this.label('FACILITY WATER', 'today —', true);
    label.position.set(14.2, 3.5, -7.5);
    g.add(label);
    this.register({ id: 'water', group: g, accents: [accent], label, focus: new THREE.Vector3(13.5, 1.3, -6.5) });
  }

  private addFlow(from: THREE.Vector3, to: THREE.Vector3, spread: THREE.Vector3, color: number, count: number, speed: number) {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(count * 3);
    const seeds = new Float32Array(count);
    for (let i = 0; i < count; i++) seeds[i] = Math.random();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('seed', new THREE.BufferAttribute(seeds, 1));
    const points = new THREE.Points(geo, new THREE.PointsMaterial({ color, size: 0.07, transparent: true, opacity: 0.75, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
    this.scene.add(points);
    this.particles.push({ points, speed, from, to, spread });
  }

  // ------------------------------------------------------------------ live state
  update(state: SceneState) {
    for (const r of state.resources) {
      const p = this.picks.get(r.id as PickId);
      if (!p) continue;
      this.setStatus(p, r.status);
      if (p.meter) {
        const h = Math.max(0.02, Math.min(1, r.cpu / 100)) * 2.3;
        p.meter.scale.y = h;
        p.meter.position.y = 0.2 + h / 2;
        (p.meter.material as THREE.MeshBasicMaterial).color.setHex(r.status === 'offline' ? STATUS_HEX.offline : r.cpu > 90 ? STATUS_HEX.critical : r.cpu > 75 ? STATUS_HEX.warning : STATUS_HEX.healthy);
      }
      const sub = r.status === 'offline' ? 'OFFLINE · no telemetry' : `CPU ${r.cpu.toFixed(1)}% · MEM ${r.mem.toFixed(1)}%${r.assigned ? ' · TECH ASSIGNED' : ''}`;
      p.label.element.querySelector('.tag-sub')!.textContent = sub;
      p.label.element.dataset.status = r.status;
    }
    for (const f of state.facility) {
      const p = this.picks.get(f.id as PickId);
      if (!p) continue;
      this.setStatus(p, f.status);
      const v = f.unit === 'L' ? `${Math.round(f.value).toLocaleString()} L today` : `${f.value} ${f.unit}`;
      p.label.element.querySelector('.tag-sub')!.textContent = v;
      p.label.element.dataset.status = f.status;
    }
  }

  private setStatus(p: Pickable, status: string) {
    p.status = status;
    const isFacility = !['compute-1', 'compute-2'].includes(p.id);
    const hex = isFacility && status === 'normal' ? undefined : STATUS_HEX[status] ?? ACCENT;
    for (const m of p.accents) {
      if (hex !== undefined) {
        m.color.setHex(hex);
        m.emissive.setHex(hex);
      } else {
        // Facility systems keep their identity color while normal.
        const base = (m.userData.base as number) ?? m.color.getHex();
        m.userData.base = base;
        m.color.setHex(base);
        m.emissive.setHex(base);
      }
    }
    if (p.ring) (p.ring.material as THREE.MeshBasicMaterial).color.setHex(hex ?? ACCENT);
    if (p.light) p.light.color.setHex(hex ?? ACCENT);
  }

  // ------------------------------------------------------------------ interaction
  private onPointerMove = (e: PointerEvent) => {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  };

  private onClick = () => {
    if (this.hovered) this.select(this.hovered.id);
  };

  select(id: PickId | null) {
    this.selected = id;
    for (const p of this.picks.values()) p.label.element.classList.toggle('selected', p.id === id);
    if (id) {
      const p = this.picks.get(id)!;
      const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target).normalize();
      const dist = id.startsWith('compute') ? 8.5 : 11;
      this.flyTo(p.focus.clone().add(dir.multiplyScalar(dist)).setY(Math.max(4, p.focus.y + 4.2)), p.focus, 1.1);
    } else {
      this.flyTo(new THREE.Vector3(13, 9.5, 15), new THREE.Vector3(0, 0.8, 0), 1.2);
    }
    this.selectCb(id);
  }

  private flyTo(pos: THREE.Vector3, target: THREE.Vector3, dur: number) {
    this.tween = { from: this.camera.position.clone(), to: pos, tFrom: this.controls.target.clone(), tTo: target, t: 0, dur };
  }

  private onResize = () => {
    const w = this.host.clientWidth;
    const hgt = this.host.clientHeight;
    this.camera.aspect = w / hgt;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, hgt);
    this.composer.setSize(w, hgt);
    this.labels.setSize(w, hgt);
  };

  // ------------------------------------------------------------------ animation
  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const nowMs = performance.now();
    if (this.paused && nowMs - this.lastFrame < 500) return;
    if (this.lite && nowMs - this.lastFrame < 50) return;
    this.lastFrame = nowMs;
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const t = this.clock.elapsedTime;

    if (this.tween) {
      this.tween.t += dt / this.tween.dur;
      const k = this.tween.t >= 1 ? 1 : 1 - Math.pow(1 - this.tween.t, 3);
      this.camera.position.lerpVectors(this.tween.from, this.tween.to, k);
      this.controls.target.lerpVectors(this.tween.tFrom, this.tween.tTo, k);
      if (this.tween.t >= 1) this.tween = null;
    }
    this.controls.update();

    // Hover picking.
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects(this.hitTargets, false)[0];
    const hp = hit ? this.picks.get(hit.object.userData.pickId) ?? null : null;
    if (hp !== this.hovered) {
      this.hovered = hp;
      this.renderer.domElement.style.cursor = hp ? 'pointer' : 'grab';
      for (const p of this.picks.values()) p.label.element.classList.toggle('hover', p === hp);
    }

    // Status pulses: critical blinks fast, warning breathes, selected glows brighter.
    for (const p of this.picks.values()) {
      const pulse = p.status === 'critical' ? 0.55 + 0.45 * Math.abs(Math.sin(t * 5)) : p.status === 'warning' ? 0.7 + 0.3 * Math.sin(t * 2.4) : p.status === 'offline' ? 0.15 : 1;
      const boost = (p === this.hovered ? 1.35 : 1) * (p.id === this.selected ? 1.25 : 1);
      for (const m of p.accents) m.emissiveIntensity = 1.4 * pulse * boost * ((m.userData.scale as number) ?? 1);
      if (p.light) p.light.intensity = 6 * pulse * boost;
      if (p.ring) {
        p.ring.scale.setScalar(1 + 0.04 * Math.sin(t * 2 + (p.id === 'compute-2' ? 1 : 0)) + (p.id === this.selected ? 0.08 : 0));
      }
    }

    // Fans, flows, LEDs.
    const coolingStatus = this.picks.get('cooling')?.status;
    const fanSpeed = coolingStatus === 'critical' ? 2 : coolingStatus === 'warning' ? 14 : 9;
    for (const f of this.fans) f.rotation.z -= dt * fanSpeed;
    for (const tex of this.flowTextures) tex.offset.x -= dt * 0.9;
    for (const fl of this.particles) {
      const pos = fl.points.geometry.getAttribute('position') as THREE.BufferAttribute;
      const seed = fl.points.geometry.getAttribute('seed') as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        const s = seed.getX(i);
        const k = (s + t * fl.speed * (0.6 + s * 0.8)) % 1;
        pos.setXYZ(
          i,
          fl.from.x + (fl.to.x - fl.from.x) * k + Math.sin(s * 91 + t) * fl.spread.x * 0.5,
          fl.from.y + (fl.to.y - fl.from.y) * k + Math.sin(s * 37) * fl.spread.y * 0.5,
          fl.from.z + (fl.to.z - fl.from.z) * k + Math.cos(s * 53 + t * 0.5) * fl.spread.z * 0.5,
        );
      }
      pos.needsUpdate = true;
    }
    if (this.leds) {
      const c = new THREE.Color();
      for (let i = 0; i < this.ledPhase.length; i++) {
        const on = Math.sin(t * (1.5 + (this.ledPhase[i] % 3)) + this.ledPhase[i]) > -0.2;
        c.setHex(on ? (i % 7 === 0 ? 0x3cf0ff : 0x2bffb4) : 0x07120e);
        this.leds.setColorAt(i, c);
      }
      this.leds.instanceColor!.needsUpdate = true;
    }

    this.composer.render();
    this.labels.render(this.scene, this.camera);
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    this.renderer.dispose();
    this.host.replaceChildren();
  }
}
