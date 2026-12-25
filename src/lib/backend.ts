import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { createSignal } from "solid-js";
import type { RemoteClientSessionView, RemoteWorkspaceStatus } from "../types";

export { Channel };

/**
 * Commands that always execute on the local desktop shell even while
 * connected to a remote home AntiCode host.
 */
export const LOCAL_ONLY_COMMANDS = new Set<string>([
  "remote_workspace_status",
  "remote_workspace_update_host_config",
  "remote_workspace_create_invite",
  "remote_workspace_cancel_invite",
  "remote_workspace_revoke_client",
  "remote_workspace_connect",
  "remote_workspace_disconnect",
  "remote_workspace_remove_profile",
  "remote_workspace_update_startup_prefs",
  "remote_workspace_proxy_invoke",
  "remote_workspace_proxy_stream",
  "claim_close_request",
  "finish_close_request",
  "confirm_force_close",
  "get_local_update_channel",
  "set_local_update_channel",
  "get_local_minimize_to_tray",
  "set_local_minimize_to_tray",
  "check_app_update",
  "install_app_update",
  "check_github_release_fallback",
  "open_release_url",
  "read_local_dropped_file",
  "log_frontend_error",
  // Desktop UI plugins run inside the local WebView and load assets via local `agplugin://`,
  // so their lifecycle, enabled state, and settings must always stay local to this machine.
  "plugin_list",
  "plugin_inspect_package",
  "plugin_install_package",
  "plugin_set_granted_permissions",
  "plugin_get_registry_url",
  "plugin_set_registry_url",
  "plugin_fetch_registry",
  "plugin_install_remote",
  "plugin_dev_mount",
  "plugin_dev_unmount",
  "plugin_enable",
  "plugin_disable",
  "plugin_uninstall",
  "plugin_purge",
  "plugin_get_settings",
  "plugin_set_settings",
  "plugin_invoke_capability",
]);

const [remoteSession, setRemoteSessionSignal] = createSignal<RemoteClientSessionView | null>(null);

export { remoteSession };

export function isRemoteWorkspaceConnected(): boolean {
  return remoteSession()?.connected === true;
}

export function setRemoteWorkspaceSession(next: RemoteClientSessionView | null): void {
  setRemoteSessionSignal(next && next.connected ? next : null);
}

export async function refreshRemoteWorkspaceSession(): Promise<RemoteWorkspaceStatus | null> {
  try {
    const status = await tauriInvoke<RemoteWorkspaceStatus>("remote_workspace_status");
    setRemoteWorkspaceSession(status.clientSession ?? null);
    return status;
  } catch {
    return null;
  }
}

export function extractStreamChannel(
  args: Record<string, unknown> | undefined,
): { plainArgs: Record<string, unknown>; streamChannel: Channel<unknown> | null } {
  const plainArgs: Record<string, unknown> = {};
  let streamChannel: Channel<unknown> | null = null;
  if (!args) return { plainArgs, streamChannel };
  for (const [key, value] of Object.entries(args)) {
    if (value instanceof Channel && streamChannel === null) {
      streamChannel = value as Channel<unknown>;
    } else {
      plainArgs[key] = value;
    }
  }
  return { plainArgs, streamChannel };
}

/**
 * Drop-in replacement for Tauri's `invoke`.
 * - In normal local mode: forwards directly to local Tauri IPC with zero overhead.
 * - In Remote Workspace mode: transparently proxies business commands & Channel streams
 *   over TLS 1.3 WebSocket to the connected home AntiCode backend.
 */
export async function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!isRemoteWorkspaceConnected() || LOCAL_ONLY_COMMANDS.has(command)) {
    return tauriInvoke<T>(command, args);
  }

  const { plainArgs, streamChannel } = extractStreamChannel(args);
  if (!streamChannel) {
    return tauriInvoke<T>("remote_workspace_proxy_invoke", {
      command,
      args: plainArgs,
    });
  }

  const bridge = new Channel<unknown>();
  bridge.onmessage = (payload) => {
    streamChannel.onmessage?.(payload);
  };
  return tauriInvoke<T>("remote_workspace_proxy_stream", {
    command,
    args: plainArgs,
    onChunk: bridge,
  });
}

/** Direct local Tauri invoke bypass (used by remote-workspace control UI itself). */
export const localInvoke = tauriInvoke;
