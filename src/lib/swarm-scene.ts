import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { appearanceSeed, pixelBee, VoxelBuilder, voxelSurface } from "./swarm-voxel";
import { beeState, messageRoutes, type BeeState, type SwarmMember, type SwarmMessage } from "./swarm-model";
import { swarmScene as t } from "../locales/zh-CN";

type Bee = { member: SwarmMember; group: THREE.Group; wings: THREE.Mesh[]; body: THREE.MeshStandardMaterial; label: HTMLButtonElement; state: BeeState; index: number; born: number; initialized: boolean };
type Flight = { from: string; to: string; text: string; start: number; dot: THREE.Sprite; trail: THREE.Line<THREE.BufferGeometry, THREE.LineBasicMaterial>; label: HTMLDivElement };
const colors: Record<BeeState, number> = { running: 0xffc844, waiting: 0xffd34d, done: 0xffc844, error: 0xf17b78, ended: 0xb2b0a3, unknown: 0xc5bd9d };

/** One bounded, disposable scene shared by the native sidebar and offline demo. */
export class SwarmScene {
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(43, 1, 0.1, 60);
  private renderer: THREE.WebGLRenderer;
  private controls: OrbitControls;
  private bees = new Map<string, Bee>();
  private flights: Flight[] = [];
  private frame = 0;
  private clock = 0;
  private lastTime = 0;
  private lastSeq: number | undefined;
  private paused = false;
  private visible = true;
  private disposed = false;
  private width = 1;
  private height = 1;
  private resize: ResizeObserver;
  private intersection: IntersectionObserver;
  private labels = document.createElement("div");
  private hive = new THREE.Group();
  private glow: THREE.Texture;
  private onSelect: (id: string) => void;
  private wardrobe = 0;

  constructor(private host: HTMLElement, onSelect: (id: string) => void, onFailure: () => void) {
    this.onSelect = onSelect;
    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.domElement.setAttribute("aria-hidden", "true");
    this.renderer.domElement.addEventListener("webglcontextlost", this.contextLost);
    this.renderer.domElement.addEventListener("pointerdown", this.pointerDown);
    this.renderer.domElement.addEventListener("pointerup", this.pointerUp);
    this.failure = onFailure;
    this.labels.className = "swarm-scene-labels";
    host.append(this.renderer.domElement, this.labels);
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
    this.scene.add(new THREE.HemisphereLight(0xf5fcff, 0xa6bc80, 2.3));
    const key = new THREE.DirectionalLight(0xfff0cc, 2.4);
    key.position.set(-4, 8, 6);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xd9eaf3, 0.8);
    rim.position.set(-4, 6, -5);
    this.scene.add(rim);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d")!;
    const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, "rgba(255,225,158,1)");
    gradient.addColorStop(0.15, "rgba(255,192,83,.8)");
    gradient.addColorStop(0.5, "rgba(255,166,50,.15)");
    gradient.addColorStop(1, "rgba(255,166,50,0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 64, 64);
    this.glow = new THREE.CanvasTexture(canvas);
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
  private buildHive() {
    // A tapered, hanging voxel nest with a real doorway, not a barrel or cylinder.
    const hive = new VoxelBuilder(0.16);
    const radii = [1, 2, 3, 4, 5, 5, 4, 3, 2];
    for (let layer = 0; layer < radii.length; layer++) {
      const radius = radii[layer];
      for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
        if (x * x + z * z > radius * radius) continue;
        const color = (layer + x + z) % 4 === 0 ? 0xf2c267 : layer % 2 ? 0xeab15a : 0xffd684;
        hive.box(color, x, layer - 4, z);
      }
    }
    hive.box(0xbf803e, 0, -1.6, 5.1, 4, 4, 0.3);
    hive.box(0x624636, 0, -1.6, 5.35, 2.8, 2.8, 0.3);
    hive.box(0xf4c572, 0, -3.3, 5.7, 4.6, 0.6, 2);
    hive.box(0x9e754b, 0, 5.4, 0, 0.8, 3, 0.8);
    hive.box(0x9e754b, 1, 7, 0, 2.8, 0.8, 0.8);
    this.hive.add(hive.build().group);
    this.scene.add(this.hive);
  }
  private buildSpace() {
    const meadow = new VoxelBuilder(0.28);
    for (let x = -18; x <= 18; x++) for (let z = -13; z <= 13; z++) {
      if (x * x / 324 + z * z / 169 > 1) continue;
      const path = (x + 1) ** 2 + (z - 3) ** 2 < 19;
      meadow.box(path ? 0xe6cf9c : (x * 13 + z * 7) % 6 === 0 ? 0xb4ce84 : 0xc7d99a, x, -8, z, 1, 0.65, 1);
    }
    meadow.box(0xb5c586, 0, -8.9, 0, 26, 1.2, 18);
    meadow.box(0xd7c59e, 0, -9.7, 0, 22, 0.6, 14);
    // A branch carries the little hive; foliage consists of chunky pixel clusters.
    meadow.box(0x927451, 12, 0, -5, 2.6, 17, 2.6);
    meadow.box(0xa58358, 11, 4, -5, 3, 2, 3);
    meadow.box(0x9d7c52, 6, 4.8, -2.5, 12, 1.4, 2);
    meadow.box(0x9d7c52, 1.3, 4.8, -0.8, 3, 1.4, 3);
    this.scene.add(voxelSurface([
      [0x91b583, 13, 10, -5, 8, 5, 8],
      [0xacc996, 9, 9, -5, 7, 5, 7],
      [0xa4c18d, 16, 8, -4, 6, 4, 6],
      [0xbad39d, 12, 12, -5, 5, 3, 5],
      [0xc9dca6, 9, 7, -4, 5, 3, 5],
    ], 0.28));
    for (let i = 0; i < 28; i++) {
      const a = i * 2.399;
      const radius = 9 + i % 6;
      const x = Math.cos(a) * radius, z = Math.sin(a) * radius * 0.65;
      const color = [0xf0a9a1, 0xf4d378, 0xe7c0da, 0xf8f8e4][i % 4];
      meadow.box(0x83a96d, x, -6.9, z, 0.3, 1.8, 0.3);
      meadow.box(color, x, -5.9, z, 1.5, 0.5, 0.6);
      meadow.box(color, x, -5.9, z, 0.6, 0.5, 1.5);
      meadow.box(0xe9bb62, x, -5.55, z, 0.5, 0.3, 0.5);
    }
    this.scene.add(meadow.build().group);
    const clouds = new VoxelBuilder(0.32);
    for (const [x, y, z, size] of [[-15, 10, -12, 1], [14, 13, -19, 0.8], [-6, 14, -20, 0.6]]) {
      clouds.box(0xfffff5, x, y, z, 6 * size, 1.7 * size, 2 * size);
      clouds.box(0xfffff5, x - 0.7, y + 1.2 * size, z, 3 * size, 1.5 * size, 2 * size);
      clouds.box(0xf6f8ef, x + 1.5 * size, y + 0.5 * size, z - 0.4, 3 * size, 1.2 * size, 2 * size);
    }
    clouds.box(0xffdc8f, -18, 16, -20, 3, 3, 1);
    this.scene.add(clouds.build().group);
    const positions = new Float32Array(100 * 3);
    for (let i = 0; i < 100; i++) {
      // Deterministic particles keep screenshots and remounts stable.
      positions[i * 3] = Math.sin(i * 128.71) * 7;
      positions[i * 3 + 1] = Math.cos(i * 17.17) * 4;
      positions[i * 3 + 2] = Math.sin(i * 71.13) * 6 - 2;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    this.scene.add(new THREE.Points(geometry, new THREE.PointsMaterial({ color: 0xe1bd6f, size: 0.035, opacity: 0.45, transparent: true })));
  }
  private makeBee(member: SwarmMember, index: number, animate: boolean): Bee {
    const { group, wings, body } = pixelBee(appearanceSeed(`${member.id}:${this.wardrobe}`));
    group.userData.memberId = member.id;
    const label = document.createElement("button");
    label.type = "button";
    label.className = "swarm-bee-label";
    label.addEventListener("click", () => this.onSelect(member.id));
    this.labels.append(label);
    this.scene.add(group);
    return { member, group, wings, body, label, state: "running", index, born: animate ? this.clock : -10, initialized: false };
  }

  shuffleLooks() {
    this.wardrobe++;
    for (const bee of this.bees.values()) {
      const next = pixelBee(appearanceSeed(`${bee.member.id}:${this.wardrobe}`));
      next.group.position.copy(bee.group.position);
      next.group.rotation.copy(bee.group.rotation);
      next.group.visible = bee.group.visible;
      next.group.userData.memberId = bee.member.id;
      this.scene.remove(bee.group);
      this.disposeObject(bee.group);
      bee.group = next.group; bee.wings = next.wings; bee.body = next.body;
      bee.body.color.setHex(colors[bee.state]);
      this.scene.add(next.group);
    }
    this.renderStatic();
  }

  setData(members: readonly SwarmMember[], messages: readonly SwarmMessage[]) {
    if (this.disposed) return;
    const existing = new Set(members.map((m) => m.id));
    for (const [id, bee] of this.bees) if (!existing.has(id)) {
      this.scene.remove(bee.group);
      this.disposeObject(bee.group);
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
        if (this.flights.length >= 16) this.removeFlight(this.flights[0]);
        const dot = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glow, color: 0xe6a33c, transparent: true, depthWrite: false }));
        dot.scale.set(0.55, 0.55, 1);
        this.scene.add(dot);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(33 * 3), 3));
        const trail = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0xd1ac59, transparent: true, opacity: 0.38 }));
        trail.frustumCulled = false;
        this.scene.add(trail);
        const label = document.createElement("div");
        label.className = "swarm-flight-label";
        label.textContent = route.text.slice(0, 32) + (route.text.length > 32 ? "…" : "");
        this.labels.append(label);
        this.flights.push({ ...route, start: this.clock, dot, trail, label });
      }
    }
    this.lastSeq = Math.max(this.lastSeq ?? 0, latest);
    this.renderStatic();
  }
  setPaused(value: boolean) { this.paused = value; this.schedule(); }
  reset() { this.camera.position.set(0, 5.2, 13.8); this.controls.target.set(0, 0, 0); this.controls.update(); this.renderStatic(); }
  private measure() {
    this.width = this.host.clientWidth || 1;
    this.height = this.host.clientHeight || 1;
    this.camera.aspect = this.width / this.height;
    // Fit the whole swarm in the narrow desktop inspector, not just its center.
    const fitWidth = 2 * Math.atan(6.5 / (this.camera.position.length() * this.camera.aspect));
    this.camera.fov = Math.max(43, Math.min(82, THREE.MathUtils.radToDeg(fitWidth)));
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(this.width, this.height);
    this.renderStatic();
  }
  private project(position: THREE.Vector3, element: HTMLElement, y = 0) {
    const projected = position.clone().project(this.camera);
    const x = Math.round((projected.x * 0.5 + 0.5) * this.width);
    const top = Math.round((-projected.y * 0.5 + 0.5) * this.height + y);
    element.style.transform = `translate3d(${x}px, ${top}px, 0) translate(-50%, -50%)`;
    element.hidden = projected.z > 1 || projected.z < -1;
  }
  private update(delta: number) {
    this.clock += delta;
    this.hive.position.y = Math.sin(this.clock * 0.8) * 0.055;
    for (const bee of this.bees.values()) {
      const i = bee.index;
      const speed = (i % 2 ? 1 : -1) * (0.48 + i % 3 * 0.16);
      const a = i * 2.39996 + this.clock * speed;
      const r = 2.8 + i % 4 * 0.65;
      const target = new THREE.Vector3();
      if (bee.member.name === null) target.set(0, 1.15, 0);
      else if (bee.state === "done" || bee.state === "ended") target.set(Math.cos(i * 2.4) * 0.7, -0.6 + i % 3 * 0.2, 0.65);
      else if (bee.state === "error") target.set(Math.cos(i * 2.4) * 2.2, -1.5 + Math.sin(this.clock) * 0.025, Math.sin(i * 2.4) * 2);
      else if (bee.state === "waiting" || bee.state === "unknown") target.set(Math.cos(i * 2.4) * r, 0.6 + Math.sin(this.clock * 1.7 + i) * 0.08, Math.sin(i * 2.4) * r);
      else target.set(Math.cos(a) * r * 1.22, 0.35 + Math.sin(a * 1.8 + i) * 1.4, Math.sin(a * 1.13) * r * 0.7);
      const birth = Math.min(1, (this.clock - bee.born) / 1.6);
      target.multiplyScalar(1 - Math.pow(1 - birth, 3));
      bee.group.position.lerp(target, bee.initialized ? Math.min(1, delta * 3.5) : 1);
      bee.initialized = true;
      if (bee.state === "running") bee.group.rotation.y = Math.atan2(-Math.cos(a * 1.13) * 1.13 * 0.7 * speed, -Math.sin(a) * speed);
      bee.group.rotation.z = bee.state === "error" ? -0.5 : Math.sin(this.clock * 4 + i) * 0.13;
      bee.wings.forEach((wing, n) => { wing.rotation.x = Math.sin(this.clock * 42 + n * Math.PI) * 0.8; });
      // Keep the text opaque; pulse only the waiting bee, not its entire card.
      bee.body.emissive.setHex(bee.state === "waiting" ? 0xeabc38 : 0x000000);
      bee.body.emissiveIntensity = bee.state === "waiting" ? 0.1 + (Math.sin(this.clock * 3) + 1) * 0.1 : 0;
      this.project(bee.group.position, bee.label, bee.member.name === null ? -17 : 24);
    }
    for (const flight of [...this.flights]) {
      const from = this.bees.get(flight.from), to = this.bees.get(flight.to);
      const progress = (this.clock - flight.start) / 2.8;
      if (!from || !to || progress >= 1) { this.removeFlight(flight); continue; }
      const position = from.group.position.clone().lerp(to.group.position, progress);
      position.y += Math.sin(progress * Math.PI) * 0.8;
      flight.dot.position.copy(position);
      const points = flight.trail.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let i = 0; i <= 32; i++) {
        const point = from.group.position.clone().lerp(to.group.position, i / 32);
        point.y += Math.sin(i / 32 * Math.PI) * 0.8;
        points.setXYZ(i, point.x, point.y, point.z);
      }
      points.needsUpdate = true;
      this.project(position, flight.label, -23);
    }
  }
  private removeFlight(flight: Flight) {
    this.scene.remove(flight.dot);
    flight.dot.material.dispose();
    this.scene.remove(flight.trail);
    flight.trail.geometry.dispose();
    flight.trail.material.dispose();
    flight.label.remove();
    this.flights.splice(this.flights.indexOf(flight), 1);
  }
  private renderStatic = () => {
    if (this.disposed || !this.visible || document.hidden) return;
    // Coalesce pointer changes with the animation frame instead of alternating
    // immediate DOM projections and WebGL renders on separate frame clocks.
    if (!this.frame) this.frame = requestAnimationFrame(this.tick);
  };
  private tick = (now: number) => {
    this.frame = 0;
    if (this.disposed || !this.visible || document.hidden) return;
    if (this.paused || now - this.lastTime >= 32) {
      // OrbitControls changes position/quaternion before WebGL refreshes this
      // matrix. Project labels only after updating it, never one camera behind.
      this.camera.updateMatrixWorld();
      this.update(!this.paused && this.lastTime ? Math.min((now - this.lastTime) / 1000, 0.08) : 0);
      this.lastTime = now;
      this.renderer.render(this.scene, this.camera);
    }
    if (!this.paused) this.frame = requestAnimationFrame(this.tick);
  };
  private schedule = () => {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.lastTime = 0;
    if (!this.disposed && this.visible && !document.hidden) this.frame = requestAnimationFrame(this.tick);
  };
  private disposeObject(object: THREE.Object3D) {
    object.traverse((child) => {
      const renderable = child as THREE.Mesh;
      renderable.geometry?.dispose();
      if (renderable.material) for (const mat of Array.isArray(renderable.material) ? renderable.material : [renderable.material]) mat.dispose();
    });
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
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
    this.glow.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    this.labels.remove();
    this.bees.clear();
    this.flights = [];
  }
}
