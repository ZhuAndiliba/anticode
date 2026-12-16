import { SwarmScene } from "../src/lib/swarm-scene";
import { beeState, type SwarmMember, type SwarmMessage } from "../src/lib/swarm-model";
import { swarmScene as sceneText } from "../src/locales/zh-CN";
import { demoText as t } from "./swarm-zh-CN";
import "./swarm-3d.css";

document.title = t.title;
document.documentElement.lang = "zh-CN";
document.body.innerHTML = `<div class="app" id="app">
  <header class="topbar"><span class="mark" aria-hidden="true">⬡</span><span class="brand">Antigravity</span><span class="path">${t.branch} / PIXEL GARDEN</span><span class="mock-badge">${t.mock}</span></header>
  <main>
    <section class="garden" aria-label="${t.header}">
      <header class="garden-top"><div class="eyebrow">THE LITTLE HIVE / DAYTIME</div><h1>${t.task}</h1><p>${t.taskHint}</p><span class="live">${t.live}</span></header>
      <div class="metrics"><div class="metric"><strong id="running">0</strong><span>${t.running}</span></div><div class="metric"><strong id="waiting">0</strong><span>${t.waiting}</span></div><div class="metric"><strong id="done">0</strong><span>${t.done}</span></div></div>
      <div id="stage" class="swarm-scene-host stage" aria-label="${sceneText.title}"></div><div id="flat" class="flat-list" hidden></div><p class="flat-message" id="fallback-note" hidden></p>
      <span class="stage-caption" id="stage-caption">A VERY BUSY LITTLE WORLD</span><span class="garden-hint">${t.hints}</span>
    </section>
    <section class="toolbar" aria-label="${t.experiment}"><button class="primary" id="spawn">${t.spawn}</button><button id="send">${t.send}</button><button id="dress">${t.dress}</button><span class="divider" aria-hidden="true"></span><button id="approve">${t.approve}</button><button id="finish">${t.finish}</button><button class="error" id="fail">${t.fail}</button><span class="divider" aria-hidden="true"></span><button id="pause" aria-pressed="false">${t.pause}</button><button id="focus" aria-pressed="false">${t.focus}</button><button id="toggle">${t.board}</button><button id="reset">${t.reset}</button></section>
    <section class="below"><div class="feed-head"><h2>${t.feed}</h2><span>${t.feedHint}</span></div><div id="feed" aria-live="off"></div><div class="legend-row"><div class="swarm-3d-legend"><span>${sceneText.orbiting}</span><span>${sceneText.hovering}</span><span>${sceneText.landed}</span><span>${sceneText.sinking}</span></div></div><footer class="notice">${t.notice}</footer></section>
  </main></div><div id="toast" class="toast" role="status" hidden></div><dialog id="session"><div class="eyebrow">${t.session}</div><div class="dialog-head"><h2 id="session-title"></h2><button class="secondary" id="close">${t.close}</button></div><p id="session-brief"></p><p>${t.sessionHint}</p><div class="transcript" id="transcript"></div></dialog>`;

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const restButton = document.createElement("button");
restButton.type = "button";
restButton.textContent = t.rest;
restButton.setAttribute("aria-pressed", "false");
get("finish").after(restButton);
let members: SwarmMember[] = structuredClone(t.members) as SwarmMember[];
let messages: SwarmMessage[] = structuredClone(t.initialMessages);
let seq = 3, step = 0, spawnCount = 0, paused = false, flat = false, resting = false;
let scene: SwarmScene | undefined;
let toastTimer: ReturnType<typeof setTimeout>;
const media = matchMedia("(prefers-reduced-motion: reduce)");
let unavailable = false;

function toast(text: string) { clearTimeout(toastTimer); get("toast").textContent = text; get("toast").hidden = false; toastTimer = setTimeout(() => { get("toast").hidden = true; }, 3500); }
function openSession(id: string) {
  const member = members.find((m) => m.id === id);
  if (!member) return;
  get("session-title").textContent = member.name ?? sceneText.coordinator;
  get("session-brief").textContent = `${sceneText.states[beeState(member, messages)]} · ${member.brief ?? ""}`;
  const transcript = get("transcript");
  transcript.replaceChildren();
  const entries = messages.filter((m) => m.agent === (member.name ?? "coordinator") || m.text.includes(`@${member.name ?? "coordinator"}`)).slice(-8);
  for (const message of entries) { const row = document.createElement("p"); row.textContent = `${message.agent}: ${message.text}`; transcript.append(row); }
  if (!entries.length) transcript.textContent = t.empty;
  get<HTMLDialogElement>("session").showModal();
}
function update() {
  scene?.setData(members, messages);
  const states = members.filter((m) => m.name !== null).map((m) => beeState(m, messages));
  for (const state of ["running", "waiting", "done"] as const) get(state).textContent = String(states.filter((s) => s === state).length).padStart(2, "0");
  const feed = get("feed"); feed.replaceChildren();
  for (const message of messages.slice(-4).reverse()) {
    const item = document.createElement("article"); item.className = "feed-item";
    const route = document.createElement("div"); route.className = "feed-route";
    const sender = document.createElement("span"); sender.textContent = message.agent;
    const receiver = document.createElement("span"); receiver.textContent = `→ ${message.text.match(/@([\w-]+)/)?.[1] ?? "coordinator"}`;
    const time = document.createElement("time"); time.textContent = `#${String(message.seq).padStart(2, "0")}`;
    route.append(sender, receiver, time);
    const body = document.createElement("p"); body.textContent = message.text.replace(/@[\w-]+\s*/, "");
    item.append(route, body); feed.append(item);
  }
  const list = get("flat"); list.replaceChildren();
  for (const member of members) {
    const button = document.createElement("button"); button.className = "flat-member"; button.type = "button";
    button.textContent = member.name ?? sceneText.coordinator;
    const status = document.createElement("small"); status.textContent = `${sceneText.states[beeState(member, messages)]} · ${member.brief ?? ""}`;
    button.append(status); button.onclick = () => openSession(member.id); list.append(button);
  }
  get<HTMLButtonElement>("spawn").disabled = members.length >= 18;
}
function post(agent: string, text: string) { messages.push({ seq: ++seq, agent, text }); messages = messages.slice(-80); update(); }
function send() {
  // Automatic chatter never replaces an idle worker's explicit result tag.
  const pool = t.messages.filter((message) => members.some((member) => (member.name ?? "coordinator") === message.agent && member.status === "running"));
  if (!pool.length) return;
  const message = pool[step++ % pool.length];
  if (message) post(message.agent, message.text);
}
function setMode() {
  scene?.dispose(); scene = undefined;
  const useFlat = flat || media.matches || unavailable;
  get("stage").hidden = useFlat; get("stage-caption").hidden = useFlat; get("flat").hidden = !useFlat;
  get("toggle").textContent = useFlat ? t.space : t.board;
  get<HTMLButtonElement>("toggle").disabled = media.matches || unavailable;
  get("fallback-note").hidden = !media.matches && !unavailable;
  get("fallback-note").textContent = media.matches ? t.reduced : t.unavailable;
  if (!useFlat) {
    try { scene = new SwarmScene(get("stage"), openSession, () => { unavailable = true; setMode(); }); scene.setData(members, messages); scene.setPaused(paused); }
    catch { unavailable = true; setMode(); }
  }
  update();
}
get("spawn").onclick = () => {
  if (members.length >= 18) { toast(t.cap); return; }
  const name = `worker-${++spawnCount}`;
  members.push({ id: name, name, status: "running", brief: t.task });
  post("coordinator", `@${name} 开始一条新的并行工作线。`);
  toast(t.spawned(name));
};
get("send").onclick = send;
get("dress").onclick = () => scene?.shuffleLooks();
function change(state: "approval" | "done" | "failed", text: string) {
  // Choose one worker consistently so the visual state changes are easy to compare.
  const member = members.find((m) => m.id === "ui")!;
  member.status = "idle";
  post(member.name!, `@coordinator [${state}] ${text}`);
  toast(text);
}
get("approve").onclick = () => change("approval", t.awaiting);
get("finish").onclick = () => change("done", t.completed);
restButton.onclick = () => {
  resting = !resting;
  restButton.textContent = resting ? t.work : t.rest;
  restButton.setAttribute("aria-pressed", String(resting));
  for (const member of members) {
    member.status = resting ? "idle" : "running";
    if (resting && member.name !== null) messages.push({ seq: ++seq, agent: member.name, text: `[done] ${t.completed}` });
  }
  messages = messages.slice(-80);
  update();
};
get("fail").onclick = () => change("failed", t.errored);
get("reset").onclick = () => { members = structuredClone(t.members) as SwarmMember[]; messages = structuredClone(t.initialMessages); seq = 3; step = spawnCount = 0; resting = false; restButton.textContent = t.rest; restButton.setAttribute("aria-pressed", "false"); setMode(); };
get("pause").onclick = () => { paused = !paused; scene?.setPaused(paused); get("pause").textContent = paused ? t.resume : t.pause; get("pause").setAttribute("aria-pressed", String(paused)); };
get("focus").onclick = () => { const focused = get("app").classList.toggle("focused"); get("focus").textContent = focused ? t.unfocus : t.focus; get("focus").setAttribute("aria-pressed", String(focused)); };
get("toggle").onclick = () => { flat = !flat; setMode(); };
get("close").onclick = () => get<HTMLDialogElement>("session").close();
media.addEventListener("change", setMode);
const interval = setInterval(() => { if (!paused && !document.hidden && !media.matches && !flat && !unavailable) send(); }, 4200);
window.addEventListener("pagehide", () => { scene?.dispose(); scene = undefined; clearInterval(interval); clearTimeout(toastTimer); });
setMode();
