import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCAL_ONLY_COMMANDS,
  extractStreamChannel,
  hasInboundRemoteClients,
  remoteHostClients,
  setRemoteHostClients,
} from "./backend.ts";

test("LOCAL_ONLY_COMMANDS keeps remote control and window shell commands local", () => {
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_connect"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_disconnect"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_disconnect_client"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_status"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_update_startup_prefs"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("claim_close_request"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("get_local_update_channel"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("set_local_update_channel"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("get_local_minimize_to_tray"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("set_local_minimize_to_tray"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("check_app_update"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("install_app_update"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("check_github_release_fallback"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_list"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_enable"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_disable"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_get_settings"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_set_settings"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_install_package"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_install_remote"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_uninstall"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_purge"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("plugin_invoke_capability"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("sidebar"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("send_message"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("set_conversation_approval_policy"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_proxy_binary_stream"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_send_binary"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_tcp_forward_open"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("remote_workspace_tcp_forward_stop"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("open_external_url"), true);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_runtime_status"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_tab_navigate"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_input_ime_insert"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_devtools_unsubscribe"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_element_picker_set"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_control_release_session"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("browser_control_end_ai_lease"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("terminal_open"), false);
  assert.equal(LOCAL_ONLY_COMMANDS.has("git_status"), false);
});

test("extractStreamChannel preserves plain arguments when no Channel is present", () => {
  const { plainArgs, streamChannel } = extractStreamChannel({
    host: "local",
    project: "/repo",
    count: 10,
  });
  assert.equal(streamChannel, null);
  assert.deepEqual(plainArgs, { host: "local", project: "/repo", count: 10 });
});

test("remoteHostClients signal tracks inbound remote clients cleanly", () => {
  setRemoteHostClients(null);
  assert.deepEqual(remoteHostClients(), []);
  assert.equal(hasInboundRemoteClients(), false);

  const client = {
    id: "client-1",
    name: "Office MacBook",
    system: "macOS",
    remoteIp: "10.0.0.12",
    connectedAtMs: 1700000000000,
  };
  setRemoteHostClients([client]);
  assert.equal(hasInboundRemoteClients(), true);
  assert.deepEqual(remoteHostClients(), [client]);

  setRemoteHostClients(undefined);
  assert.equal(hasInboundRemoteClients(), false);
  assert.deepEqual(remoteHostClients(), []);
});
