import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  appearanceSeed,
  buildEmissiveVoxels,
  pixelBee,
  pixelHive,
  pixelHoney,
  pixelPerch,
  VoxelBuilder,
  voxelSurface,
  type VoxelTwinkler,
} from "./swarm-voxel";
import { honeyArc } from "./swarm-ballistics";
import { assignBerths, berthPosition } from "./swarm-berths";
import { beeState, messageRoutes, type BeeState, type SwarmMember, type SwarmMessage } from "./swarm-model";
import { swarmScene as t } from "../locales/zh-CN";
import type { SwarmSkin } from "../plugins/types";

type ParticleMotionState = {
  geometry: THREE.BufferGeometry;
  baseX: Float32Array;
  baseZ: Float32Array;
  phases: Float32Array;
  speeds: Float32Array;
  motion: "static" | "fall" | "float";
  speed: number;
  drift: number;
};

type Bee = { member: SwarmMember; group: THREE.Group; wings: THREE.Mesh[]; scarf?: THREE.Group; body: THREE.MeshStandardMaterial; perch?: ReturnType<typeof pixelPerch>; berth?: ReturnType<typeof berthPosition>; label: HTMLButtonElement; state: BeeState; index: number; born: number; receivedAt: number; initialized: boolean };
type Flight = { from: string; to: string; text: string; start: number; arrivedAt?: number; origin?: THREE.Vector3; target?: THREE.Vector3; lift: number; shell: THREE.Group; splash: THREE.Group };
const colors: Record<BeeState, number> = { running: 0xffc844, waiting: 0xffd34d, done: 0xffc844, error: 0xf17b78, ended: 0xb2b0a3, unknown: 0xc5bd9d };
const statusColors: Record<BeeState, number> = { running: 0x27855f, waiting: 0x5963d6, done: 0x737d91, error: 0xc64949, ended: 0x737d91, unknown: 0x737d91 };

/** One bounded, disposable scene shared by the native sidebar and offline demo. */
export class SwarmScene {
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(43, 1, 0.1, 60);
  private renderer: THREE.WebGLRenderer;
  private controls: OrbitControls;
  private bees = new Map<string, Bee>();
  private berths = new Map<string, number>();
  private flights: Flight[] = [];
  private frame = 0;
  private clock = 0;
  private lastTime = 0;
  private idleTimer = 0;
  private hasRunningBee = false;
  private lastSeq: number | undefined;
  private paused = false;
  private visible = true;
  private disposed = false;
  private width = 1;
  private height = 1;
  private resize: ResizeObserver;
  private intersection: IntersectionObserver;
  private labels = document.createElement("div");
  private dock = document.createElement("div");
  private mailFrom = document.createElement("button");
  private mailTo = document.createElement("button");
  private mailText = document.createElement("div");
  private mailState = document.createElement("span");
  private hive = new THREE.Group();
  private lightGroup = new THREE.Group();
  private spaceGroup = new THREE.Group();
  private hiveMaterials: THREE.MeshStandardMaterial[] = [];
  private twinklers: VoxelTwinkler[] = [];
  private particleState: ParticleMotionState | null = null;
  private skin: SwarmSkin | null = null;
  private onSelect: (id: string) => void;
  private wardrobe = 0;

  constructor(private host: HTMLElement, onSelect: (id: string) => void, onFailure: () => void, initialSkin: SwarmSkin | null = null) {
    this.onSelect = onSelect;
    this.skin = initialSkin;
    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = this.skin?.lighting?.exposure ?? 1.05;
    this.renderer.domElement.setAttribute("aria-hidden", "true");
    this.renderer.domElement.addEventListener("webglcontextlost", this.contextLost);
    this.renderer.domElement.addEventListener("pointerdown", this.pointerDown);
    this.renderer.domElement.addEventListener("pointerup", this.pointerUp);
    this.failure = onFailure;
    this.labels.className = "swarm-scene-labels";
    this.dock.className = "swarm-message-dock";
    this.dock.setAttribute("role", "status");
    this.dock.setAttribute("aria-live", "polite");
    const route = document.createElement("div");
    route.className = "swarm-message-route";
    this.mailFrom.type = this.mailTo.type = "button";
    this.mailFrom.onclick = () => { const flight = this.flights[0]; if (flight) this.onSelect(flight.from); };
    this.mailTo.onclick = () => { const flight = this.flights[0]; if (flight) this.onSelect(flight.to); };
    const arrow = document.createElement("span");
    arrow.textContent = "→";
    arrow.setAttribute("aria-hidden", "true");
    this.mailState.className = "swarm-message-state";
    this.mailText.className = "swarm-message-text";
    route.append(this.mailFrom, arrow, this.mailTo, this.mailState);
    this.dock.append(route, this.mailText);
    this.showMail(undefined, "idle");
    host.append(this.renderer.domElement, this.labels, this.dock);
    this.camera.position.set(0, 5.2, 13.8);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0, 0);
    this.controls.enableDamping = false;
    this.controls.enablePan = false;
    this.controls.minDistance = 7;
    this.controls.maxDistance = 22;
    this.controls.minPolarAngle = 0.45;
    this.controls.maxPolarAngle = 1.65;
    this.controls.addEventListener("change", this.renderStatic);
    this.scene.add(this.lightGroup, this.hive, this.spaceGroup);
    this.buildLights();
    this.buildHive();
    this.buildSpace();
    this.resize = new ResizeObserver(() => this.measure());
    this.resize.observe(host);
    this.intersection = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.schedule();
    });
    this.intersection.observe(host);
    document.addEventListener("visibilitychange", this.schedule);
    this.measure();
    this.schedule();
  }

  private failure: () => void;
  private pointer = { x: 0, y: 0 };
  private pointerDown = (event: PointerEvent) => { this.pointer = { x: event.clientX, y: event.clientY }; };
  private pointerUp = (event: PointerEvent) => {
    if (Math.hypot(event.clientX - this.pointer.x, event.clientY - this.pointer.y) > 5) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((event.clientX - rect.left) / rect.width * 2 - 1, -(event.clientY - rect.top) / rect.height * 2 + 1), this.camera);
    const hit = ray.intersectObjects([...this.bees.values()].map((bee) => bee.group), true)[0];
    let object: THREE.Object3D | null = hit?.object ?? null;
    while (object) {
      if (object.userData.memberId) { this.onSelect(object.userData.memberId); break; }
      object = object.parent;
    }
  };
  private contextLost = (event: Event) => { event.preventDefault(); this.setPaused(true); this.failure(); };
  private clearGroup(group: THREE.Group) {
    for (const child of [...group.children]) {
      group.remove(child);
      this.disposeObject(child);
    }
  }
  private buildLights() {
    this.clearGroup(this.lightGroup);
    const lighting = this.skin?.lighting;
    this.renderer.toneMappingExposure = lighting?.exposure ?? 1.05;
    const hemi = lighting?.hemisphere;
    this.lightGroup.add(
      new THREE.HemisphereLight(hemi?.sky ?? 0xf5fcff, hemi?.ground ?? 0xa6bc80, hemi?.intensity ?? 2.3),
    );
    const keyCfg = lighting?.key;
    const key = new THREE.DirectionalLight(keyCfg?.color ?? 0xfff0cc, keyCfg?.intensity ?? 2.4);
    const [kx, ky, kz] = keyCfg?.position ?? [-4, 8, 6];
    key.position.set(kx, ky, kz);
    this.lightGroup.add(key);
    const rimCfg = lighting?.rim;
    const rim = new THREE.DirectionalLight(rimCfg?.color ?? 0xd9eaf3, rimCfg?.intensity ?? 0.8);
    const [rx, ry, rz] = rimCfg?.position ?? [-4, 6, -5];
    rim.position.set(rx, ry, rz);
    this.lightGroup.add(rim);
  }
  private buildHive() {
    this.clearGroup(this.hive);
    const built = pixelHive(this.skin?.hive);
    this.hive.add(built.group);
    this.hiveMaterials = [...built.materials.values()];
    this.twinklers.push(...built.twinklers);
  }
  private buildSpace() {
    this.clearGroup(this.spaceGroup);
    this.particleState = null;
    const env = this.skin?.environment;
    const g = env?.ground;
    const groundBase = g?.base ?? 0xc7d99a;
    const groundAlt = g?.alt ?? 0xb4ce84;
    const groundPath = g?.path ?? 0xe6cf9c;
    const groundSub = g?.subLayer ?? 0xb5c586;
    const groundDeep = g?.baseLayer ?? 0xd7c59e;
    const trunk = env?.trunk;
    const trunkMain = trunk?.main ?? 0x927451;
    const trunkKnot = trunk?.knot ?? 0xa58358;
    const trunkBranch = trunk?.branch ?? 0x9d7c52;

    const meadow = new VoxelBuilder(0.28);
    for (let x = -18; x <= 18; x++) for (let z = -13; z <= 13; z++) {
      if (x * x / 324 + z * z / 169 > 1) continue;
      const path = (x + 1) ** 2 + (z - 3) ** 2 < 19;
      meadow.box(path ? groundPath : (x * 13 + z * 7) % 6 === 0 ? groundAlt : groundBase, x, -8, z, 1, 0.65, 1);
    }
    meadow.box(groundSub, 0, -8.9, 0, 26, 1.2, 18);
    meadow.box(groundDeep, 0, -9.7, 0, 22, 0.6, 14);
    // A branch carries the little hive; foliage consists of chunky pixel clusters.
    meadow.box(trunkMain, 12, 0, -5, 2.6, 17, 2.6);
    meadow.box(trunkKnot, 11, 4, -5, 3, 2, 3);
    meadow.box(trunkBranch, 6, 4.8, -2.5, 12, 1.4, 2);
    meadow.box(trunkBranch, 1.3, 4.8, -0.8, 3, 1.4, 3);
    const foliageBoxes = env?.foliage?.length
      ? env.foliage
      : ([
          [0x91b583, 13, 10, -5, 8, 5, 8],
          [0xacc996, 9, 9, -5, 7, 5, 7],
          [0xa4c18d, 16, 8, -4, 6, 4, 6],
          [0xbad39d, 12, 12, -5, 5, 3, 5],
          [0xc9dca6, 9, 7, -4, 5, 3, 5],
        ] as const);
    this.spaceGroup.add(voxelSurface(foliageBoxes, 0.28));
    if (env?.flowers !== null) {
      const flowerPetals = env?.flowers?.petals?.length
        ? env.flowers.petals
        : [0xf0a9a1, 0xc6d1ef, 0xe7c0da, 0xf8f8e4];
      const flowerStem = env?.flowers?.stem ?? 0x83a96d;
      const flowerCenter = env?.flowers?.center ?? 0xdde3c1;
      for (let i = 0; i < 28; i++) {
        const a = i * 2.399;
        const radius = 9 + i % 6;
        const x = Math.cos(a) * radius, z = Math.sin(a) * radius * 0.65;
        const color = flowerPetals[i % flowerPetals.length];
        meadow.box(flowerStem, x, -6.9, z, 0.3, 1.8, 0.3);
        meadow.box(color, x, -5.9, z, 1.5, 0.5, 0.6);
        meadow.box(color, x, -5.9, z, 0.6, 0.5, 1.5);
        meadow.box(flowerCenter, x, -5.55, z, 0.5, 0.3, 0.5);
      }
    }
    this.spaceGroup.add(meadow.build(true).group);

    if (env?.props?.length) {
      for (const prop of env.props) {
        const propGroup = new THREE.Group();
        const unit = prop.unit ?? 0.24;
        if (prop.boxes?.length) {
          const builder = new VoxelBuilder(unit);
          for (const [color, x, y, z, w, h, d] of prop.boxes) {
            builder.box(color, x, y, z, w, h, d);
          }
          propGroup.add(builder.build(true).group);
        }
        if (prop.emissiveBoxes?.length) {
          const em = buildEmissiveVoxels(prop.emissiveBoxes, unit);
          propGroup.add(em.group);
          this.twinklers.push(...em.twinklers);
        }
        if (prop.position) {
          propGroup.position.set(prop.position[0], prop.position[1], prop.position[2]);
        }
        this.spaceGroup.add(propGroup);
      }
    }

    const cloudMain = env?.clouds?.main ?? 0xfffff5;
    const cloudShade = env?.clouds?.shade ?? 0xf6f8ef;
    const clouds = new VoxelBuilder(0.32);
    for (const [x, y, z, size] of [[-15, 10, -12, 1], [14, 13, -19, 0.8], [-6, 14, -20, 0.6]]) {
      clouds.box(cloudMain, x, y, z, 6 * size, 1.7 * size, 2 * size);
      clouds.box(cloudMain, x - 0.7, y + 1.2 * size, z, 3 * size, 1.5 * size, 2 * size);
      clouds.box(cloudShade, x + 1.5 * size, y + 0.5 * size, z - 0.4, 3 * size, 1.2 * size, 2 * size);
    }
    if (env?.clouds?.celestialBox !== null) {
      if (env?.clouds?.celestialBox) {
        const [cc, cx, cy, cz, cw, ch, cd] = env.clouds.celestialBox;
        clouds.box(cc, cx, cy, cz, cw, ch, cd);
      } else {
        clouds.box(env?.clouds?.celestial ?? 0xffdc8f, -18, 16, -20, 3, 3, 1);
      }
    }
    this.spaceGroup.add(clouds.build(true).group);

    const pCfg = this.skin?.particles;
    const count = Math.round(pCfg?.count ?? 100);
    if (count > 0) {
      const positions = new Float32Array(count * 3);
      const baseX = new Float32Array(count);
      const baseZ = new Float32Array(count);
      const phases = new Float32Array(count);
      const speeds = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        // Deterministic particles keep screenshots and remounts stable.
        const bx = Math.sin(i * 128.71) * 7;
        const by = Math.cos(i * 17.17) * 4 + 1.2;
        const bz = Math.sin(i * 71.13) * 6 - 2;
        positions[i * 3] = bx;
        positions[i * 3 + 1] = pCfg?.motion && pCfg.motion !== "static" ? by : Math.cos(i * 17.17) * 4;
        positions[i * 3 + 2] = bz;
        baseX[i] = bx;
        baseZ[i] = bz;
        phases[i] = i * 1.37;
        speeds[i] = 0.75 + (i % 5) * 0.14;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      const material = new THREE.PointsMaterial({
        color: pCfg?.color ?? 0xe8eff1,
        size: pCfg?.size ?? 0.035,
        opacity: pCfg?.opacity ?? 0.45,
        transparent: true,
      });
      this.spaceGroup.add(new THREE.Points(geometry, material));
      const motion = pCfg?.motion ?? "static";
      if (motion !== "static") {
        this.particleState = {
          geometry,
          baseX,
          baseZ,
          phases,
          speeds,
          motion,
          speed: pCfg?.speed ?? 1.15,
          drift: pCfg?.drift ?? 0.45,
        };
      }
    }
  }
  setSkin(nextSkin: SwarmSkin | null) {
    if (this.disposed) return;
    this.skin = nextSkin;
    this.twinklers = [];
    this.buildLights();
    this.buildHive();
    this.buildSpace();
    for (const bee of this.bees.values()) {
      const next = pixelBee(appearanceSeed(`${bee.member.id}:${this.wardrobe}`), this.skin?.bee);
      next.group.position.copy(bee.group.position);
      next.group.rotation.copy(bee.group.rotation);
      next.group.visible = bee.group.visible;
      next.group.userData.memberId = bee.member.id;
      this.scene.remove(bee.group);
      this.disposeObject(bee.group);
      bee.group = next.group;
      bee.wings = next.wings;
      bee.scarf = next.scarf;
      bee.body = next.body;
      bee.body.color.setHex(colors[bee.state]);
      this.scene.add(next.group);

      if (bee.berth) {
        if (bee.perch) {
          this.scene.remove(bee.perch.group);
          this.disposeObject(bee.perch.group);
        }
        const perch = pixelPerch(appearanceSeed(bee.member.id), this.skin?.perch);
        perch.group.position.set(bee.berth.x, bee.berth.y - 0.4, bee.berth.z);
        perch.group.visible = bee.state !== "running";
        perch.indicator.color.setHex(statusColors[bee.state]);
        this.scene.add(perch.group);
        bee.perch = perch;
      }
    }
    this.schedule();
  }
  private makeBee(member: SwarmMember, index: number, animate: boolean): Bee {
    const { group, wings, scarf, body } = pixelBee(appearanceSeed(`${member.id}:${this.wardrobe}`), this.skin?.bee);
    group.userData.memberId = member.id;
    const label = document.createElement("button");
    label.type = "button";
    label.className = "swarm-bee-label";
    label.addEventListener("click", () => this.onSelect(member.id));
    this.labels.append(label);
    this.scene.add(group);
    const slot = this.berths.get(member.id);
    const berth = slot === undefined ? undefined : berthPosition(slot);
    const perch = berth ? pixelPerch(appearanceSeed(member.id), this.skin?.perch) : undefined;
    if (perch && berth) {
      perch.group.position.set(berth.x, berth.y - 0.4, berth.z);
      this.scene.add(perch.group);
    }
    return { member, group, wings, scarf, body, perch, berth, label, state: "running", index, born: animate ? this.clock : -10, receivedAt: -10, initialized: false };
  }

  shuffleLooks() {
    this.wardrobe++;
    for (const bee of this.bees.values()) {
      const next = pixelBee(appearanceSeed(`${bee.member.id}:${this.wardrobe}`), this.skin?.bee);
      next.group.position.copy(bee.group.position);
      next.group.rotation.copy(bee.group.rotation);
      next.group.visible = bee.group.visible;
      next.group.userData.memberId = bee.member.id;
      this.scene.remove(bee.group);
      this.disposeObject(bee.group);
      bee.group = next.group; bee.wings = next.wings; bee.scarf = next.scarf; bee.body = next.body;
      bee.body.color.setHex(colors[bee.state]);
      this.scene.add(next.group);
    }
    this.renderStatic();
  }

  setData(members: readonly SwarmMember[], messages: readonly SwarmMessage[]) {
    if (this.disposed) return;
    this.hasRunningBee = members.some((member) => member.status === "running");
    this.berths = assignBerths(members.filter((member) => member.name !== null).map((member) => member.id), this.berths);
    const existing = new Set(members.map((m) => m.id));
    for (const [id, bee] of this.bees) if (!existing.has(id)) {
      this.scene.remove(bee.group);
      this.disposeObject(bee.group);
      if (bee.perch) { this.scene.remove(bee.perch.group); this.disposeObject(bee.perch.group); }
      bee.label.remove();
      this.bees.delete(id);
    }
    let index = 0;
    for (const member of members) {
      let bee = this.bees.get(member.id);
      if (!bee) {
        bee = this.makeBee(member, index, this.lastSeq !== undefined);
        this.bees.set(member.id, bee);
      }
      bee.index = index++;
      bee.member = member;
      bee.state = beeState(member, messages);
      if (bee.perch) {
        bee.perch.group.visible = bee.state !== "running";
        bee.perch.indicator.color.setHex(statusColors[bee.state]);
      }
      bee.label.textContent = member.name ?? t.coordinator;
      bee.label.dataset.state = bee.state;
      bee.label.title = `${member.name ?? t.coordinator} · ${t.states[bee.state]} · ${t.openSession}`;
      bee.label.setAttribute("aria-label", bee.label.title);
      bee.group.visible = member.name !== null;
      bee.body.color.setHex(colors[bee.state]);
    }
    const latest = messages.reduce((max, m) => Math.max(max, m.seq), 0);
    if (this.lastSeq !== undefined) {
      const fresh = messages.filter((m) => m.seq > this.lastSeq!).sort((a, b) => a.seq - b.seq).slice(-12);
      for (const message of fresh) for (const route of messageRoutes(message, members)) {
        // Preserve the current delivery; bound only the waiting queue.
        if (this.flights.length >= 16) this.removeFlight(this.flights[1]);
        const shell = pixelHoney(this.skin?.delivery);
        const makeDrops = (count: number) => {
          const group = new THREE.Group();
          const geometry = new THREE.BoxGeometry(0.12, 0.12, 0.12);
          const splashPalette = this.skin?.delivery?.splashColors?.length
            ? this.skin.delivery.splashColors
            : [0xffba29];
          const splashEmissive = this.skin?.delivery?.splashEmissive ?? 0x7c4100;
          const mats = splashPalette.map(
            (color) =>
              new THREE.MeshStandardMaterial({
                color,
                roughness: 0.4,
                emissive: splashEmissive,
                emissiveIntensity: 0.25,
              }),
          );
          for (let i = 0; i < count; i++) group.add(new THREE.Mesh(geometry, mats[i % mats.length]));
          return group;
        };
        const splash = makeDrops(14);
        for (const effect of [shell, splash]) { effect.visible = false; this.scene.add(effect); }
        this.flights.push({ ...route, start: -1, lift: 1.8, shell, splash });
      }
    }
    this.lastSeq = Math.max(this.lastSeq ?? 0, latest);
    this.renderStatic();
  }
  setPaused(value: boolean) { this.paused = value; this.schedule(); }
  reset() { this.camera.position.set(0, 5.2, 13.8); this.controls.target.set(0, 0, 0); this.controls.update(); this.renderStatic(); }
  private measure() {
    this.width = this.host.clientWidth || 1;
    this.height = Math.max(1, this.host.clientHeight - this.dock.offsetHeight);
    this.labels.style.height = `${this.height}px`;
    this.camera.aspect = this.width / this.height;
    // Fit the whole swarm in the narrow desktop inspector, not just its center.
    const fitWidth = 2 * Math.atan(6.5 / (this.camera.position.length() * this.camera.aspect));
    this.camera.fov = Math.max(43, Math.min(82, THREE.MathUtils.radToDeg(fitWidth)));
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(this.width, this.height);
    this.renderStatic();
  }
  private update(delta: number) {
    this.clock += delta;
    this.hive.position.y = Math.sin(this.clock * 0.8) * 0.055;
    this.hive.scale.setScalar(1);
    this.hive.rotation.z = 0;
    for (const material of this.hiveMaterials) material.emissiveIntensity = 0;
    for (const tw of this.twinklers) {
      const wave = 0.5 + 0.5 * Math.sin(this.clock * tw.speed + tw.phase);
      tw.material.emissiveIntensity = tw.min + (tw.max - tw.min) * wave;
    }
    if (this.particleState && delta > 0) {
      const ps = this.particleState;
      const attr = ps.geometry.getAttribute("position") as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const count = ps.phases.length;
      for (let i = 0; i < count; i++) {
        const yIdx = i * 3 + 1;
        if (ps.motion === "fall") {
          let y = arr[yIdx] - delta * ps.speed * ps.speeds[i];
          if (y < -2.6) y += 8.2;
          arr[yIdx] = y;
        } else {
          let y = arr[yIdx] + delta * ps.speed * 0.45 * ps.speeds[i];
          if (y > 5.6) y -= 8.2;
          arr[yIdx] = y;
        }
        arr[i * 3] = ps.baseX[i] + Math.sin(this.clock * 0.9 + ps.phases[i]) * ps.drift;
        arr[i * 3 + 2] = ps.baseZ[i] + Math.cos(this.clock * 0.7 + ps.phases[i]) * ps.drift * 0.65;
      }
      attr.needsUpdate = true;
    }
    const active = this.flights[0];
    for (const bee of this.bees.values()) {
      const i = bee.index;
      const speed = (i % 2 ? 1 : -1) * (0.48 + i % 3 * 0.16);
      const a = i * 2.39996 + this.clock * speed;
      const r = 2.8 + i % 4 * 0.65;
      const target = new THREE.Vector3();
      if (bee.member.name === null) target.set(0, -0.25, 1.18);
      else if (bee.state !== "running" && bee.berth) {
        const hovering = bee.state === "waiting" || bee.state === "unknown";
        target.set(bee.berth.x, bee.berth.y + (hovering ? 0.38 + Math.sin(this.clock * 1.7 + i) * 0.045 : 0), bee.berth.z);
      }
      else target.set(Math.cos(a) * r * 1.22, 0.35 + Math.sin(a * 1.8 + i) * 1.4, Math.sin(a * 1.13) * r * 0.7);
      const birth = Math.min(1, (this.clock - bee.born) / 1.6);
      target.multiplyScalar(1 - Math.pow(1 - birth, 3));
      bee.group.position.lerp(target, bee.initialized ? Math.min(1, delta * 3.5) : 1);
      bee.initialized = true;
      if (bee.state === "running") bee.group.rotation.y = Math.atan2(-Math.cos(a * 1.13) * 1.13 * 0.7 * speed, -Math.sin(a) * speed);
      else bee.group.rotation.y = -Math.PI / 2 + Math.sin(i * 2.4) * 0.3;
      const resting = bee.state === "done" || bee.state === "ended";
      bee.group.rotation.z = bee.state === "error" ? -0.3 : Math.sin(this.clock * 4 + i) * (resting ? 0.015 : 0.13);
      if (active?.origin && active.target) {
        const age = this.clock - active.start;
        const sender = active.from === bee.member.id;
        const receiver = active.to === bee.member.id;
        // The recipient briefly holds still to catch the honey: no homing curve.
        if (receiver || sender && age < 0.55) {
          bee.group.position.copy(sender ? active.origin : active.target);
          const aim = active.target.clone().sub(active.origin).normalize();
          bee.group.rotation.y = Math.atan2(sender ? -aim.z : aim.z, sender ? aim.x : -aim.x);
          if (sender) {
            const kick = Math.max(0, 1 - Math.abs(age - 0.3) / 0.2);
            bee.group.position.addScaledVector(aim, -kick * 0.28);
            bee.group.rotation.z = age < 0.25 ? age * 1.2 : -kick * 0.18;
            if (bee.member.name === null) {
              this.hive.scale.setScalar(1 + Math.sin(Math.min(1, age / 0.25) * Math.PI) * 0.07 - kick * 0.025);
              this.hive.rotation.z = kick * 0.045;
            }
          } else if (active.arrivedAt !== undefined) {
            bee.group.rotation.z += Math.sin((this.clock - active.arrivedAt) * 22) * Math.max(0, 0.35 - (this.clock - active.arrivedAt));
          }
        }
      }
      // Keep the wingbeat frequency unchanged; render every display frame instead.
      bee.wings.forEach((wing, n) => { wing.rotation.x = resting ? (n ? -1 : 1) * 0.18 : Math.sin(this.clock * 42 + n * Math.PI) * 0.8; });
      if (bee.scarf) {
        bee.scarf.rotation.y = Math.sin(this.clock * 6 + i) * 0.2;
        bee.scarf.rotation.z = Math.sin(this.clock * 7 + i) * 0.14;
      }
      // Keep the text opaque; pulse the waiting flower, not the entire card.
      const received = Math.max(0, 1 - (this.clock - bee.receivedAt) / 0.35);
      bee.body.emissive.setHex(received ? 0xb7ff90 : 0x000000);
      bee.body.emissiveIntensity = received ? received * 1.5 : 0;
      if (bee.perch) {
        bee.perch.indicator.emissive.setHex(statusColors[bee.state]);
        bee.perch.indicator.emissiveIntensity = bee.state === "waiting" ? 0.12 + Math.sin(this.clock * 3) * 0.06 : 0;
      }
      if (bee.member.name === null && received) for (const material of this.hiveMaterials) {
        material.emissive.setHex(0xb7ff90);
        material.emissiveIntensity = received * 1.2;
      }
      if (active?.from === bee.member.id && active.start >= 0 && this.clock - active.start < 0.25) {
        const charge = (this.clock - active.start) / 0.25;
        const materials = bee.member.name === null ? this.hiveMaterials : [bee.body];
        for (const material of materials) { material.emissive.setHex(0xffb429); material.emissiveIntensity = charge * 0.4; }
      }
      bee.label.hidden = true;
    }
    // One readable delivery at a time, instead of a pile of moving speech bubbles.
    while (this.flights.length) {
      const flight = this.flights[0];
      const from = this.bees.get(flight.from), to = this.bees.get(flight.to);
      if (!from || !to) { this.removeFlight(flight); continue; }
      if (flight.start < 0) {
        flight.start = this.clock;
        flight.origin = from.group.position.clone();
        flight.target = to.group.position.clone();
        flight.lift = Math.min(3, 1.1 + flight.origin.distanceTo(flight.target) * 0.18);
        this.showMail(flight, "flying");
      }
      const age = this.clock - flight.start;
      const progress = THREE.MathUtils.clamp((age - 0.25) / 1.55, 0, 1);
      if (progress >= 1) {
        if (flight.arrivedAt === undefined) {
          flight.arrivedAt = this.clock;
          to.receivedAt = this.clock;
          this.showMail(flight, "arriving");
        }
        const sinceArrival = this.clock - flight.arrivedAt;
        if (sinceArrival >= 0.35 && this.dock.dataset.phase !== "delivered") this.showMail(flight, "delivered");
        if (sinceArrival >= 1.15) { this.removeFlight(flight); continue; }
      }
      const origin = flight.origin!, destination = flight.target!;
      const point = honeyArc(origin, destination, progress, flight.lift);
      flight.shell.visible = age >= 0.25 && progress < 1;
      flight.shell.position.set(point.x, point.y + 0.15, point.z);
      flight.shell.rotation.set(age * 5, age * 3, age * 6);
      const squash = 1 + Math.sin(progress * Math.PI) * 0.18;
      flight.shell.scale.set(1 / squash, squash, 1 / squash);
      // No trajectory guide or persistent trail: only the flying honey blob.
      const impactAge = flight.arrivedAt === undefined ? -1 : this.clock - flight.arrivedAt;
      flight.splash.visible = impactAge >= 0 && impactAge < 0.65;
      if (flight.splash.visible) flight.splash.children.forEach((drop, i) => {
        const a = i * 2.39996, speed = 0.7 + i % 4 * 0.3;
        drop.position.set(destination.x + Math.cos(a) * impactAge * speed, destination.y + 0.15 + impactAge * (1.5 + i % 3 * 0.35) - 3.6 * impactAge ** 2, destination.z + Math.sin(a) * impactAge * speed);
        drop.scale.setScalar((1 - impactAge / 0.65) * (i % 3 === 0 ? 1.7 : 1));
        drop.rotation.set(i + impactAge * 6, impactAge * 4, a);
      });
      const names = [from, to].map((bee) => {
        const p = bee.group.position.clone().project(this.camera);
        return { bee, x: THREE.MathUtils.clamp((p.x * 0.5 + 0.5) * this.width, 65, Math.max(65, this.width - 65)), y: THREE.MathUtils.clamp((-p.y * 0.5 + 0.5) * this.height + (bee.member.name === null ? 42 : 34), 16, Math.max(16, this.height - 18)), visible: p.z >= -1 && p.z <= 1 };
      });
      if (Math.abs(names[0].x - names[1].x) < 130 && Math.abs(names[0].y - names[1].y) < 28) {
        const center = THREE.MathUtils.clamp((names[0].x + names[1].x) / 2, 130, Math.max(130, this.width - 130));
        const direction = names[0].x <= names[1].x ? -1 : 1;
        names[0].x = center + direction * 65;
        names[1].x = center - direction * 65;
      }
      for (const [i, { bee, x, y, visible }] of names.entries()) {
        bee.label.hidden = !visible;
        bee.label.dataset.role = i === 0 ? "from" : "to";
        bee.label.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0) translate(-50%, -50%)`;
      }
      break;
    }
    if (!this.flights.length && this.dock.dataset.phase !== "idle") this.showMail(undefined, "idle");
  }
  private showMail(flight: Flight | undefined, phase: "idle" | "flying" | "arriving" | "delivered") {
    this.dock.dataset.phase = phase;
    this.mailFrom.hidden = this.mailTo.hidden = !flight;
    this.mailFrom.textContent = flight ? this.bees.get(flight.from)?.member.name ?? t.coordinator : "";
    this.mailTo.textContent = flight ? this.bees.get(flight.to)?.member.name ?? t.coordinator : "";
    this.mailState.textContent = t.mail[phase];
    this.mailText.textContent = flight?.text ?? t.mailHint;
    this.mailText.title = this.mailText.textContent;
    this.mailFrom.title = this.mailFrom.textContent;
    this.mailTo.title = this.mailTo.textContent;
  }
  private removeFlight(flight: Flight) {
    for (const effect of [flight.shell, flight.splash]) {
      this.scene.remove(effect);
      this.disposeObject(effect);
    }
    this.flights.splice(this.flights.indexOf(flight), 1);
  }
  private renderStatic = () => {
    if (this.disposed || !this.visible || document.hidden) return;
    // Coalesce pointer changes with the animation frame instead of alternating
    // immediate DOM projections and WebGL renders on separate frame clocks.
    window.clearTimeout(this.idleTimer);
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  };
  private tick = (now: number) => {
    this.frame = 0;
    if (this.disposed || !this.visible || document.hidden) return;
    const wasDelivering = this.flights.length > 0;
    this.camera.updateMatrixWorld();
    this.update(!this.paused && this.lastTime ? Math.min((now - this.lastTime) / 1000, 0.08) : 0);
    this.lastTime = now;
    this.renderer.render(this.scene, this.camera);
    if (this.paused) return;
    if (this.hasRunningBee || wasDelivering || this.flights.length || this.particleState || this.twinklers.length) {
      this.frame = requestAnimationFrame(this.tick);
    } else {
      this.idleTimer = window.setTimeout(this.renderStatic, 32);
    }
  };
  private schedule = () => {
    window.clearTimeout(this.idleTimer);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.lastTime = 0;
    if (!this.disposed && this.visible && !document.hidden) this.frame = requestAnimationFrame(this.tick);
  };
  private disposeObject(object: THREE.Object3D) {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    object.traverse((child) => {
      const renderable = child as THREE.Mesh;
      if (renderable.geometry) geometries.add(renderable.geometry);
      if (renderable.material) for (const mat of Array.isArray(renderable.material) ? renderable.material : [renderable.material]) materials.add(mat);
    });
    geometries.forEach((geometry) => geometry.dispose());
    materials.forEach((material) => material.dispose());
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    window.clearTimeout(this.idleTimer);
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.intersection.disconnect();
    document.removeEventListener("visibilitychange", this.schedule);
    this.controls.removeEventListener("change", this.renderStatic);
    this.controls.dispose();
    this.renderer.domElement.removeEventListener("webglcontextlost", this.contextLost);
    this.renderer.domElement.removeEventListener("pointerdown", this.pointerDown);
    this.renderer.domElement.removeEventListener("pointerup", this.pointerUp);
    this.disposeObject(this.scene);
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    this.labels.remove();
    this.dock.remove();
    this.bees.clear();
    this.flights = [];
  }
}
