import { invoke } from "../lib/backend";
import {
  Activity,
  BookOpen,
  CheckCircle2,
  Code2,
  FileCode2,
  FileText,
  Layers,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Wrench,
  X,
  XCircle,
} from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { Host, McpProbeResult } from "../types";
import { askConfirm } from "./ConfirmDialog";
import { CustomSelect } from "./CustomSelect";
import { Badge, ICON_SIZE, IconButton } from "./ui";
import {
  applyLsPluginToggle,
  applyLsPluginUninstall,
  buildLsPluginUninstallConfirm,
  canToggleLsPlugin,
  canUninstallLsPlugin,
  formatLsPluginToggleNotice,
  formatLsPluginUninstallNotice,
  formatLsPluginVersion,
  matchesLsPluginSearch,
  resolveLsPluginId,
  type CustomItem,
  type LsPluginActionResult,
} from "../lib/lsPlugins";
import { commonText, settingsExtensionsTabText as zh } from "../locales/zh-CN";

type McpServerItem = {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  sourcePath: string;
  statusNote: string;
};

type CustomizationInventory = {
  mcpServers: McpServerItem[];
  skills: CustomItem[];
  rules: CustomItem[];
  workflows: CustomItem[];
  plugins: CustomItem[];
};

export type SettingsExtensionsTabProps = {
  hosts: readonly Host[];
  defaultHost: string;
  searchQuery?: string;
};

type SubFilter = "mcp" | "rules" | "skills" | "workflows" | "plugins";

const DEFAULT_TEMPLATES: Record<"rule" | "workflow" | "skill", string> = {
  rule: zh.defaultTemplatesRule,
  workflow: zh.defaultTemplatesWorkflow,
  skill: zh.defaultTemplatesSkill,
};

export function SettingsExtensionsTab(props: SettingsExtensionsTabProps) {
  const [selectedHost, setSelectedHost] = createSignal(props.defaultHost || props.hosts[0]?.alias || "local");
  const [subTab, setSubTab] = createSignal<SubFilter>("mcp");
  const [inventory, setInventory] = createSignal<CustomizationInventory | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [togglingName, setTogglingName] = createSignal<string | null>(null);
  const [togglingPluginId, setTogglingPluginId] = createSignal<string | null>(null);
  const [uninstallingPluginId, setUninstallingPluginId] = createSignal<string | null>(null);
  const [probingName, setProbingName] = createSignal<string | null>(null);
  const [probeResults, setProbeResults] = createSignal<Record<string, McpProbeResult>>({});

  // Inline file editor state (for mcp_config.json, GEMINI.md, rules, skills, workflows)
  const [editingPath, setEditingPath] = createSignal<string | null>(null);
  const [editingTitle, setEditingTitle] = createSignal("");
  const [editingContent, setEditingContent] = createSignal("");
  const [loadingFile, setLoadingFile] = createSignal(false);
  const [savingFile, setSavingFile] = createSignal(false);

  // Create new item state
  const [creatingKind, setCreatingKind] = createSignal<"rule" | "workflow" | "skill" | null>(null);
  const [createName, setCreateName] = createSignal("");
  const [createContent, setCreateContent] = createSignal("");
  const [creatingBusy, setCreatingBusy] = createSignal(false);

  createEffect(() => {
    const valid = props.hosts.some((h) => h.alias === selectedHost());
    if (!valid && props.hosts.length > 0) {
      setSelectedHost(props.defaultHost || props.hosts[0].alias);
    }
  });

  const hostOptions = createMemo(() =>
    props.hosts.map((h) => ({
      value: h.alias,
      label: h.label,
      description: h.alias,
    })),
  );

  async function refreshInventory(host = selectedHost(), silent = false) {
    if (!host) return;
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const data = await invoke<CustomizationInventory>("list_customizations", { host });
      if (selectedHost() !== host) return;
      setInventory(data);
    } catch (err) {
      if (!silent) {
        setError(zh.refreshInventory(String(err)));
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }

  createEffect(() => {
    const h = selectedHost();
    if (h) {
      setProbeResults({});
      setEditingPath(null);
      void refreshInventory(h);
    }
  });

  function showBriefNotice(msg: string) {
    setNotice(msg);
    window.setTimeout(() => {
      if (notice() === msg) setNotice(null);
    }, 3200);
  }

  async function handleToggleMcp(server: McpServerItem, enabled: boolean) {
    setTogglingName(server.name);
    setError(null);
    try {
      await invoke("toggle_mcp_server", {
        host: selectedHost(),
        name: server.name,
        enabled,
      });
      showBriefNotice(zh.handleToggleMcp4(enabled ? commonText.enable : commonText.disable, server.name));
      await refreshInventory();
    } catch (err) {
      setError(zh.handleToggleMcp3(String(err)));
    } finally {
      setTogglingName(null);
    }
  }

  async function handleToggleLsPlugin(
    item: CustomItem,
    enabled: boolean,
    inputEl?: HTMLInputElement,
  ) {
    const host = selectedHost();
    if (!host) {
      if (inputEl) inputEl.checked = item.enabled;
      return;
    }
    const guard = canToggleLsPlugin(item);
    if (!guard.allowed) {
      if (inputEl) inputEl.checked = item.enabled;
      if (guard.reason) setError(guard.reason);
      return;
    }
    const pluginId = resolveLsPluginId(item);
    setTogglingPluginId(pluginId);
    setError(null);
    try {
      const result = await invoke<LsPluginActionResult>("toggle_ls_plugin", {
        host,
        pluginId,
        enabled,
      });
      if (selectedHost() === host) {
        setInventory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            plugins: applyLsPluginToggle(prev.plugins, pluginId, enabled),
          };
        });
      }
      showBriefNotice(formatLsPluginToggleNotice(item, enabled, result));
      void refreshInventory(host, true);
    } catch (err) {
      if (inputEl) inputEl.checked = item.enabled;
      setError(zh.lsPluginToggleFailed(item.name, String(err)));
    } finally {
      setTogglingPluginId(null);
    }
  }

  async function handleUninstallLsPlugin(item: CustomItem) {
    const host = selectedHost();
    if (!host) return;
    const guard = canUninstallLsPlugin(item);
    if (!guard.allowed) {
      if (guard.reason) setError(guard.reason);
      return;
    }
    const ok = await askConfirm(buildLsPluginUninstallConfirm(item));
    if (!ok) return;

    const pluginId = resolveLsPluginId(item);
    setUninstallingPluginId(pluginId);
    setError(null);
    try {
      const result = await invoke<LsPluginActionResult>("uninstall_ls_plugin", {
        host,
        pluginId,
        path: item.path || null,
      });
      if (selectedHost() === host) {
        setInventory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            plugins: applyLsPluginUninstall(prev.plugins, pluginId),
          };
        });
      }
      showBriefNotice(formatLsPluginUninstallNotice(item, result));
      void refreshInventory(host, true);
    } catch (err) {
      setError(zh.lsPluginUninstallFailed(item.name, String(err)));
    } finally {
      setUninstallingPluginId(null);
    }
  }

  async function handleProbeMcp(server: McpServerItem) {
    setProbingName(server.name);
    setError(null);
    try {
      const res = await invoke<McpProbeResult>("probe_mcp_server", {
        host: selectedHost(),
        command: server.command,
        args: server.args,
      });
      setProbeResults((prev) => ({ ...prev, [server.name]: res }));
    } catch (err) {
      setProbeResults((prev) => ({
        ...prev,
        [server.name]: {
          ok: false,
          resolvedPath: "",
          message: String(err),
          latencyMs: 0,
        },
      }));
    } finally {
      setProbingName(null);
    }
  }

  async function openFileEditor(path: string, title: string) {
    setLoadingFile(true);
    setError(null);
    setCreatingKind(null);
    try {
      const content = await invoke<string>("read_customization_file", {
        host: selectedHost(),
        path,
      });
      setEditingPath(path);
      setEditingTitle(title);
      setEditingContent(content);
    } catch (err) {
      setError(zh.openFileEditor(String(err)));
    } finally {
      setLoadingFile(false);
    }
  }

  async function saveFileEditor() {
    const path = editingPath();
    if (!path) return;
    setSavingFile(true);
    setError(null);
    try {
      const written = await invoke<string>("write_customization_file", {
        host: selectedHost(),
        path,
        content: editingContent(),
      });
      showBriefNotice(zh.saveFileEditor(written));
      await refreshInventory();
    } catch (err) {
      setError(zh.saveFileEditor2(String(err)));
    } finally {
      setSavingFile(false);
    }
  }

  function startCreateItem(kind: "rule" | "workflow" | "skill") {
    setEditingPath(null);
    setCreatingKind(kind);
    setCreateName("");
    setCreateContent(DEFAULT_TEMPLATES[kind]);
    setError(null);
  }

  async function submitCreateItem() {
    const kind = creatingKind();
    const name = createName().trim();
    if (!kind || !name) {
      setError(zh.submitCreateItem);
      return;
    }
    setCreatingBusy(true);
    setError(null);
    try {
      const written = await invoke<string>("create_customization_item", {
        host: selectedHost(),
        kind,
        name,
        content: createContent(),
      });
      setCreatingKind(null);
      showBriefNotice(zh.submitCreateItem2(written));
      await refreshInventory();
    } catch (err) {
      setError(zh.submitCreateItem3(String(err)));
    } finally {
      setCreatingBusy(false);
    }
  }

  const query = () => (props.searchQuery ?? "").trim().toLowerCase();

  const filteredMcp = createMemo(() => {
    const list = inventory()?.mcpServers ?? [];
    const q = query();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.command.toLowerCase().includes(q) ||
        s.sourcePath.toLowerCase().includes(q),
    );
  });

  function filterCustomItems(list: readonly CustomItem[]): CustomItem[] {
    const q = query();
    if (!q) return [...list];
    return list.filter(
      (it) =>
        it.name.toLowerCase().includes(q) ||
        it.description.toLowerCase().includes(q) ||
        it.path.toLowerCase().includes(q),
    );
  }

  const filteredPlugins = createMemo<CustomItem[]>(() => {
    const list = inventory()?.plugins ?? [];
    const q = query();
    if (!q) return [...list];
    return list.filter((it) => matchesLsPluginSearch(it, q));
  });

  const currentItems = createMemo<CustomItem[]>(() => {
    const inv = inventory();
    if (!inv) return [];
    switch (subTab()) {
      case "rules":
        return filterCustomItems(inv.rules);
      case "skills":
        return filterCustomItems(inv.skills);
      case "workflows":
        return filterCustomItems(inv.workflows);
      default:
        return [];
    }
  });

  return (
    <section class="settings-section">
      <div class="settings-section-head">
        <div>
          <h2>{zh.h2}</h2>
          <p>{zh.p}</p>
        </div>
        <div class="settings-head-actions">
          <CustomSelect
            class="settings-select compact"
            ariaLabel={zh.ariaLabel}
            value={selectedHost()}
            options={hostOptions()}
            disabled={props.hosts.length === 0}
            onChange={(val) => setSelectedHost(val)}
          />
          <button
            type="button"
            class="secondary compact"
            disabled={loading()}
            onClick={() => void refreshInventory()}
          >
            <RefreshCw size={ICON_SIZE.sm} classList={{ spin: loading() }} />
            {commonText.refresh}
          </button>
        </div>
      </div>

      <Show when={error()}>
        <div class="settings-banner error" role="alert">
          <span>{error()}</span>
        </div>
      </Show>
      <Show when={notice()}>
        <div class="settings-banner success" role="status">
          <span>{notice()}</span>
        </div>
      </Show>

      {/* Quick actions bar */}
      <div class="ext-toolbar">
        <div class="ext-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={subTab() === "mcp"}
            class="ext-subtab"
            classList={{ active: subTab() === "mcp" }}
            onClick={() => setSubTab("mcp")}
          >
            <Plug size={ICON_SIZE.sm} />
            <span>{zh.span}</span>
            <span class="ext-count">{inventory()?.mcpServers.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab() === "rules"}
            class="ext-subtab"
            classList={{ active: subTab() === "rules" }}
            onClick={() => setSubTab("rules")}
          >
            <BookOpen size={ICON_SIZE.sm} />
            <span>Rules</span>
            <span class="ext-count">{inventory()?.rules.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab() === "skills"}
            class="ext-subtab"
            classList={{ active: subTab() === "skills" }}
            onClick={() => setSubTab("skills")}
          >
            <Sparkles size={ICON_SIZE.sm} />
            <span>Skills</span>
            <span class="ext-count">{inventory()?.skills.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab() === "workflows"}
            class="ext-subtab"
            classList={{ active: subTab() === "workflows" }}
            onClick={() => setSubTab("workflows")}
          >
            <Layers size={ICON_SIZE.sm} />
            <span>Workflows</span>
            <span class="ext-count">{inventory()?.workflows.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab() === "plugins"}
            class="ext-subtab"
            classList={{ active: subTab() === "plugins" }}
            onClick={() => setSubTab("plugins")}
          >
            <Wrench size={ICON_SIZE.sm} />
            <span>Plugins</span>
            <span class="ext-count">{inventory()?.plugins.length ?? 0}</span>
          </button>
        </div>

        <div class="ext-quick-actions">
          <button
            type="button"
            class="secondary compact"
            disabled={loadingFile()}
            onClick={() => void openFileEditor("mcp_config", zh.text)}
          >
            <Code2 size={ICON_SIZE.sm} />
            {zh.text}
          </button>
          <button
            type="button"
            class="secondary compact"
            disabled={loadingFile()}
            onClick={() => void openFileEditor("gemini_md", zh.text2)}
          >
            <FileText size={ICON_SIZE.sm} />
            {zh.secondary2}
          </button>
          <Show when={subTab() === "rules" || subTab() === "skills" || subTab() === "workflows"}>
            <button
              type="button"
              class="primary compact"
              onClick={() =>
                startCreateItem(
                  subTab() === "skills" ? "skill" : subTab() === "workflows" ? "workflow" : "rule",
                )
              }
            >
              <Plus size={ICON_SIZE.sm} />
              {zh.primary}{subTab() === "skills" ? " Skill" : subTab() === "workflows" ? " Workflow" : " Rule"}
            </button>
          </Show>
        </div>
      </div>

      {/* Inline File Editor Card */}
      <Show when={editingPath()}>
        <div class="settings-card ext-editor-card">
          <div class="ext-editor-head">
            <div>
              <strong>{editingTitle()}</strong>
              <code class="ext-editor-path">{editingPath()}</code>
            </div>
            <div class="ext-editor-actions">
              <button
                type="button"
                class="primary compact"
                disabled={savingFile()}
                onClick={() => void saveFileEditor()}
              >
                <Save size={ICON_SIZE.sm} />
                {savingFile() ? zh.primary2 : commonText.save}
              </button>
              <button
                type="button"
                class="secondary compact"
                onClick={() => setEditingPath(null)}
              >
                <X size={ICON_SIZE.sm} />
                {commonText.close}
              </button>
            </div>
          </div>
          <textarea
            class="ext-editor-textarea"
            spellcheck={false}
            value={editingContent()}
            onInput={(e) => setEditingContent(e.currentTarget.value)}
          />
        </div>
      </Show>

      {/* Inline Create Item Form */}
      <Show when={creatingKind()}>
        {(kind) => (
          <div class="settings-card ext-editor-card">
            <div class="ext-editor-head">
              <div>
                <strong>
                  {zh.strong}{kind() === "skill" ? "Skill" : kind() === "workflow" ? "Workflow" : "Rule"}
                </strong>
                <span class="ext-editor-hint">
                  {zh.extEditorHint}<code>~/.gemini/</code>{zh.extEditorHint2}
                </span>
              </div>
              <div class="ext-editor-actions">
                <button
                  type="button"
                  class="primary compact"
                  disabled={creatingBusy() || !createName().trim()}
                  onClick={() => void submitCreateItem()}
                >
                  <Save size={ICON_SIZE.sm} />
                  {creatingBusy() ? zh.primary4 : zh.primary5}
                </button>
                <button
                  type="button"
                  class="secondary compact"
                  onClick={() => setCreatingKind(null)}
                >
                  <X size={ICON_SIZE.sm} />
                  {commonText.cancel}
                </button>
              </div>
            </div>
            <label class="ext-create-name-row">
              <span>{zh.span2}</span>
              <input
                type="text"
                placeholder={kind() === "skill" ? zh.input : zh.input2}
                value={createName()}
                onInput={(e) => setCreateName(e.currentTarget.value)}
              />
            </label>
            <textarea
              class="ext-editor-textarea"
              spellcheck={false}
              value={createContent()}
              onInput={(e) => setCreateContent(e.currentTarget.value)}
            />
          </div>
        )}
      </Show>

      {/* MCP Servers List */}
      <Show when={subTab() === "mcp"}>
        <div class="settings-card">
          <Show
            when={filteredMcp().length > 0}
            fallback={
              <div class="ext-empty">
                <Plug size={ICON_SIZE.lg} />
                <p>{loading() ? zh.p2 : zh.p3}</p>
                <button
                  type="button"
                  class="secondary compact"
                  onClick={() => void openFileEditor("mcp_config", zh.text)}
                >
                  <Code2 size={ICON_SIZE.sm} />
                  {zh.secondary5}
                </button>
              </div>
            }
          >
            <div class="ext-list">
              <For each={filteredMcp()}>
                {(srv) => {
                  const probe = () => probeResults()[srv.name];
                  return (
                    <div class="ext-row">
                      <div class="ext-row-main">
                        <div class="ext-row-title">
                          <strong>{srv.name}</strong>
                          <span class="ext-pill" classList={{ ok: srv.enabled, muted: !srv.enabled }}>
                            {srv.enabled ? commonText.enabled : commonText.disabled}
                          </span>
                          <Show when={srv.statusNote}>
                            <span class="ext-note">{srv.statusNote}</span>
                          </Show>
                        </div>
                        <div class="ext-row-cmd">
                          <code>
                            {srv.command}
                            {srv.args.length > 0 ? ` ${srv.args.join(" ")}` : ""}
                          </code>
                        </div>
                        <Show when={srv.sourcePath}>
                          <div class="ext-row-path">{srv.sourcePath}</div>
                        </Show>
                        <Show when={probe()}>
                          {(res) => {
                            const requiresOAuth = () => res().authRequirement === "oauth";
                            return (
                              <div class="ext-probe-banner" classList={{ ok: res().ok, bad: !res().ok }}>
                                <Show when={res().ok} fallback={<XCircle size={ICON_SIZE.sm} />}>
                                  <CheckCircle2 size={ICON_SIZE.sm} />
                                </Show>
                                <Show when={requiresOAuth()}>
                                  <Badge tone="warn">{zh.mcpOAuthBadge}</Badge>
                                </Show>
                                <span>{res().message}</span>
                                <Show when={res().resolvedPath}>
                                  <code>{res().resolvedPath}</code>
                                </Show>
                                <span class="ext-probe-ms">{res().latencyMs} ms</span>
                              </div>
                            );
                          }}
                        </Show>
                      </div>
                      <div class="ext-row-actions">
                        <button
                          type="button"
                          class="secondary compact"
                          disabled={probingName() === srv.name}
                          onClick={() => void handleProbeMcp(srv)}
                        >
                          <Activity size={ICON_SIZE.sm} classList={{ spin: probingName() === srv.name }} />
                          {probingName() === srv.name ? zh.secondary6 : zh.secondary7}
                        </button>
                        <label class="switch" aria-label={zh.ariaLabel2(srv.name)}>
                          <input
                            type="checkbox"
                            checked={srv.enabled}
                            disabled={togglingName() === srv.name}
                            onChange={(e) => void handleToggleMcp(srv, e.currentTarget.checked)}
                          />
                          <span class="switch-slider" />
                        </label>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* LS Plugins List */}
      <Show when={subTab() === "plugins"}>
        <div class="settings-card">
          <Show
            when={filteredPlugins().length > 0}
            fallback={
              <div class="ext-empty">
                <Wrench size={ICON_SIZE.lg} />
                <p>{loading() ? zh.p4 : query() ? zh.p5 : zh.lsPluginEmpty}</p>
              </div>
            }
          >
            <div class="ext-list">
              <For each={filteredPlugins()}>
                {(item) => {
                  const pluginId = () => resolveLsPluginId(item);
                  const busy = () =>
                    togglingPluginId() === pluginId() || uninstallingPluginId() === pluginId();
                  const toggleGuard = () => canToggleLsPlugin(item);
                  const uninstallGuard = () => canUninstallLsPlugin(item);
                  const switchDisabled = () => busy() || !toggleGuard().allowed;
                  const versionLabel = () => formatLsPluginVersion(item.version);
                  const showUninstallBtn = () => !item.isBuiltin && !item.isManaged;
                  const uninstallActionLabel = () =>
                    item.isSymlink
                      ? zh.lsPluginUnlinkLabel(item.name)
                      : zh.lsPluginUninstallLabel(item.name);

                  return (
                    <div class="ext-row" classList={{ "is-disabled": !item.enabled }}>
                      <div class="ext-row-main">
                        <div class="ext-row-title">
                          <strong>{item.name}</strong>
                          <span class="ext-pill" classList={{ ok: item.enabled, muted: !item.enabled }}>
                            {item.enabled ? commonText.enabled : commonText.disabled}
                          </span>
                          <Show when={item.isBuiltin}>
                            <Badge tone="accent">{zh.lsPluginBadgeBuiltin}</Badge>
                          </Show>
                          <Show when={item.isManaged}>
                            <Badge tone="accent">{zh.lsPluginBadgeManaged}</Badge>
                          </Show>
                          <Show when={item.isSymlink}>
                            <Badge tone="muted">{zh.lsPluginBadgeSymlink}</Badge>
                          </Show>
                          <Show when={versionLabel()}>
                            {(ver) => <Badge tone="muted">{ver()}</Badge>}
                          </Show>
                          <Show when={item.forceDisabled}>
                            <Badge tone="warn">{zh.lsPluginBadgeForceDisabled}</Badge>
                          </Show>
                        </div>
                        <Show when={item.description}>
                          <p class="ext-row-desc">{item.description}</p>
                        </Show>
                        <Show when={item.disabledReason}>
                          <p class="ext-row-reason">
                            {zh.lsPluginDisabledReasonPrefix}
                            {item.disabledReason}
                          </p>
                        </Show>
                        <Show when={item.path}>
                          <div class="ext-row-path">{item.path}</div>
                        </Show>
                      </div>
                      <div class="ext-row-actions">
                        <Show when={showUninstallBtn()}>
                          <IconButton
                            size="sm"
                            variant="danger"
                            label={uninstallActionLabel()}
                            title={uninstallGuard().reason || uninstallActionLabel()}
                            disabled={busy() || !uninstallGuard().allowed}
                            onClick={() => void handleUninstallLsPlugin(item)}
                          >
                            <Trash2 size={ICON_SIZE.sm} />
                          </IconButton>
                        </Show>
                        <label
                          class="switch"
                          title={
                            toggleGuard().reason ||
                            (item.enabled
                              ? zh.lsPluginDisableTitle(item.name)
                              : zh.lsPluginEnableTitle(item.name))
                          }
                          aria-label={zh.lsPluginToggleAriaLabel(item.name)}
                        >
                          <input
                            type="checkbox"
                            checked={item.enabled}
                            disabled={switchDisabled()}
                            onChange={(e) =>
                              void handleToggleLsPlugin(
                                item,
                                e.currentTarget.checked,
                                e.currentTarget,
                              )
                            }
                          />
                          <span class="switch-slider" />
                        </label>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* Rules / Skills / Workflows List */}
      <Show when={subTab() !== "mcp" && subTab() !== "plugins"}>
        <div class="settings-card">
          <Show
            when={currentItems().length > 0}
            fallback={
              <div class="ext-empty">
                <FileCode2 size={ICON_SIZE.lg} />
                <p>{loading() ? zh.p4 : zh.p5}</p>
              </div>
            }
          >
            <div class="ext-list">
              <For each={currentItems()}>
                {(item) => {
                  const canEdit = () =>
                    item.path.toLowerCase().endsWith(".md") ||
                    item.path.toLowerCase().endsWith(".json") ||
                    item.path.toLowerCase().endsWith(".txt");
                  return (
                    <div class="ext-row">
                      <div class="ext-row-main">
                        <div class="ext-row-title">
                          <strong>{item.name}</strong>
                          <span class="ext-pill" classList={{ ok: item.enabled, muted: !item.enabled }}>
                            {item.enabled ? zh.extPill3 : commonText.disabled}
                          </span>
                        </div>
                        <Show when={item.description}>
                          <p class="ext-row-desc">{item.description}</p>
                        </Show>
                        <div class="ext-row-path">{item.path}</div>
                      </div>
                      <div class="ext-row-actions">
                        <Show when={canEdit()}>
                          <button
                            type="button"
                            class="secondary compact"
                            disabled={loadingFile()}
                            onClick={() => void openFileEditor(item.path, zh.text3(item.name))}
                          >
                            <FileText size={ICON_SIZE.sm} />
                            {zh.secondary8}
                          </button>
                        </Show>
                      </div>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </section>
  );
}
