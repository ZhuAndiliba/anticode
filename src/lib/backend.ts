import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { createSignal } from "solid-js";
import type {
  ConnectedRemoteClientView,
  RemoteClientSessionView,
  RemoteWorkspaceStatus,
} from "../types";
import type { BinaryChannelKindValue } from "./browserMediaProtocol";

function toRawUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = Number(raw[i]) & 0xff;
    }
    return out;
  }
  return null;
}

function packBinaryPacket(
  kind: BinaryChannelKindValue,
  streamId: number,
  seq: number,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(9 + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, kind);
  view.setUint32(1, streamId >>> 0, false);
  view.setUint32(5, seq >>> 0, false);
  out.set(payload, 9);
  return out;
}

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
  "remote_workspace_disconnect_client",
  "remote_workspace_connect",
  "remote_workspace_disconnect",
  "remote_workspace_remove_profile",
  "remote_workspace_update_startup_prefs",
  "remote_workspace_proxy_invoke",
  "remote_workspace_proxy_stream",
  "remote_workspace_proxy_binary_stream",
  "remote_workspace_send_binary",
  "remote_workspace_tcp_forward_open",
  "remote_workspace_tcp_forward_stop",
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
  "open_external_url",
  "browser_engine_status",
  "browser_engine_set",
  "browser_native_sync_bounds",
  "browser_native_open_devtools",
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
const [remoteHostClients, setRemoteHostClientsSignal] = createSignal<ConnectedRemoteClientView[]>(
  [],
);

export { remoteSession, remoteHostClients };

export function isRemoteWorkspaceConnected(): boolean {
  return remoteSession()?.connected === true;
}

export function setRemoteWorkspaceSession(next: RemoteClientSessionView | null): void {
  setRemoteSessionSignal(next && next.connected ? next : null);
}

export function hasInboundRemoteClients(): boolean {
  return remoteHostClients().length > 0;
}

export function setRemoteHostClients(next: ConnectedRemoteClientView[] | null | undefined): void {
  setRemoteHostClientsSignal(Array.isArray(next) ? next.slice() : []);
}

export async function refreshRemoteWorkspaceSession(): Promise<RemoteWorkspaceStatus | null> {
  try {
    const status = await tauriInvoke<RemoteWorkspaceStatus>("remote_workspace_status");
    setRemoteWorkspaceSession(status.clientSession ?? null);
    setRemoteHostClients(status.connectedClients ?? []);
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

/**
 * Opens a binary media stream (e.g. `browser_stream_subscribe`) over Tauri 2
 * `Channel<ArrayBuffer>` (zero-Base64 `InvokeResponseBody::Raw` in local mode,
 * transparent WSS `BinaryPacket` passthrough in Remote Workspace mode).
 */
export async function openBinaryStream<T>(
  command: string,
  args: Record<string, unknown>,
  onPacket: (raw: Uint8Array) => void,
): Promise<T> {
  const channel = new Channel<ArrayBuffer | Uint8Array | number[]>();
  channel.onmessage = (payload) => {
    const bytes = toRawUint8Array(payload);
    if (bytes && bytes.byteLength > 0) {
      onPacket(bytes);
    }
  };

  if (!isRemoteWorkspaceConnected()) {
    return tauriInvoke<T>(command, {
      ...args,
      onFrame: channel,
    });
  }

  return tauriInvoke<T>("remote_workspace_proxy_binary_stream", {
    command,
    args,
    onFrame: channel,
  });
}

/**
 * Sends a framed 9B+payload binary packet (`MediaInput` / `BinaryBlob`) using
 * Tauri 2 raw request body (`InvokeBody::Raw`) with zero JSON serialization.
 */
export async function sendBinaryPacket(
  kind: BinaryChannelKindValue,
  streamId: number,
  seq: number,
  payload: Uint8Array,
): Promise<void> {
  const packet = packBinaryPacket(kind, streamId, seq, payload);
  const cmd = isRemoteWorkspaceConnected()
    ? "remote_workspace_send_binary"
    : "browser_binary_input";
  await tauriInvoke<void>(cmd, packet);
}

/** Direct local Tauri invoke bypass (used by remote-workspace control UI itself). */
export const localInvoke = tauriInvoke;
