# Google Antigravity 2.40.0 — Linux Language Server RPC inventory

## Build, test and evidence

- [Official release feed](https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases) · [2.40.0 Linux x64 archive](https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/linux-x64/Antigravity.tar.gz), execution ID `5902526466359296`. Binary: `Antigravity-x64/resources/bin/language_server`, SHA-256 `00dfc9f2f7f4573eb7fc4c8f3f4d8e4117e135495e697985fd749a0e3fec3ece`.
- The embedded serialized `FileDescriptorProto` messages provide 411 files, 39 services and 1,108 methods. The standalone HTTPS listener returned 404 for both gRPC reflection versions (v1 and v1alpha). Binary strings provided additional paths and an independent spelling check; strings alone are not a method inventory.
- Local POSTs with an intentionally unsupported content type returned **415 for 397 LanguageServerService methods and 7 RemotingService methods** and **404 for the remaining 704 descriptor paths**. A strings scan probed 258 additional RPC-path candidates and found five more mounted routes under `product.v1.ConversationService` (253 returned 404). Thus **409 routes across three services were found on this listener**. A 415 establishes routing, not feature availability, authorization, or successful streaming. No state-changing handlers were exercised by these probes.
- Without Electron or a display, the official binary listens with `--standalone --https_server_port=<port> --csrf_token=<token>`. Valid unary Connect JSON uses `Content-Type: application/json`, `Connect-Protocol-Version: 1` and `x-codeium-csrf-token`. `GetStatus` and `Heartbeat` returned 200; omitting CSRF on `GetStatus` returned 401. `product.v1.ConversationService/ListConversations` returned HTTP 200 with an empty response object in the clean test profile. `GetStatus` also returned 200 through an SSH local forward (loopback SSH test host). HTTP/HTTPS `/` returned 404: launching the LS is not the same as serving desktop UI.
- `--app_data_dir`, `--persistent_mode`, `--headless`, `--web_bundle_path`, `--subclient_type` and `--cloud_code_endpoint` are present in the build, not all necessary or tested. The initial headless run printed a Google PKCE login URL with a localhost callback; `strace` showed an attempted read of `~/.gemini/jetski-standalone-oauth-token`. Standalone `GetAuthStatus` reported that interactive auth via that RPC was limited to Hub mode. A log named `~/.config/antigravity/plugin-secrets.json` for plugin secrets. No OAuth login, callback forwarding, authenticated model invocation, or account/client identity equivalence was tested. Keep credentials on the remote host/Rust side, not in the WebView or plugin workers. Bind RPC reachability to the SSH connection; don't expose LS ports to the network.

## Verified (logged in)

On the owner's authenticated 2.40.0 standalone LS (Hub subclient; existing process and profile), `GetUserStatus({})` returned a model catalog. The following sequence worked through **request acceptance and streamed trajectory updates**, but the upstream model rejected the chat before generating an answer. No OAuth data is required in these request bodies.

1. `StartCascade` (unary) against an empty test Git workspace:

   ```json
   {"source":"CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT","workspaceUris":["file:///home/ubuntu/repos/antigravity-swarm-smoke"]}
   ```

   Returns `{"cascadeId":"<id>"}`. Leaving out `source` returned `CortexTrajectorySource is unspecified`.
2. Open `StreamAgentStateUpdates` (server-stream) with `{"conversationId":"<id>","subscriberId":"chat-smoke"}`. For Connect JSON streaming, POST with `Content-Type: application/connect+json`, `Connect-Protocol-Version: 1` and the CSRF header. The body is one framed message: 1 byte flags (0), 4 bytes unsigned big-endian JSON byte length, then JSON bytes. Read similarly framed response messages (flag 0 = data, flag 2 = end of stream). HTTP 200 only establishes the stream; inspect the trajectory and end frame for errors.
3. While the stream is open, POST `SendUserCascadeMessage` with ordinary Connect JSON:

   ```json
   {
     "cascadeId": "<id>",
     "items": [{"text": "Reply with exactly CHAT_OK. Do not use tools."}],
     "cascadeConfig": {
       "plannerConfig": {
         "requestedModel": {"model": "MODEL_PLACEHOLDER_M527"},
         "conversational": {"plannerMode": "CONVERSATIONAL_PLANNER_MODE_DEFAULT", "agenticMode": true},
         "toolConfig": {"runCommand": {"autoCommandConfig": {"autoExecutionPolicy": "CASCADE_COMMANDS_AUTO_EXECUTION_OFF"}}}
       }
     }
   }
   ```

   The model ID was Gemini 4 Hydrogen (Low) in the returned catalog; it's not a portable default. The unary reply was `{}` (accepted). Stream data frames showed `update.status` idle → running → idle, with the user step and ultimately `mainTrajectoryUpdate.lastStepType = CORTEX_STEP_TYPE_ERROR_MESSAGE`. The upstream structured error was `VALIDATION_REQUIRED` (`cloudcode-pa.googleapis.com`): **HTTP 403, “Verify your account to continue.”** The test marker appeared only in the user input/prompt, not in an assistant reply. A successful OAuth login and model listing are not evidence that inference is authorized.
4. `GetSlashCommands` with the same `cascadeId` and `cascadeConfig` exposed `/swarm` as `SLASH_COMMAND_TYPE_SKILL`, pointing to the bundled `native_swarm/SKILL.md`. The response includes `info.modelFacingText` instructing the agent to read and use that skill; do not assume raw slash text is the desktop's serialized skill invocation. With `{}`, this RPC failed with “plan model not specified”.

Board probes on the same process:

| Call | Tested result |
|---|---|
| `SubscribeToSidecars({})` | HTTP 200, then a flag-2 Connect end frame: `failed_precondition: sidecar manager not initialized`. The tested launch had no `--enable_sidecars`; whether enabling it changes the result was not tested. |
| `ListConversationSidecars({"conversationId":"<id>"})` | Through `ssh -L 127.0.0.1:36444:127.0.0.1:36443`, reached the LS and returned `unimplemented: local: ListConversationSidecars: unimplemented`. `GetStatus({})` through the same tunnel returned `{}`. This is an application/backend result, not an SSH failure. |

No Swarm prompt was submitted in this initial test after the account-validation error. There was no assistant reply, swarm creation, subagent progress or board event to inspect at that point.

### Single retry after reported account verification

On the same running LS, a fresh Git workspace and conversation followed the same `StartCascade` → `StreamAgentStateUpdates` → `SendUserCascadeMessage` sequence. Only one prompt was submitted: `Reply with exactly RETEST_CHAT_OK. Do not use tools.` The stream returned HTTP 200, showed idle → running → idle, and returned the same upstream HTTP 403 `VALIDATION_REQUIRED` (`cloudcode-pa.googleapis.com`): `Verify your account to continue.` The marker appeared only in the original input/prompt, never in an assistant reply. We stopped immediately: no Swarm invocation, account changes, or new SSH/sidecar calls on that retry.

### Successful chat and two-member Swarm on the same LS

With the same running process after the owner reported verification was complete, the exact chat sequence above returned a real model reply, `CASCADE_OK`, via `StreamAgentStateUpdates`. The user prompt was `Reply exactly CASCADE_OK. Do not use tools.`; the assistant's `CORTEX_STEP_TYPE_PLANNER_RESPONSE` had `plannerResponse.response = "CASCADE_OK"`. `GetCascadeTrajectorySteps({"cascadeId":"<chat-id>"})` returned `{"steps":[...]}` containing the user input and planner reply. The earlier 403 did not recur.

1. Register the throwaway Git workspace with `AddTrackedWorkspace({"workspace":"file:///home/ubuntu/repos/agls-swarm-workspace"})` → `{}`. The field is `workspace`, not `workspaceUri`; using the latter earlier closed the RPC connection and the server log showed a panic in `FileWatcherDefault.AddTrackedWorkspace`. The LS process stayed up. `RemoveTrackedWorkspace` with the same body returned `{}` after testing.
2. `StartCascade` with the same Cascade client source and the registered URI in `workspaceUris` → `{"cascadeId":"<coordinator-id>"}`. Get `GetSlashCommands` with `{"cascadeId":"<coordinator-id>","cascadeConfig":<same config as chat>}` and select the entry with `info.name == "swarm"`.
3. Open `StreamAgentStateUpdates` with `{"conversationId":"<coordinator-id>","subscriberId":"swarm-smoke"}`. Then use the previous `SendUserCascadeMessage` shape with the coordinator ID, the same config, and `items: [{"text": "<swarm text>"}]`. The tested text was the concatenation of the literal `/swarm `, that entry's `info.modelFacingText`, a newline, and:

   > Run a minimal native Swarm smoke test with exactly two members total: yourself as coordinator and one worker named arithmetic. Do not add any other members. Ask arithmetic to post [done] 2+2=4 to the shared board, then report their result. Use the native Swarm tools, no shell commands, no edits, no browser. Stop after the result.

   The send returned `{}`. This proves the combined message works; raw slash text alone was not tested.
4. The coordinator stream showed a skill file read and native tool steps. The `CORTEX_STEP_TYPE_GENERIC` step's `generic.result` holds **a JSON string**, not an embedded message. The add result included `{"status":"added","name":"arithmetic","conversation_id":"<worker-id>","open_board":"[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"}` plus model metadata and a note that the task brief was board message #1. The board read returned `{"head":2,"messages":[{"seq":2,"agent":"arithmetic","text":"@coordinator [done] 2+2=4"}]}` (time and request ID omitted). The coordinator stream also emitted `pendingAgentMessagesUpdate` with `indices`, `totalLength`, and `pendingAgentMessages[]` containing a string `content`, sender, recipient, ID and timestamp. The coordinator reported the worker's result and returned idle. There was **no** `subtrajectoryUpdates` frame in this run: this Swarm worker had its own conversation.
5. Through the SSH local forward, `GetCascadeTrajectorySteps({"cascadeId":"<worker-id>"})` returned five worker steps (two system messages, a planner response and two generic steps), including the board post. On the same tunnel, `ListConversationSidecars({"conversationId":"<coordinator-id>"})` returned `unimplemented: local: ListConversationSidecars: unimplemented`. `SubscribeToSidecars({})` on the LS again ended with `failed_precondition: sidecar manager not initialized`. The `sidecar://` link was produced, but the native board UI and gateway transport were not opened or validated. A frontend can show the observed board messages and link the worker trajectory without claiming native board parity.

No cancellation, tool approval, or diff existed in this read-only run. `CancelCascadeInvocation`, `GetTurnDiff` and `HandleCascadeUserInteraction` were not exercised.

### Proposed v1 desktop RPC set (23 methods)

All methods below are on `exa.language_server_pb.LanguageServerService`. **S** = server-streaming; unmarked = unary. This is the proposed client boundary for the listed features, not a claim that every method works in standalone mode. SSH host/project storage, process lifecycle, and the SSH tunnel are Rust-side responsibilities, not additional LS methods.

| Area | Observed success, with scope | Router mounted; functional behavior not verified | Observed but blocked |
|---|---|---|---|
| Connection + model picker (2) | `GetStatus` (direct and SSH), `GetUserStatus` (model catalog) | — | — |
| Chat + stop (4) | `StartCascade`, `SendUserCascadeMessage`, `StreamAgentStateUpdates` **S** (assistant reply and Swarm coordinator frames) | `CancelCascadeInvocation` (stop the current generation; verify on a live run) | — |
| Conversation history (3) | `GetCascadeTrajectorySteps` (chat reply and worker board post, the latter also over SSH) | `GetAllCascadeTrajectories`, `GetCascadeTrajectory` (list and load) | — |
| Slash commands + workspace (2) | `GetSlashCommands` (with selected model; lists Swarm), `AddTrackedWorkspace` (registration; indexing not tested) | — | — |
| Swarm board discovery (2) | — | — | `SubscribeToSidecars` **S** (manager not initialized), `ListConversationSidecars` (local backend unimplemented, including over SSH) |
| Artifacts, approvals and diff review (5) | — | `GetArtifactSnapshots`, `GetTurnDiff`, `HandleCascadeUserInteraction` (approval), `AcknowledgeCascadeCodeEdit` (edit acknowledgement), `DiscardFileChanges` (explicit discard) | — |
| File tree + editor (5) | — | `ReadDir`, `StatUri`, `ReadFile`, `WriteFile`, `WatchDirectory` **S** | — |

Confirm approval and accept/reject payloads against a real pending tool action and a disposable edit. Do not assume acknowledgement writes the file or discard is a per-hunk reject. Treat the board RPCs as discovery candidates, not a working board transport. No cloud-only Swarm proxy methods are included.

## Swarm, subagents and Agent Manager: different surfaces

[Official Swarm docs](https://antigravity.google/docs/swarm/) describe `/swarm` as a team of named agents with a live board. [Teamwork](https://antigravity.google/docs/teamwork/) covers the broader collaboration model. There is native implementation evidence in the installed runtime: the binary contains the Swarm assets and skills, `assets/shared/plugins/swarm/sidecars/swarm_board`, `/sidecar_data/swarm/swarm_board`, and symbols for `NewManageSwarmTool`, `NewPostMessageTool`, `NewReadBoardTool` and `NewSwarmWaitTool`. These are runtime tools, **not local RPC names**. The authenticated execution above verified the runtime team and board messages, not the board UI or transport.

| Surface | Key protobuf fields or evidence | What the frontend can infer |
|---|---|---|
| Local chat / spawn | `StartCascade`: `workspace_uris` #8, `parent_conversation_id` #12, `requested_model` #14, `agent_path` #20, `subagent_descriptor` #21 (type name and role), `cloud_options` #23, `backend` #24, `interaction_mode` #25. `SendUserCascadeMessage`: `cascade_id` #1, `items` #2, `cascade_config` #5 and `delivery_strategy` #22. | Expose conversations separately from workspace rail state. A user entering `/swarm` is a candidate integration to test after login, not a verified equivalent to a direct Swarm creation API. |
| Local live agent state / nested agents | `StreamAgentStateUpdates` (S) takes `conversation_id` #1, `subscriber_id` #2, `initial_steps_page_bounds` #3 and `trajectory_verbosity` #4. `AgentStateUpdate` holds `main_trajectory_update` #7, `subtrajectory_updates` #8, `artifact_snapshots_update` #10, `trajectory_file_diffs_update` #11, `pending_agent_messages_update` #20. | Render nested execution under the parent instead of treating each as an independent chat. |
| Runtime-managed subagents | `SubagentSpec`: `type_name`, `role`, `initial_prompt`, `inherit`, `branch`, `workspace_uri`, `model`, `run_as_task`, `share`, `fork`. `InvokeSubagentToolConfig`: `enabled`, `fast_model`, `heavy_model`, `max_nesting_depth`, `allow_task_mode`, `always_inherit_model`, `allow_fork`, `model_options`. | These are runtime messages; no dedicated local `InvokeSubagent` endpoint was found. A nested task is not necessarily a named Swarm member. |
| Local team / coordination | `GetAgentTeamMetadata(project_dir_uri)` → `agents`, `tasks`. `SendAgentMessage`: `content`, `recipient`, `sender_id`, `source_metadata`, `display_title`. `ListAgentCoordinationMessages`: `backend`, `agent_id`, paging, `thread_id`, `roots_only`, `since_cursor`, `corr`, `mention_target`, `mention_state`; returns messages and cursor. | Team and message primitives, not proof that these RPCs are the Swarm board API or work for every backend. |
| Local sidecars | `GetSidecars` and `SubscribeToSidecars` (S) take empty requests and return `sidecars`. `ListConversationSidecars` takes `conversation_id`, `start_if_needed` and returns `sidecars`, `ingress`, `callback_mode`, `sandbox_running`, `server_conversation_id`. `ManageConversationSidecar` takes `conversation_id`, `sidecar_id`, `action` and returns `sidecar`, `ingress`. | Most promising place to discover the native board for a live Swarm. The binary's assets suggest a board sidecar; the desktop ASAR was not unpacked and gateway protocol, auth and UI embedding were not verified. |
| Local Battle Mode | `StartBattleMode`: `requests` #11, `num_forks`, `models`, `fork_at_step_index`, `agent_scripts`, `agent_paths`, `clone_strategy`; returns child conversation IDs. `EndBattleMode`: `winner_conversation_id`, `merge_strategy`, `end_type`, `source_conversation_id`, `force_stop_running`. | Parallel alternatives and a winning branch, not a long-lived coordinated team. |
| Cloud-linked Swarm overview | `JetskiRemoteAgentProxyService/GetSwarmOverview`: `swarm_id` #1, `pod_page_size` #2, `pod_page_token` #3, `include_vms` #4. Response includes root/parent IDs, state, `head_seq`, coordinator conversation ID, pods, channels, counts, VMs and latest activity. | Descriptor only on this listener; **no mounted local GetSwarmOverview**. |
| Cloud-linked roster and board | `ListSwarmMembers`: `swarm_id`, paging, `phase_filters`; members have name, role, model, conversation ID, phase, capsule, wake mode and `last_read_seq`. `ListSwarmMessages`: `swarm_id`, paging, `channel_filter_mode`, `channel_name`; response has messages, page token, `head_seq`. Messages hold seq, author, channel, text, time, kind, mentions, ref. | Descriptor only; useful UI data model, not a standalone API contract. |
| Cloud-linked board change stream | `WatchTopics` (S) accepts repeated topic/generation pairs; `WatchTopic.swarm_board` #15 identifies `SwarmBoard.swarm_id` #1. Response frames contain initial generations, changed-topic notifications or heartbeat. `SwarmContext` separately defines root/parent/coordinator relations, role, member name, depth and state. | Schema suggests a board change signal rather than delivery of full board messages. Not mounted locally. |

## Design decisions for the SSH desktop app

| Feature | Use the LS for | Build or verify on our side |
|---|---|---|
| Chat, project rail, Agent Manager | Cascade, model configuration and history RPCs; remote project/worktree and file APIs where applicable. | Tauri/Rust connection and profile ownership; SolidJS project rail and agent view across SSH hosts; distinguish a conversation, nested subagent, Battle Mode fork, and Swarm team. Verify authenticated start/send/stream first. |
| Artifacts and reviews | `GetArtifactSnapshots`, trajectory data, `GetTurnDiff`, `HandleCascadeUserInteraction`, `AcknowledgeCascadeCodeEdit`. `SendUserCascadeMessage` also carries `artifact_comments` #10, `file_diff_comments` #12, `file_comments` #13. | Render plan/walkthrough/artifact UI and Monaco diffs; verify actual approval and edit semantics before promising partial-hunk parity. |
| Terminal and browser | Terminal CRUD, input and output RPCs; `CreateTerminal`, `RunCommand`, `StreamTerminalOutput`. Browser handshake candidates `SubscribeToAgentBrowserRequests` (S), `FulfillAgentBrowserRequest`, `UpdateAgentBrowserSubscription`. | Terminal rendering, explicit approvals, browser/host bridge where needed. Desktop/browser attachment and command policy parity were not tested. |
| Editor and indexing | `ReadFile`, `WriteFile`, `WatchDirectory` (S), `GetInputCompletion`, `HandleStreamingCommand` (S), `AddTrackedWorkspace`, `GetMatchingContextScopeItems`, `SearchCode`. | Monaco buffers, cursor, completion UX and compatibility. Do not assume streaming commands implement specific inline-edit gestures or that every indexing mode is available headless. |
| Rules, memories, skills and plugins | `GetAllRules`, `GetAllWorkflows`, `GetAllSkills`, native memory RPCs, MCP server state and plugin operations on `LanguageServerService`. Separate `exa.cascade_plugins_pb.CascadePluginsService` descriptor paths returned 404. | Native customization UI and scoped permissions. The app's own Worker/TypeScript plugin API is a separate boundary; never forward credentials or a generic RPC bridge to plugin code. |
| Login, settings and state | Account/settings/config/RPC and stream signatures are listed below. `JetboxSubscribeToState` (S) and related Jetbox methods are not a guarantee of full cross-host desktop sync. | SSH login lifecycle, local project metadata, authenticated validation and version compatibility. |

The dedicated `RemotingService/ConnectRemote` stream takes `remote_multi_hop` and returns `prompt`, `status` and `remote_id`; `RespondToPrompt` takes `remote_id` and `response`. This is distinct from the OpenSSH forwarding already verified. [Official SSH docs](https://antigravity.google/docs/ssh/) describe the stock desktop capability, not a public RPC guarantee. BaoCode is a reference only when needed for SSH UX: [remote project docs](https://github.com/baocode-dev/baocode/blob/main/docs/ssh-remote.md), [remote Antigravity adapter](https://github.com/baocode-dev/baocode/blob/main/lib/remote/remote_agy.dart) and [ACP runtime interface](https://github.com/baocode-dev/baocode/blob/main/packages/bao_remote/lib/src/acp/agy_runtime.dart). Its Agent adapter drives `agy acp`, not the desktop LS.

Version-pin for development and retest on each upgrade. These are private interfaces, not an official compatibility or entitlement commitment. Check [Antigravity terms](https://antigravity.google/terms/) before relying on them; use the original runtime, do not pool personal quotas or share/copy OAuth tokens. Community context, not the source of this inventory: [antigravity-client](https://github.com/jkfujinami/antigravity-client), [extracted schemas](https://github.com/jkfujinami/antigravity-grpc-schemas), [Antigravity Everywhere API guide](https://github.com/Truthan49/Antigravity-Everywhere/blob/main/API_GUIDE.md).

## Mounted services: complete method inventory

Method key: **U** unary · **S** server-streaming · **C** client-streaming · **B** bidirectional. Grouped by intended UI area, not by a server namespace. A method appears once.

### `exa.language_server_pb.LanguageServerService` (397)

#### Multi-agent, Swarm sidecars, worktrees and coordination (28)

| Method | Stream | Request | Response |
|---|---|---|---|
| `CheckoutWorktree` | U | `exa.language_server_pb.CheckoutWorktreeRequest` | `exa.language_server_pb.CheckoutWorktreeResponse` |
| `CreateWorktree` | U | `exa.language_server_pb.CreateWorktreeRequest` | `exa.language_server_pb.CreateWorktreeResponse` |
| `DeleteAgentMessage` | U | `exa.language_server_pb.DeleteAgentMessageRequest` | `exa.language_server_pb.DeleteAgentMessageResponse` |
| `DeleteWorktree` | U | `exa.language_server_pb.DeleteWorktreeRequest` | `exa.language_server_pb.DeleteWorktreeResponse` |
| `DetectBattleModeAutoTrigger` | U | `exa.language_server_pb.DetectBattleModeAutoTriggerRequest` | `exa.language_server_pb.DetectBattleModeAutoTriggerResponse` |
| `EliminateBattleModeArm` | U | `exa.language_server_pb.EliminateBattleModeArmRequest` | `exa.language_server_pb.EliminateBattleModeArmResponse` |
| `EndBattleMode` | U | `exa.language_server_pb.EndBattleModeRequest` | `exa.language_server_pb.EndBattleModeResponse` |
| `ForkConversation` | U | `exa.language_server_pb.ForkConversationRequest` | `exa.language_server_pb.ForkConversationResponse` |
| `GetAgentTeamMetadata` | U | `exa.language_server_pb.GetAgentTeamMetadataRequest` | `exa.language_server_pb.GetAgentTeamMetadataResponse` |
| `GetBattleWorktreeDiff` | U | `exa.language_server_pb.GetBattleWorktreeDiffRequest` | `exa.language_server_pb.GetBattleWorktreeDiffResponse` |
| `GetConversationSidecarLogs` | U | `exa.language_server_pb.GetConversationSidecarLogsRequest` | `exa.language_server_pb.GetConversationSidecarLogsResponse` |
| `GetJJWorktrees` | U | `exa.language_server_pb.GetJJWorktreesRequest` | `exa.language_server_pb.GetJJWorktreesResponse` |
| `GetSidecarEvents` | U | `exa.language_server_pb.GetSidecarEventsRequest` | `exa.language_server_pb.GetSidecarEventsResponse` |
| `GetSidecarLogs` | S | `exa.language_server_pb.GetSidecarLogsRequest` | `exa.language_server_pb.GetSidecarLogsResponse` |
| `GetSidecars` | U | `exa.language_server_pb.GetSidecarsRequest` | `exa.language_server_pb.GetSidecarsResponse` |
| `GetWorktreeDiff` | U | `exa.language_server_pb.GetWorktreeDiffRequest` | `exa.language_server_pb.GetWorktreeDiffResponse` |
| `ListAgentCoordinationMessages` | U | `exa.language_server_pb.ListAgentCoordinationMessagesRequest` | `exa.language_server_pb.ListAgentCoordinationMessagesResponse` |
| `ListAgentSidecars` | U | `exa.language_server_pb.ListAgentSidecarsRequest` | `exa.language_server_pb.ListAgentSidecarsResponse` |
| `ListConversationSidecars` | U | `exa.language_server_pb.ListConversationSidecarsRequest` | `exa.language_server_pb.ListConversationSidecarsResponse` |
| `ListSidecarLogFiles` | U | `exa.language_server_pb.ListSidecarLogFilesRequest` | `exa.language_server_pb.ListSidecarLogFilesResponse` |
| `ManageConversationSidecar` | U | `exa.language_server_pb.ManageConversationSidecarRequest` | `exa.language_server_pb.ManageConversationSidecarResponse` |
| `ManageSidecar` | U | `exa.language_server_pb.ManageSidecarRequest` | `exa.language_server_pb.ManageSidecarResponse` |
| `RecordSidecarEvent` | U | `exa.language_server_pb.RecordSidecarEventRequest` | `exa.language_server_pb.RecordSidecarEventResponse` |
| `ResolveSidecarConfig` | U | `exa.language_server_pb.ResolveSidecarConfigRequest` | `exa.language_server_pb.ResolveSidecarConfigResponse` |
| `SendAgentMessage` | U | `exa.language_server_pb.SendAgentMessageRequest` | `exa.language_server_pb.SendAgentMessageResponse` |
| `StartBattleMode` | U | `exa.language_server_pb.StartBattleModeRequest` | `exa.language_server_pb.StartBattleModeResponse` |
| `SubscribeToSidecars` | S | `exa.language_server_pb.SubscribeToSidecarsRequest` | `exa.language_server_pb.SubscribeToSidecarsResponse` |
| `UpdatePRForWorktree` | U | `exa.language_server_pb.UpdatePRForWorktreeRequest` | `exa.language_server_pb.UpdatePRForWorktreeResponse` |

#### Artifacts, approvals, file edits, diffs and version control (46)

| Method | Stream | Request | Response |
|---|---|---|---|
| `AcknowledgeCascadeCodeEdit` | U | `exa.language_server_pb.AcknowledgeCascadeCodeEditRequest` | `exa.language_server_pb.AcknowledgeCascadeCodeEditResponse` |
| `AcknowledgeCodeActionStep` | U | `exa.language_server_pb.AcknowledgeCodeActionStepRequest` | `exa.language_server_pb.AcknowledgeCodeActionStepResponse` |
| `ApplyUpdate` | U | `exa.language_server_pb.ApplyUpdateRequest` | `exa.language_server_pb.ApplyUpdateResponse` |
| `CheckoutCommit` | U | `exa.language_server_pb.CheckoutCommitRequest` | `exa.language_server_pb.CheckoutCommitResponse` |
| `CogCommit` | U | `exa.language_server_pb.CogCommitRequest` | `exa.language_server_pb.CogCommitResponse` |
| `CogSquash` | U | `exa.language_server_pb.CogSquashRequest` | `exa.language_server_pb.CogSquashResponse` |
| `CogSync` | U | `exa.language_server_pb.CogSyncRequest` | `exa.language_server_pb.CogSyncResponse` |
| `CogUpload` | U | `exa.language_server_pb.CogUploadRequest` | `exa.language_server_pb.CogUploadResponse` |
| `DeleteMediaArtifact` | U | `exa.language_server_pb.DeleteMediaArtifactRequest` | `exa.language_server_pb.DeleteMediaArtifactResponse` |
| `DiscardFileChanges` | U | `exa.language_server_pb.DiscardFileChangesRequest` | `exa.language_server_pb.DiscardFileChangesResponse` |
| `FigAmend` | U | `exa.language_server_pb.FigAmendRequest` | `exa.language_server_pb.FigAmendResponse` |
| `FigCommit` | U | `exa.language_server_pb.FigCommitRequest` | `exa.language_server_pb.FigCommitResponse` |
| `FigSync` | U | `exa.language_server_pb.FigSyncRequest` | `exa.language_server_pb.FigSyncResponse` |
| `FigUpload` | U | `exa.language_server_pb.FigUploadRequest` | `exa.language_server_pb.FigUploadResponse` |
| `GenerateCommitMessage` | U | `exa.language_server_pb.GenerateCommitMessageRequest` | `exa.language_server_pb.GenerateCommitMessageResponse` |
| `GetArtifactSnapshots` | U | `exa.language_server_pb.GetArtifactSnapshotsRequest` | `exa.language_server_pb.GetArtifactSnapshotsResponse` |
| `GetChangelistStatus` | U | `exa.language_server_pb.GetChangelistStatusRequest` | `exa.language_server_pb.GetChangelistStatusResponse` |
| `GetCodeActionDiff` | U | `exa.language_server_pb.GetCodeActionDiffRequest` | `exa.language_server_pb.GetCodeActionDiffResponse` |
| `GetCodeValidationStates` | U | `exa.language_server_pb.GetCodeValidationStatesRequest` | `exa.language_server_pb.GetCodeValidationStatesResponse` |
| `GetCommitDetails` | U | `exa.language_server_pb.GetCommitDetailsRequest` | `exa.language_server_pb.GetCommitDetailsResponse` |
| `GetGitHubPullRequests` | U | `exa.language_server_pb.GetGitHubPullRequestsRequest` | `exa.language_server_pb.GetGitHubPullRequestsResponse` |
| `GetRevertPreview` | U | `exa.language_server_pb.GetRevertPreviewRequest` | `exa.language_server_pb.GetRevertPreviewResponse` |
| `GetTrajectoryFileDiffs` | U | `exa.language_server_pb.GetTrajectoryFileDiffsRequest` | `exa.language_server_pb.GetTrajectoryFileDiffsResponse` |
| `GetTurnDiff` | U | `exa.language_server_pb.GetTurnDiffRequest` | `exa.language_server_pb.GetTurnDiffResponse` |
| `GetVersionControlFileContent` | U | `exa.language_server_pb.GetVersionControlFileContentRequest` | `exa.language_server_pb.GetVersionControlFileContentResponse` |
| `GetWorkspaceChangelists` | U | `exa.language_server_pb.GetWorkspaceChangelistsRequest` | `exa.language_server_pb.GetWorkspaceChangelistsResponse` |
| `GitCommit` | U | `exa.language_server_pb.GitCommitRequest` | `exa.language_server_pb.GitCommitResponse` |
| `GitDiscard` | U | `exa.language_server_pb.GitDiscardRequest` | `exa.language_server_pb.GitDiscardResponse` |
| `GitPush` | U | `exa.language_server_pb.GitPushRequest` | `exa.language_server_pb.GitPushResponse` |
| `GitStage` | U | `exa.language_server_pb.GitStageRequest` | `exa.language_server_pb.GitStageResponse` |
| `GitUnstage` | U | `exa.language_server_pb.GitUnstageRequest` | `exa.language_server_pb.GitUnstageResponse` |
| `HandleCascadeUserInteraction` | U | `exa.language_server_pb.HandleCascadeUserInteractionRequest` | `exa.language_server_pb.HandleCascadeUserInteractionResponse` |
| `JjAbandon` | U | `exa.language_server_pb.JjAbandonRequest` | `exa.language_server_pb.JjAbandonResponse` |
| `JjCommit` | U | `exa.language_server_pb.JjCommitRequest` | `exa.language_server_pb.JjCommitResponse` |
| `JjSquash` | U | `exa.language_server_pb.JjSquashRequest` | `exa.language_server_pb.JjSquashResponse` |
| `JjSync` | U | `exa.language_server_pb.JjSyncRequest` | `exa.language_server_pb.JjSyncResponse` |
| `JjUpload` | U | `exa.language_server_pb.JjUploadRequest` | `exa.language_server_pb.JjUploadResponse` |
| `RecordCommitMessageSave` | U | `exa.language_server_pb.RecordCommitMessageSaveRequest` | `exa.language_server_pb.RecordCommitMessageSaveResponse` |
| `RegisterInteraction` | U | `exa.language_server_pb.RegisterInteractionRequest` | `exa.language_server_pb.RegisterInteractionResponse` |
| `RepoAmend` | U | `exa.language_server_pb.RepoAmendRequest` | `exa.language_server_pb.RepoAmendResponse` |
| `RepoCommit` | U | `exa.language_server_pb.RepoCommitRequest` | `exa.language_server_pb.RepoCommitResponse` |
| `RepoSync` | U | `exa.language_server_pb.RepoSyncRequest` | `exa.language_server_pb.RepoSyncResponse` |
| `RepoUpload` | U | `exa.language_server_pb.RepoUploadRequest` | `exa.language_server_pb.RepoUploadResponse` |
| `RevertToCascadeStep` | U | `exa.language_server_pb.RevertToCascadeStepRequest` | `exa.language_server_pb.RevertToCascadeStepResponse` |
| `SaveMediaAsArtifact` | U | `exa.language_server_pb.SaveMediaAsArtifactRequest` | `exa.language_server_pb.SaveMediaAsArtifactResponse` |
| `WatchVersionControlState` | S | `exa.language_server_pb.WatchVersionControlStateRequest` | `exa.language_server_pb.WatchVersionControlStateResponse` |

#### Memories, rules, skills and workflows (27)

| Method | Stream | Request | Response |
|---|---|---|---|
| `ClearNativeMemories` | U | `exa.language_server_pb.ClearNativeMemoriesRequest` | `exa.language_server_pb.ClearNativeMemoriesResponse` |
| `CopyBuiltinWorkflowToWorkspace` | U | `exa.language_server_pb.CopyBuiltinWorkflowToWorkspaceRequest` | `exa.language_server_pb.CopyBuiltinWorkflowToWorkspaceResponse` |
| `CreateCustomizationFile` | U | `exa.language_server_pb.CreateCustomizationFileRequest` | `exa.language_server_pb.CreateCustomizationFileResponse` |
| `DeleteNativeMemory` | U | `exa.language_server_pb.DeleteNativeMemoryRequest` | `exa.language_server_pb.DeleteNativeMemoryResponse` |
| `DeleteRemoteSkill` | U | `exa.language_server_pb.DeleteRemoteSkillRequest` | `exa.language_server_pb.DeleteRemoteSkillResponse` |
| `DeleteSkill` | U | `exa.language_server_pb.DeleteSkillRequest` | `exa.language_server_pb.DeleteSkillResponse` |
| `GenerateSkillInstallationCL` | U | `exa.language_server_pb.GenerateSkillInstallationCLRequest` | `exa.language_server_pb.GenerateSkillInstallationCLResponse` |
| `GetAgentScripts` | U | `exa.language_server_pb.GetAgentScriptsRequest` | `exa.language_server_pb.GetAgentScriptsResponse` |
| `GetAllRules` | U | `exa.language_server_pb.GetAllRulesRequest` | `exa.language_server_pb.GetAllRulesResponse` |
| `GetAllSkills` | U | `exa.language_server_pb.GetAllSkillsRequest` | `exa.language_server_pb.GetAllSkillsResponse` |
| `GetAllWorkflows` | U | `exa.language_server_pb.GetAllWorkflowsRequest` | `exa.language_server_pb.GetAllWorkflowsResponse` |
| `GetCustomizationStates` | U | `exa.language_server_pb.GetCustomizationStatesRequest` | `exa.language_server_pb.GetCustomizationStatesResponse` |
| `GetMarketplaceBundles` | U | `exa.language_server_pb.GetMarketplaceBundlesRequest` | `exa.language_server_pb.GetMarketplaceBundlesResponse` |
| `GetMarketplaceCustomization` | U | `exa.language_server_pb.GetMarketplaceCustomizationRequest` | `exa.language_server_pb.GetMarketplaceCustomizationResponse` |
| `GetMarketplaceFeatured` | U | `exa.language_server_pb.GetMarketplaceFeaturedRequest` | `exa.language_server_pb.GetMarketplaceFeaturedResponse` |
| `GetNativeMemory` | U | `exa.language_server_pb.GetNativeMemoryRequest` | `exa.language_server_pb.GetNativeMemoryResponse` |
| `GetOnboardingPersonas` | U | `exa.language_server_pb.GetOnboardingPersonasRequest` | `exa.language_server_pb.GetOnboardingPersonasResponse` |
| `InstallCustomization` | U | `exa.language_server_pb.InstallCustomizationRequest` | `exa.language_server_pb.InstallCustomizationResponse` |
| `ListCustomizationPathsByFile` | U | `exa.language_server_pb.ListCustomizationPathsByFileRequest` | `exa.language_server_pb.ListCustomizationPathsByFileResponse` |
| `ListNativeMemories` | U | `exa.language_server_pb.ListNativeMemoriesRequest` | `exa.language_server_pb.ListNativeMemoriesResponse` |
| `PutNativeMemory` | U | `exa.language_server_pb.PutNativeMemoryRequest` | `exa.language_server_pb.PutNativeMemoryResponse` |
| `SaveAgentScriptCommandSpec` | U | `exa.language_server_pb.SaveAgentScriptCommandSpecRequest` | `exa.language_server_pb.SaveAgentScriptCommandSpecResponse` |
| `ScanSkillsConfigFile` | U | `exa.language_server_pb.ScanSkillsConfigFileRequest` | `exa.language_server_pb.ScanSkillsConfigFileResponse` |
| `SearchMarketplace` | U | `exa.language_server_pb.SearchMarketplaceRequest` | `exa.language_server_pb.SearchMarketplaceResponse` |
| `UpdateCustomization` | U | `exa.language_server_pb.UpdateCustomizationRequest` | `exa.language_server_pb.UpdateCustomizationResponse` |
| `UpdateCustomizationPathsFile` | U | `exa.language_server_pb.UpdateCustomizationPathsFileRequest` | `exa.language_server_pb.UpdateCustomizationPathsFileResponse` |
| `UploadRemoteSkill` | U | `exa.language_server_pb.UploadRemoteSkillRequest` | `exa.language_server_pb.UploadRemoteSkillResponse` |

#### Remote file system, workspaces and projects (36)

| Method | Stream | Request | Response |
|---|---|---|---|
| `AddEnvironmentToProject` | U | `exa.language_server_pb.AddEnvironmentToProjectRequest` | `exa.language_server_pb.AddEnvironmentToProjectResponse` |
| `AddTrackedWorkspace` | U | `exa.language_server_pb.AddTrackedWorkspaceRequest` | `exa.language_server_pb.AddTrackedWorkspaceResponse` |
| `CloneGitHubRepo` | U | `exa.language_server_pb.CloneGitHubRepoRequest` | `exa.language_server_pb.CloneGitHubRepoResponse` |
| `CreateCitcWorkspace` | U | `exa.language_server_pb.CreateCitcWorkspaceRequest` | `exa.language_server_pb.CreateCitcWorkspaceResponse` |
| `CreateDirectory` | U | `exa.language_server_pb.CreateDirectoryRequest` | `exa.language_server_pb.CreateDirectoryResponse` |
| `CreateMagicProject` | U | `exa.language_server_pb.CreateMagicProjectRequest` | `exa.language_server_pb.CreateMagicProjectResponse` |
| `CreateProject` | U | `exa.language_server_pb.CreateProjectRequest` | `exa.language_server_pb.CreateProjectResponse` |
| `CreateScratchProjectFolder` | U | `exa.language_server_pb.CreateScratchProjectFolderRequest` | `exa.language_server_pb.CreateScratchProjectFolderResponse` |
| `DeleteFileOrDirectory` | U | `exa.language_server_pb.DeleteFileOrDirectoryRequest` | `exa.language_server_pb.DeleteFileOrDirectoryResponse` |
| `DeleteProject` | U | `exa.language_server_pb.DeleteProjectRequest` | `exa.language_server_pb.DeleteProjectResponse` |
| `GenerateEnvironmentName` | U | `exa.language_server_pb.GenerateEnvironmentNameRequest` | `exa.language_server_pb.GenerateEnvironmentNameResponse` |
| `GetDefaultProjectDir` | U | `exa.language_server_pb.GetDefaultProjectDirRequest` | `exa.language_server_pb.GetDefaultProjectDirResponse` |
| `GetProjectTrustStatus` | U | `exa.language_server_pb.GetProjectTrustStatusRequest` | `exa.language_server_pb.GetProjectTrustStatusResponse` |
| `GetWorkingDirectories` | U | `exa.language_server_pb.GetWorkingDirectoriesRequest` | `exa.language_server_pb.GetWorkingDirectoriesResponse` |
| `GetWorkspaceInfos` | U | `exa.language_server_pb.GetWorkspaceInfosRequest` | `exa.language_server_pb.GetWorkspaceInfosResponse` |
| `ImportProjectFromUrl` | U | `exa.language_server_pb.ImportProjectFromUrlRequest` | `exa.language_server_pb.ImportProjectFromUrlResponse` |
| `ListAgentWorkspacePermissions` | U | `exa.language_server_pb.ListAgentWorkspacePermissionsRequest` | `exa.language_server_pb.ListAgentWorkspacePermissionsResponse` |
| `ListProjects` | U | `exa.language_server_pb.ListProjectsRequest` | `exa.language_server_pb.ListProjectsResponse` |
| `ProjectUpdatesStream` | S | `exa.language_server_pb.ProjectUpdatesStreamRequest` | `exa.language_server_pb.ProjectUpdatesStreamResponse` |
| `ReadDir` | U | `exa.language_server_pb.ReadDirRequest` | `exa.language_server_pb.ReadDirResponse` |
| `ReadFile` | U | `exa.language_server_pb.ReadFileRequest` | `exa.language_server_pb.ReadFileResponse` |
| `ReadProject` | U | `exa.language_server_pb.ReadProjectRequest` | `exa.language_server_pb.ReadProjectResponse` |
| `ReadProjects` | U | `exa.language_server_pb.ReadProjectsRequest` | `exa.language_server_pb.ReadProjectsResponse` |
| `RemoveTrackedWorkspace` | U | `exa.language_server_pb.RemoveTrackedWorkspaceRequest` | `exa.language_server_pb.RemoveTrackedWorkspaceResponse` |
| `ResolveFolder` | U | `exa.language_server_pb.ResolveFolderRequest` | `exa.language_server_pb.ResolveFolderResponse` |
| `ResolveWorkspaceUrlPreview` | U | `exa.language_server_pb.ResolveWorkspaceUrlPreviewRequest` | `exa.language_server_pb.ResolveWorkspaceUrlPreviewResponse` |
| `SearchGcpProjects` | U | `exa.language_server_pb.SearchGcpProjectsRequest` | `exa.language_server_pb.SearchGcpProjectsResponse` |
| `SetAgentWorkspacePermissions` | U | `exa.language_server_pb.SetAgentWorkspacePermissionsRequest` | `exa.language_server_pb.SetAgentWorkspacePermissionsResponse` |
| `SetProjectArchived` | U | `exa.language_server_pb.SetProjectArchivedRequest` | `exa.language_server_pb.SetProjectArchivedResponse` |
| `SetWorkingDirectories` | U | `exa.language_server_pb.SetWorkingDirectoriesRequest` | `exa.language_server_pb.SetWorkingDirectoriesResponse` |
| `SetWorkspaceTrust` | U | `exa.language_server_pb.SetWorkspaceTrustRequest` | `exa.language_server_pb.SetWorkspaceTrustResponse` |
| `StatUri` | U | `exa.language_server_pb.StatUriRequest` | `exa.language_server_pb.StatUriResponse` |
| `UpdateProject` | U | `exa.language_server_pb.UpdateProjectRequest` | `exa.language_server_pb.UpdateProjectResponse` |
| `ValidateProject` | U | `exa.language_server_pb.ValidateProjectRequest` | `exa.language_server_pb.ValidateProjectResponse` |
| `WatchDirectory` | S | `exa.language_server_pb.WatchDirectoryRequest` | `exa.language_server_pb.WatchDirectoryResponse` |
| `WriteFile` | U | `exa.language_server_pb.WriteFileRequest` | `exa.language_server_pb.WriteFileResponse` |

#### IDE edit/completion, indexing and context (20)

| Method | Stream | Request | Response |
|---|---|---|---|
| `GetCodeFrequencyForRepo` | U | `exa.language_server_pb.GetCodeFrequencyForRepoRequest` | `exa.language_server_pb.GetCodeFrequencyForRepoResponse` |
| `GetDefinition` | U | `exa.language_server_pb.GetDefinitionRequest` | `exa.language_server_pb.GetDefinitionResponse` |
| `GetHover` | U | `exa.language_server_pb.GetHoverRequest` | `exa.language_server_pb.GetHoverResponse` |
| `GetInputCompletion` | U | `exa.language_server_pb.GetInputCompletionRequest` | `exa.language_server_pb.GetInputCompletionResponse` |
| `GetMatchingContextScopeItems` | U | `exa.language_server_pb.GetMatchingContextScopeItemsRequest` | `exa.language_server_pb.GetMatchingContextScopeItemsResponse` |
| `GetReferences` | U | `exa.language_server_pb.GetReferencesRequest` | `exa.language_server_pb.GetReferencesResponse` |
| `GetRepoInfos` | U | `exa.language_server_pb.GetRepoInfosRequest` | `exa.language_server_pb.GetRepoInfosResponse` |
| `HandleStreamingCommand` | S | `exa.language_server_pb.HandleStreamingCommandRequest` | `exa.language_server_pb.HandleStreamingCommandResponse` |
| `ListContextProviders` | U | `exa.language_server_pb.ListContextProvidersRequest` | `exa.language_server_pb.ListContextProvidersResponse` |
| `ListGobRepos` | U | `exa.language_server_pb.ListGobReposRequest` | `exa.language_server_pb.ListGobReposResponse` |
| `ProvideCompletionFeedback` | U | `exa.language_server_pb.ProvideCompletionFeedbackRequest` | `exa.language_server_pb.ProvideCompletionFeedbackResponse` |
| `RecordUserGrep` | U | `exa.language_server_pb.RecordUserGrepRequest` | `exa.language_server_pb.RecordUserGrepResponse` |
| `RefreshContextForIdeAction` | U | `exa.language_server_pb.RefreshContextForIdeActionRequest` | `exa.language_server_pb.RefreshContextForIdeActionResponse` |
| `ResolveContextUri` | U | `exa.language_server_pb.ResolveContextUriRequest` | `exa.language_server_pb.ResolveContextUriResponse` |
| `SearchCode` | U | `exa.language_server_pb.SearchCodeRequest` | `exa.language_server_pb.SearchCodeResponse` |
| `SearchContext` | U | `exa.language_server_pb.SearchContextRequest` | `exa.language_server_pb.SearchContextResponse` |
| `SearchDriveFiles` | U | `exa.language_server_pb.SearchDriveFilesRequest` | `exa.language_server_pb.SearchDriveFilesResponse` |
| `SearchFiles` | U | `exa.language_server_pb.SearchFilesRequest` | `exa.language_server_pb.SearchFilesResponse` |
| `SendInputCompletionFeedback` | U | `exa.language_server_pb.SendInputCompletionFeedbackRequest` | `exa.language_server_pb.SendInputCompletionFeedbackResponse` |
| `StreamSearchCode` | S | `exa.language_server_pb.SearchCodeRequest` | `exa.language_server_pb.StreamSearchCodeResponse` |

#### Terminal and background jobs (10)

| Method | Stream | Request | Response |
|---|---|---|---|
| `CloseTerminal` | U | `exa.language_server_pb.CloseTerminalRequest` | `exa.language_server_pb.CloseTerminalResponse` |
| `CreateTerminal` | U | `exa.language_server_pb.CreateTerminalRequest` | `exa.language_server_pb.CreateTerminalResponse` |
| `FetchSandboxPort` | U | `exa.language_server_pb.FetchSandboxPortRequest` | `exa.language_server_pb.FetchSandboxPortResponse` |
| `ListBackgroundTasks` | U | `exa.language_server_pb.ListBackgroundTasksRequest` | `exa.language_server_pb.ListBackgroundTasksResponse` |
| `ListTerminals` | U | `exa.language_server_pb.ListTerminalsRequest` | `exa.language_server_pb.ListTerminalsResponse` |
| `RunCommand` | U | `exa.language_server_pb.RunCommandRequest` | `exa.language_server_pb.RunCommandResponse` |
| `SendTerminalInput` | U | `exa.language_server_pb.SendTerminalInputRequest` | `exa.language_server_pb.SendTerminalInputResponse` |
| `StreamTerminalOutput` | S | `exa.language_server_pb.StreamTerminalOutputRequest` | `exa.language_server_pb.StreamTerminalOutputResponse` |
| `StreamTerminalShellCommand` | C | `exa.codeium_common_pb.TerminalShellCommandStreamChunk` | `exa.language_server_pb.StreamTerminalShellCommandResponse` |
| `ValidateTerminalSetupScript` | U | `exa.language_server_pb.ValidateTerminalSetupScriptRequest` | `exa.language_server_pb.ValidateTerminalSetupScriptResponse` |

#### Browser and media (21)

| Method | Stream | Request | Response |
|---|---|---|---|
| `BrowserValidateCascadeOrCancelOverlay` | U | `exa.language_server_pb.BrowserValidateCascadeOrCancelOverlayRequest` | `exa.language_server_pb.BrowserValidateCascadeOrCancelOverlayResponse` |
| `CaptureConsoleLogs` | U | `exa.language_server_pb.CaptureConsoleLogsRequest` | `exa.language_server_pb.CaptureConsoleLogsResponse` |
| `CaptureScreenshot` | U | `exa.language_server_pb.CaptureScreenshotRequest` | `exa.language_server_pb.CaptureScreenshotResponse` |
| `CheckDevToolsActivePort` | U | `exa.language_server_pb.CheckDevToolsActivePortRequest` | `exa.language_server_pb.CheckDevToolsActivePortResponse` |
| `EndAudioSession` | U | `exa.language_server_pb.EndAudioSessionRequest` | `exa.language_server_pb.EndAudioSessionResponse` |
| `EndNarration` | U | `exa.language_server_pb.EndNarrationRequest` | `exa.language_server_pb.EndNarrationResponse` |
| `FocusUserPage` | U | `exa.language_server_pb.FocusUserPageRequest` | `exa.language_server_pb.FocusUserPageResponse` |
| `FulfillAgentBrowserRequest` | U | `exa.language_server_pb.FulfillAgentBrowserRequestRequest` | `exa.language_server_pb.FulfillAgentBrowserRequestResponse` |
| `GetVoiceCallDebug` | U | `exa.language_server_pb.GetVoiceCallDebugRequest` | `exa.language_server_pb.GetVoiceCallDebugResponse` |
| `HandleScreenRecording` | U | `exa.language_server_pb.HandleScreenRecordingRequest` | `exa.language_server_pb.HandleScreenRecordingResponse` |
| `ListPages` | U | `exa.language_server_pb.ListPagesRequest` | `exa.language_server_pb.ListPagesResponse` |
| `OpenUrl` | U | `exa.language_server_pb.OpenUrlRequest` | `exa.language_server_pb.OpenUrlResponse` |
| `SendAudioChunk` | U | `exa.language_server_pb.SendAudioChunkRequest` | `exa.language_server_pb.SendAudioChunkResponse` |
| `SendNarrationTurn` | U | `exa.language_server_pb.SendNarrationTurnRequest` | `exa.language_server_pb.SendNarrationTurnResponse` |
| `SetBrowserOpenConversation` | U | `exa.language_server_pb.SetBrowserOpenConversationRequest` | `exa.language_server_pb.SetBrowserOpenConversationResponse` |
| `SkipBrowserSubagent` | U | `exa.language_server_pb.SkipBrowserSubagentRequest` | `exa.language_server_pb.SkipBrowserSubagentResponse` |
| `SmartOpenBrowser` | U | `exa.language_server_pb.SmartOpenBrowserRequest` | `exa.language_server_pb.SmartOpenBrowserResponse` |
| `StartNarration` | S | `exa.language_server_pb.StartNarrationRequest` | `exa.language_server_pb.StreamNarrationResponse` |
| `StreamAudioTranscription` | S | `exa.language_server_pb.StartAudioTranscriptionRequest` | `exa.language_server_pb.StreamAudioTranscriptionResponse` |
| `SubscribeToAgentBrowserRequests` | S | `exa.language_server_pb.SubscribeToAgentBrowserRequestsRequest` | `exa.language_server_pb.SubscribeToAgentBrowserRequestsResponse` |
| `UpdateAgentBrowserSubscription` | U | `exa.language_server_pb.UpdateAgentBrowserSubscriptionRequest` | `exa.language_server_pb.UpdateAgentBrowserSubscriptionResponse` |

#### MCP and plugins (36)

| Method | Stream | Request | Response |
|---|---|---|---|
| `CallMcpAppTool` | U | `exa.language_server_pb.CallMcpAppToolRequest` | `exa.language_server_pb.CallMcpAppToolResponse` |
| `CompleteMcpOAuth` | U | `exa.language_server_pb.CompleteMcpOAuthRequest` | `exa.language_server_pb.CompleteMcpOAuthResponse` |
| `DeletePlugin` | U | `exa.language_server_pb.DeletePluginRequest` | `exa.language_server_pb.DeletePluginResponse` |
| `DisconnectMcpOAuth` | U | `exa.language_server_pb.DisconnectMcpOAuthRequest` | `exa.language_server_pb.DisconnectMcpOAuthResponse` |
| `DisconnectRemotePlugin` | U | `exa.language_server_pb.DisconnectRemotePluginRequest` | `exa.language_server_pb.DisconnectRemotePluginResponse` |
| `DownloadBuildWithGooglePlugin` | U | `exa.language_server_pb.DownloadBuildWithGooglePluginRequest` | `exa.language_server_pb.DownloadBuildWithGooglePluginResponse` |
| `GetAllPlugins` | U | `exa.language_server_pb.GetAllPluginsRequest` | `exa.language_server_pb.GetAllPluginsResponse` |
| `GetAvailableCascadePlugins` | U | `exa.language_server_pb.GetAvailableCascadePluginsRequest` | `exa.language_server_pb.GetAvailableCascadePluginsResponse` |
| `GetBuildWithGooglePlugins` | U | `exa.language_server_pb.GetBuildWithGooglePluginsRequest` | `exa.language_server_pb.GetBuildWithGooglePluginsResponse` |
| `GetCascadePluginById` | U | `exa.language_server_pb.GetCascadePluginByIdRequest` | `exa.language_server_pb.GetCascadePluginByIdResponse` |
| `GetMcpAppResource` | U | `exa.language_server_pb.GetMcpAppResourceRequest` | `exa.language_server_pb.GetMcpAppResourceResponse` |
| `GetMcpPrompt` | U | `exa.language_server_pb.GetMcpPromptRequest` | `exa.language_server_pb.GetMcpPromptResponse` |
| `GetMcpServerStates` | U | `exa.language_server_pb.GetMcpServerStatesRequest` | `exa.language_server_pb.GetMcpServerStatesResponse` |
| `GetPlugin` | U | `exa.language_server_pb.GetPluginRequest` | `exa.language_server_pb.GetPluginResponse` |
| `GetRemotePluginAccessToken` | U | `exa.language_server_pb.GetRemotePluginAccessTokenRequest` | `exa.language_server_pb.GetRemotePluginAccessTokenResponse` |
| `InstallCascadePlugin` | U | `exa.language_server_pb.InstallCascadePluginRequest` | `exa.language_server_pb.InstallCascadePluginResponse` |
| `LaunchMcpApp` | U | `exa.language_server_pb.LaunchMcpAppRequest` | `exa.language_server_pb.LaunchMcpAppResponse` |
| `ListMcpPrompts` | U | `exa.language_server_pb.ListMcpPromptsRequest` | `exa.language_server_pb.ListMcpPromptsResponse` |
| `ListMcpResources` | U | `exa.language_server_pb.ListMcpResourcesRequest` | `exa.language_server_pb.ListMcpResourcesResponse` |
| `ListPluginAuthProviders` | U | `exa.language_server_pb.ListPluginAuthProvidersRequest` | `exa.language_server_pb.ListPluginAuthProvidersResponse` |
| `ListPluginPermissionGrants` | U | `exa.language_server_pb.ListPluginPermissionGrantsRequest` | `exa.language_server_pb.ListPluginPermissionGrantsResponse` |
| `ListRemotePlugins` | U | `exa.language_server_pb.ListRemotePluginsRequest` | `exa.language_server_pb.ListRemotePluginsResponse` |
| `RefreshMcpServers` | U | `exa.language_server_pb.RefreshMcpServersRequest` | `exa.language_server_pb.RefreshMcpServersResponse` |
| `ResolveCommandPlugin` | U | `exa.language_server_pb.ResolveCommandPluginRequest` | `exa.language_server_pb.ResolveCommandPluginResponse` |
| `RevokePluginPermissionGrant` | U | `exa.language_server_pb.RevokePluginPermissionGrantRequest` | `exa.language_server_pb.RevokePluginPermissionGrantResponse` |
| `SetDefaultPluginAuthAccount` | U | `exa.language_server_pb.SetDefaultPluginAuthAccountRequest` | `exa.language_server_pb.SetDefaultPluginAuthAccountResponse` |
| `SetDefaultRemotePlugin` | U | `exa.language_server_pb.SetDefaultRemotePluginRequest` | `exa.language_server_pb.SetDefaultRemotePluginResponse` |
| `SetPluginAuthAccountLabel` | U | `exa.language_server_pb.SetPluginAuthAccountLabelRequest` | `exa.language_server_pb.SetPluginAuthAccountLabelResponse` |
| `SignInPluginAuthProvider` | U | `exa.language_server_pb.SignInPluginAuthProviderRequest` | `exa.language_server_pb.SignInPluginAuthProviderResponse` |
| `SignOutPluginAuthProvider` | U | `exa.language_server_pb.SignOutPluginAuthProviderRequest` | `exa.language_server_pb.SignOutPluginAuthProviderResponse` |
| `StartMcpOAuthSignIn` | U | `exa.language_server_pb.StartMcpOAuthSignInRequest` | `exa.language_server_pb.StartMcpOAuthSignInResponse` |
| `StartPluginAuthSignIn` | U | `exa.language_server_pb.StartPluginAuthSignInRequest` | `exa.language_server_pb.StartPluginAuthSignInResponse` |
| `SubscribeToMcpServerStates` | S | `exa.language_server_pb.SubscribeToMcpServerStatesRequest` | `exa.language_server_pb.SubscribeToMcpServerStatesResponse` |
| `SubscribeToPlugins` | S | `exa.language_server_pb.SubscribeToPluginsRequest` | `exa.language_server_pb.SubscribeToPluginsResponse` |
| `ToggleMcpServer` | U | `exa.language_server_pb.ToggleMcpServerRequest` | `exa.language_server_pb.ToggleMcpServerResponse` |
| `ValidateRemotePluginSession` | U | `exa.language_server_pb.ValidateRemotePluginSessionRequest` | `exa.language_server_pb.ValidateRemotePluginSessionResponse` |

#### Login, credentials, entitlement and account (35)

| Method | Stream | Request | Response |
|---|---|---|---|
| `AuthLogout` | U | `exa.language_server_pb.AuthLogoutRequest` | `exa.language_server_pb.AuthLogoutResponse` |
| `CancelLogin` | U | `exa.language_server_pb.CancelLoginRequest` | `exa.language_server_pb.CancelLoginResponse` |
| `ClaimBankedQuotaReset` | U | `exa.language_server_pb.ClaimBankedQuotaResetRequest` | `exa.language_server_pb.ClaimBankedQuotaResetResponse` |
| `DeleteAllUserData` | U | `exa.language_server_pb.DeleteAllUserDataRequest` | `exa.language_server_pb.DeleteAllUserDataResponse` |
| `DeleteRemoteUserCredential` | U | `exa.language_server_pb.DeleteRemoteUserCredentialRequest` | `exa.language_server_pb.DeleteRemoteUserCredentialResponse` |
| `FetchAdminControls` | U | `exa.language_server_pb.FetchAdminControlsRequest` | `exa.language_server_pb.FetchAdminControlsResponse` |
| `FetchUserInfo` | U | `exa.language_server_pb.FetchUserInfoRequest` | `exa.language_server_pb.FetchUserInfoResponse` |
| `GetAuthStatus` | U | `exa.language_server_pb.GetAuthStatusRequest` | `exa.language_server_pb.GetAuthStatusResponse` |
| `GetGeminiApiKeyStatus` | U | `exa.language_server_pb.GetGeminiApiKeyStatusRequest` | `exa.language_server_pb.GetGeminiApiKeyStatusResponse` |
| `GetGrantedScopes` | U | `exa.language_server_pb.GetGrantedScopesRequest` | `exa.language_server_pb.GetGrantedScopesResponse` |
| `GetHubOAuthAccessToken` | U | `exa.language_server_pb.GetHubOAuthAccessTokenRequest` | `exa.language_server_pb.GetHubOAuthAccessTokenResponse` |
| `GetLoadCodeAssist` | U | `exa.language_server_pb.GetLoadCodeAssistRequest` | `exa.language_server_pb.GetLoadCodeAssistResponse` |
| `GetLocalUserInfo` | U | `exa.language_server_pb.GetLocalUserInfoRequest` | `exa.language_server_pb.GetLocalUserInfoResponse` |
| `GetLoginSession` | U | `exa.language_server_pb.GetLoginSessionRequest` | `exa.language_server_pb.GetLoginSessionResponse` |
| `GetRemoteUserCredentialsConfig` | U | `exa.language_server_pb.GetRemoteUserCredentialsConfigRequest` | `exa.language_server_pb.GetRemoteUserCredentialsConfigResponse` |
| `GetTokenBase` | U | `exa.language_server_pb.GetTokenBaseRequest` | `exa.language_server_pb.GetTokenBaseResponse` |
| `GetUserDataDeletionStatus` | U | `exa.language_server_pb.GetUserDataDeletionStatusRequest` | `exa.language_server_pb.GetUserDataDeletionStatusResponse` |
| `GetUserQuotaSummary` | U | `exa.language_server_pb.GetUserQuotaSummaryRequest` | `exa.language_server_pb.GetUserQuotaSummaryResponse` |
| `GetUserStatus` | U | `exa.language_server_pb.GetUserStatusRequest` | `exa.language_server_pb.GetUserStatusResponse` |
| `HasAuthToken` | U | `exa.language_server_pb.HasAuthTokenRequest` | `exa.language_server_pb.HasAuthTokenResponse` |
| `JetboxSubscribeToOAuthState` | S | `exa.language_server_pb.JetboxSubscribeToOAuthStateRequest` | `exa.language_server_pb.JetboxSubscribeToOAuthStateResponse` |
| `ListLicenses` | U | `exa.language_server_pb.ListLicensesRequest` | `exa.language_server_pb.ListLicensesResponse` |
| `ListRemoteUserCredentials` | U | `exa.language_server_pb.ListRemoteUserCredentialsRequest` | `exa.language_server_pb.ListRemoteUserCredentialsResponse` |
| `Login` | U | `exa.language_server_pb.LoginRequest` | `exa.language_server_pb.LoginResponse` |
| `RegisterGdmUser` | U | `exa.language_server_pb.RegisterGdmUserRequest` | `exa.language_server_pb.RegisterGdmUserResponse` |
| `RenewTriggerCredentials` | U | `exa.language_server_pb.RenewTriggerCredentialsRequest` | `exa.language_server_pb.RenewTriggerCredentialsResponse` |
| `RequestAgentQuota` | U | `exa.language_server_pb.RequestAgentQuotaRequest` | `exa.language_server_pb.RequestAgentQuotaResponse` |
| `RetrieveUserQuotaSummary` | U | `exa.language_server_pb.RetrieveUserQuotaSummaryRequest` | `exa.language_server_pb.RetrieveUserQuotaSummaryResponse` |
| `SaveRemoteUserCredential` | U | `exa.language_server_pb.SaveRemoteUserCredentialRequest` | `exa.language_server_pb.SaveRemoteUserCredentialResponse` |
| `SelectLicense` | U | `exa.language_server_pb.SelectLicenseRequest` | `exa.language_server_pb.SelectLicenseResponse` |
| `SelfAssignLicense` | U | `exa.language_server_pb.SelfAssignLicenseRequest` | `exa.language_server_pb.SelfAssignLicenseResponse` |
| `SetGeminiApiKey` | U | `exa.language_server_pb.SetGeminiApiKeyRequest` | `exa.language_server_pb.SetGeminiApiKeyResponse` |
| `SetUserInfo` | U | `exa.language_server_pb.SetUserInfoRequest` | `exa.language_server_pb.SetUserInfoResponse` |
| `SubmitLoginAuthCode` | U | `exa.language_server_pb.SubmitLoginAuthCodeRequest` | `exa.language_server_pb.SubmitLoginAuthCodeResponse` |
| `SwitchLoginToAuthCode` | U | `exa.language_server_pb.SwitchLoginToAuthCodeRequest` | `exa.language_server_pb.SwitchLoginToAuthCodeResponse` |

#### Settings, trust and capabilities (10)

| Method | Stream | Request | Response |
|---|---|---|---|
| `GetCapabilities` | U | `exa.language_server_pb.GetCapabilitiesRequest` | `exa.language_server_pb.GetCapabilitiesResponse` |
| `GetMendelFlags` | U | `exa.language_server_pb.GetMendelFlagsRequest` | `exa.language_server_pb.GetMendelFlagsResponse` |
| `GetPermissionSettings` | U | `exa.language_server_pb.GetPermissionSettingsRequest` | `exa.language_server_pb.GetPermissionSettingsResponse` |
| `GetProfileData` | U | `exa.language_server_pb.GetProfileDataRequest` | `exa.language_server_pb.GetProfileDataResponse` |
| `GetServerConfiguration` | U | `exa.language_server_pb.GetServerConfigurationRequest` | `exa.language_server_pb.GetServerConfigurationResponse` |
| `GetUserSettings` | U | `exa.language_server_pb.GetUserSettingsRequest` | `exa.language_server_pb.GetUserSettingsResponse` |
| `ListProfiles` | U | `exa.language_server_pb.ListProfilesRequest` | `exa.language_server_pb.ListProfilesResponse` |
| `SetMendelFlagOverrides` | U | `exa.language_server_pb.SetMendelFlagOverridesRequest` | `exa.language_server_pb.SetMendelFlagOverridesResponse` |
| `SetUserSettings` | U | `exa.language_server_pb.SetUserSettingsRequest` | `exa.language_server_pb.SetUserSettingsResponse` |
| `UpdatePermissionSettings` | U | `exa.language_server_pb.UpdatePermissionSettingsRequest` | `exa.language_server_pb.UpdatePermissionSettingsResponse` |

#### State sync, remote control and event transport (13)

| Method | Stream | Request | Response |
|---|---|---|---|
| `GetRemoteControlInfo` | U | `exa.language_server_pb.GetRemoteControlInfoRequest` | `exa.language_server_pb.GetRemoteControlInfoResponse` |
| `JetboxDeleteSummary` | U | `exa.language_server_pb.JetboxDeleteSummaryRequest` | `exa.language_server_pb.JetboxDeleteSummaryResponse` |
| `JetboxReadAppState` | U | `exa.language_server_pb.JetboxReadAppStateRequest` | `exa.language_server_pb.JetboxReadAppStateResponse` |
| `JetboxReadUserConfig` | U | `exa.language_server_pb.JetboxReadUserConfigRequest` | `exa.language_server_pb.JetboxReadUserConfigResponse` |
| `JetboxSubscribeToGcertState` | S | `exa.language_server_pb.JetboxSubscribeToGcertStateRequest` | `exa.language_server_pb.JetboxSubscribeToGcertStateResponse` |
| `JetboxSubscribeToState` | S | `exa.language_server_pb.JetboxSubscribeToStateRequest` | `exa.language_server_pb.JetboxSubscribeToStateResponse` |
| `JetboxSubscribeToSummaries` | S | `exa.language_server_pb.JetboxSubscribeToSummariesRequest` | `exa.language_server_pb.JetboxSubscribeToSummariesResponse` |
| `JetboxWriteState` | U | `exa.language_server_pb.JetboxWriteStateRequest` | `exa.language_server_pb.JetboxWriteStateResponse` |
| `JetboxWriteSummary` | U | `exa.language_server_pb.JetboxWriteSummaryRequest` | `exa.language_server_pb.JetboxWriteSummaryResponse` |
| `ReconnectExtensionServer` | U | `exa.language_server_pb.ReconnectExtensionServerRequest` | `exa.language_server_pb.ReconnectExtensionServerResponse` |
| `SendActionToChatPanel` | U | `exa.language_server_pb.SendActionToChatPanelRequest` | `exa.language_server_pb.SendActionToChatPanelResponse` |
| `SetupJetskiChat` | S | `exa.language_server_pb.SetupJetskiChatRequest` | `exa.language_server_pb.SetupJetskiChatResponse` |
| `SubscribeToRemoteControlLocations` | S | `exa.language_server_pb.SubscribeToRemoteControlLocationsRequest` | `exa.language_server_pb.SubscribeToRemoteControlLocationsResponse` |

#### Managed remote agents, triggers and resources (48)

| Method | Stream | Request | Response |
|---|---|---|---|
| `AppendAgentRemoteSessionMessage` | U | `exa.language_server_pb.AppendAgentRemoteSessionMessageRequest` | `exa.language_server_pb.AppendAgentRemoteSessionMessageResponse` |
| `CancelAgentRemoteSessionMessage` | U | `exa.language_server_pb.CancelAgentRemoteSessionMessageRequest` | `exa.language_server_pb.CancelAgentRemoteSessionMessageResponse` |
| `CreateAgentRemoteSession` | U | `exa.language_server_pb.CreateAgentRemoteSessionRequest` | `exa.language_server_pb.CreateAgentRemoteSessionResponse` |
| `CreateRemoteAgent` | U | `exa.language_server_pb.CreateRemoteAgentRequest` | `exa.language_server_pb.CreateRemoteAgentResponse` |
| `CreateTrigger` | U | `exa.language_server_pb.CreateTriggerRequest` | `exa.language_server_pb.CreateTriggerResponse` |
| `DeleteAgent` | U | `exa.language_server_pb.DeleteAgentRequest` | `exa.language_server_pb.DeleteAgentResponse` |
| `DeleteTrigger` | U | `exa.language_server_pb.DeleteTriggerRequest` | `exa.language_server_pb.DeleteTriggerResponse` |
| `DisableAgent` | U | `exa.language_server_pb.DisableAgentRequest` | `exa.language_server_pb.DisableAgentResponse` |
| `EnableAgent` | U | `exa.language_server_pb.EnableAgentRequest` | `exa.language_server_pb.EnableAgentResponse` |
| `GenerateAgentAvatars` | U | `exa.language_server_pb.GenerateAgentAvatarsRequest` | `exa.language_server_pb.GenerateAgentAvatarsResponse` |
| `GetAgent` | U | `exa.language_server_pb.GetAgentRequest` | `exa.language_server_pb.GetAgentResponse` |
| `GetAgentConfig` | U | `exa.language_server_pb.GetAgentConfigRequest` | `exa.language_server_pb.GetAgentConfigResponse` |
| `GetAgentRemoteSession` | U | `exa.language_server_pb.GetAgentRemoteSessionRequest` | `exa.language_server_pb.GetAgentRemoteSessionResponse` |
| `GetAgentRemoteSessionAttachment` | U | `exa.language_server_pb.GetAgentRemoteSessionAttachmentRequest` | `exa.language_server_pb.GetAgentRemoteSessionAttachmentResponse` |
| `GetAgentRemoteSessionPresence` | U | `exa.language_server_pb.GetAgentRemoteSessionPresenceRequest` | `exa.language_server_pb.GetAgentRemoteSessionPresenceResponse` |
| `GetAgentRemoteSessionUnreadStates` | U | `exa.language_server_pb.GetAgentRemoteSessionUnreadStatesRequest` | `exa.language_server_pb.GetAgentRemoteSessionUnreadStatesResponse` |
| `GetOperation` | U | `exa.language_server_pb.GetOperationRequest` | `exa.language_server_pb.GetOperationResponse` |
| `ListAgentBlueprints` | U | `exa.language_server_pb.ListAgentBlueprintsRequest` | `exa.language_server_pb.ListAgentBlueprintsResponse` |
| `ListAgentConversations` | U | `exa.language_server_pb.ListAgentConversationsRequest` | `exa.language_server_pb.ListAgentConversationsResponse` |
| `ListAgentFiles` | U | `exa.language_server_pb.ListAgentFilesRequest` | `exa.language_server_pb.ListAgentFilesResponse` |
| `ListAgentInvitations` | U | `exa.language_server_pb.ListAgentInvitationsRequest` | `exa.language_server_pb.ListAgentInvitationsResponse` |
| `ListAgentParticipants` | U | `exa.language_server_pb.ListAgentParticipantsRequest` | `exa.language_server_pb.ListAgentParticipantsResponse` |
| `ListAgentRemoteSessionMessages` | U | `exa.language_server_pb.ListAgentRemoteSessionMessagesRequest` | `exa.language_server_pb.ListAgentRemoteSessionMessagesResponse` |
| `ListAgentRemoteSessions` | U | `exa.language_server_pb.ListAgentRemoteSessionsRequest` | `exa.language_server_pb.ListAgentRemoteSessionsResponse` |
| `ListAgentTriggers` | U | `exa.language_server_pb.ListAgentTriggersRequest` | `exa.language_server_pb.ListAgentTriggersResponse` |
| `ListAvailableResources` | U | `exa.language_server_pb.ListAvailableResourcesRequest` | `exa.language_server_pb.ListAvailableResourcesResponse` |
| `ListEnvironments` | U | `exa.language_server_pb.ListEnvironmentsRequest` | `exa.language_server_pb.ListEnvironmentsResponse` |
| `ListRemoteAgentIdentities` | U | `exa.language_server_pb.ListRemoteAgentIdentitiesRequest` | `exa.language_server_pb.ListRemoteAgentIdentitiesResponse` |
| `ListRemoteAgents` | U | `exa.language_server_pb.ListRemoteAgentsRequest` | `exa.language_server_pb.ListRemoteAgentsResponse` |
| `ListResourceProviders` | U | `exa.language_server_pb.ListResourceProvidersRequest` | `exa.language_server_pb.ListResourceProvidersResponse` |
| `ListTriggerOptions` | U | `exa.language_server_pb.ListTriggerOptionsRequest` | `exa.language_server_pb.ListTriggerOptionsResponse` |
| `ListTriggers` | U | `exa.language_server_pb.ListTriggersRequest` | `exa.language_server_pb.ListTriggersResponse` |
| `ManageAgentMembership` | U | `exa.language_server_pb.ManageAgentMembershipRequest` | `exa.language_server_pb.ManageAgentMembershipResponse` |
| `PreviewAgentRemoteTopicRoute` | U | `exa.language_server_pb.PreviewAgentRemoteTopicRouteRequest` | `exa.language_server_pb.PreviewAgentRemoteTopicRouteResponse` |
| `ReadAgentFile` | U | `exa.language_server_pb.ReadAgentFileRequest` | `exa.language_server_pb.ReadAgentFileResponse` |
| `ReportAgentRemoteSessionPresence` | U | `exa.language_server_pb.ReportAgentRemoteSessionPresenceRequest` | `exa.language_server_pb.ReportAgentRemoteSessionPresenceResponse` |
| `RunTrigger` | U | `exa.language_server_pb.RunTriggerRequest` | `exa.language_server_pb.RunTriggerResponse` |
| `SearchAgentRemoteSessionMessages` | U | `exa.language_server_pb.SearchAgentRemoteSessionMessagesRequest` | `exa.language_server_pb.SearchAgentRemoteSessionMessagesResponse` |
| `SetAgentRemoteSessionMessageReaction` | U | `exa.language_server_pb.SetAgentRemoteSessionMessageReactionRequest` | `exa.language_server_pb.SetAgentRemoteSessionMessageReactionResponse` |
| `SetAgentTriggerPaused` | U | `exa.language_server_pb.SetAgentTriggerPausedRequest` | `exa.language_server_pb.SetAgentTriggerPausedResponse` |
| `SyncAgentEnvironment` | U | `exa.language_server_pb.SyncAgentEnvironmentRequest` | `exa.language_server_pb.SyncAgentEnvironmentResponse` |
| `UpdateAgent` | U | `exa.language_server_pb.UpdateAgentRequest` | `exa.language_server_pb.UpdateAgentResponse` |
| `UpdateAgentConfig` | U | `exa.language_server_pb.UpdateAgentConfigRequest` | `exa.language_server_pb.UpdateAgentConfigResponse` |
| `UpdateAgentRemoteSession` | U | `exa.language_server_pb.UpdateAgentRemoteSessionRequest` | `exa.language_server_pb.UpdateAgentRemoteSessionResponse` |
| `UpdateAgentRemoteSessionViewerState` | U | `exa.language_server_pb.UpdateAgentRemoteSessionViewerStateRequest` | `exa.language_server_pb.UpdateAgentRemoteSessionViewerStateResponse` |
| `UpdateTrigger` | U | `exa.language_server_pb.UpdateTriggerRequest` | `exa.language_server_pb.UpdateTriggerResponse` |
| `UploadAgentRemoteSessionAttachment` | U | `exa.language_server_pb.UploadAgentRemoteSessionAttachmentRequest` | `exa.language_server_pb.UploadAgentRemoteSessionAttachmentResponse` |
| `WatchAgentRemoteSession` | S | `exa.language_server_pb.WatchAgentRemoteSessionRequest` | `exa.language_server_pb.WatchAgentRemoteSessionResponse` |

#### Agent chat, model selection and conversation history (44)

| Method | Stream | Request | Response |
|---|---|---|---|
| `CancelCascadeInvocation` | U | `exa.language_server_pb.CancelCascadeInvocationRequest` | `exa.language_server_pb.CancelCascadeInvocationResponse` |
| `CancelCascadeSteps` | U | `exa.language_server_pb.CancelCascadeStepsRequest` | `exa.language_server_pb.CancelCascadeStepsResponse` |
| `ConvertTrajectoryToMarkdown` | U | `exa.language_server_pb.ConvertTrajectoryToMarkdownRequest` | `exa.language_server_pb.ConvertTrajectoryToMarkdownResponse` |
| `CreateTrajectoryShare` | U | `exa.language_server_pb.CreateTrajectoryShareRequest` | `exa.language_server_pb.CreateTrajectoryShareResponse` |
| `DeleteCascadeTrajectory` | U | `exa.language_server_pb.DeleteCascadeTrajectoryRequest` | `exa.language_server_pb.DeleteCascadeTrajectoryResponse` |
| `ForceStopCascadeTree` | U | `exa.language_server_pb.ForceStopCascadeTreeRequest` | `exa.language_server_pb.ForceStopCascadeTreeResponse` |
| `GetAllCascadeTrajectories` | U | `exa.language_server_pb.GetAllCascadeTrajectoriesRequest` | `exa.language_server_pb.GetAllCascadeTrajectoriesResponse` |
| `GetAvailableModels` | U | `exa.language_server_pb.GetAvailableModelsRequest` | `exa.language_server_pb.GetAvailableModelsResponse` |
| `GetCascadeModelConfigData` | U | `exa.language_server_pb.GetCascadeModelConfigDataRequest` | `exa.codeium_common_pb.CascadeModelConfigData` |
| `GetCascadeModelConfigs` | U | `exa.language_server_pb.GetCascadeModelConfigsRequest` | `exa.language_server_pb.GetCascadeModelConfigsResponse` |
| `GetCascadeNuxes` | U | `exa.language_server_pb.GetCascadeNuxesRequest` | `exa.language_server_pb.GetCascadeNuxesResponse` |
| `GetCascadeTrajectory` | U | `exa.language_server_pb.GetCascadeTrajectoryRequest` | `exa.language_server_pb.GetCascadeTrajectoryResponse` |
| `GetCascadeTrajectoryExecutorMetadatas` | U | `exa.language_server_pb.GetCascadeTrajectoryExecutorMetadatasRequest` | `exa.language_server_pb.GetCascadeTrajectoryExecutorMetadatasResponse` |
| `GetCascadeTrajectoryGeneratorMetadata` | U | `exa.language_server_pb.GetCascadeTrajectoryGeneratorMetadataRequest` | `exa.language_server_pb.GetCascadeTrajectoryGeneratorMetadataResponse` |
| `GetCascadeTrajectorySteps` | U | `exa.language_server_pb.GetCascadeTrajectoryStepsRequest` | `exa.language_server_pb.GetCascadeTrajectoryStepsResponse` |
| `GetChapterTitles` | U | `exa.language_server_pb.GetChapterTitlesRequest` | `exa.language_server_pb.GetChapterTitlesResponse` |
| `GetCommandModelConfigs` | U | `exa.language_server_pb.GetCommandModelConfigsRequest` | `exa.language_server_pb.GetCommandModelConfigsResponse` |
| `GetConversationMetadata` | U | `exa.language_server_pb.GetConversationMetadataRequest` | `exa.language_server_pb.GetConversationMetadataResponse` |
| `GetFeedPost` | U | `exa.language_server_pb.GetFeedPostRequest` | `exa.language_server_pb.GetFeedPostResponse` |
| `GetModelResponse` | U | `exa.language_server_pb.GetModelResponseRequest` | `exa.language_server_pb.GetModelResponseResponse` |
| `GetModelStatuses` | U | `exa.language_server_pb.GetModelStatusesRequest` | `exa.language_server_pb.GetModelStatusesResponse` |
| `GetSlashCommands` | U | `exa.language_server_pb.GetSlashCommandsRequest` | `exa.language_server_pb.GetSlashCommandsResponse` |
| `GetTrajectoryTurns` | U | `exa.language_server_pb.GetTrajectoryTurnsRequest` | `exa.language_server_pb.GetTrajectoryTurnsResponse` |
| `GetUserTrajectoryDebug` | U | `exa.language_server_pb.GetUserTrajectoryDebugRequest` | `exa.language_server_pb.GetUserTrajectoryDebugResponse` |
| `InitializeCascadePanelState` | U | `exa.language_server_pb.InitializeCascadePanelStateRequest` | `exa.language_server_pb.InitializeCascadePanelStateResponse` |
| `ListAvailableModels` | U | `exa.language_server_pb.ListAvailableModelsRequest` | `exa.language_server_pb.ListAvailableModelsResponse` |
| `LoadSharedTrajectory` | U | `exa.language_server_pb.LoadSharedTrajectoryRequest` | `exa.language_server_pb.LoadSharedTrajectoryResponse` |
| `LoadTrajectory` | U | `exa.language_server_pb.LoadTrajectoryRequest` | `exa.language_server_pb.LoadTrajectoryResponse` |
| `PingPromptCache` | U | `exa.language_server_pb.PingPromptCacheRequest` | `exa.language_server_pb.PingPromptCacheResponse` |
| `RecordChatFeedback` | U | `exa.language_server_pb.RecordChatFeedbackRequest` | `exa.language_server_pb.RecordChatFeedbackResponse` |
| `RecordInteractiveCascadeFeedback` | U | `exa.language_server_pb.RecordInteractiveCascadeFeedbackRequest` | `exa.language_server_pb.RecordInteractiveCascadeFeedbackResponse` |
| `RequestAgentStatePageUpdate` | U | `exa.jetski_cortex_pb.AgentStatePageUpdateRequest` | `exa.jetski_cortex_pb.AgentStatePageUpdateResponse` |
| `SearchConversations` | U | `exa.language_server_pb.SearchConversationsRequest` | `exa.language_server_pb.SearchConversationsResponse` |
| `SendUserCascadeMessage` | U | `exa.language_server_pb.SendUserCascadeMessageRequest` | `exa.language_server_pb.SendUserCascadeMessageResponse` |
| `SignalExecutableIdle` | U | `exa.language_server_pb.SignalExecutableIdleRequest` | `exa.language_server_pb.SignalExecutableIdleResponse` |
| `SmartFocusConversation` | U | `exa.language_server_pb.SmartFocusConversationRequest` | `exa.language_server_pb.SmartFocusConversationResponse` |
| `StartCascade` | U | `exa.language_server_pb.StartCascadeRequest` | `exa.language_server_pb.StartCascadeResponse` |
| `StreamAgentStateUpdates` | S | `exa.jetski_cortex_pb.StreamAgentStateUpdatesRequest` | `exa.jetski_cortex_pb.StreamAgentStateUpdatesResponse` |
| `StreamCascadeReactiveUpdates` | S | `exa.reactive_component_pb.StreamReactiveUpdatesRequest` | `exa.reactive_component_pb.StreamReactiveUpdatesResponse` |
| `StreamModelResponse` | S | `exa.language_server_pb.GetModelResponseRequest` | `exa.language_server_pb.StreamModelResponseResponse` |
| `UpdateConversationAnnotations` | U | `exa.language_server_pb.UpdateConversationAnnotationsRequest` | `exa.language_server_pb.UpdateConversationAnnotationsResponse` |
| `WaitForConversationFullyIdle` | U | `exa.language_server_pb.WaitForConversationFullyIdleRequest` | `exa.language_server_pb.WaitForConversationFullyIdleResponse` |
| `WarmUpAgentProcess` | U | `exa.language_server_pb.WarmUpAgentProcessRequest` | `exa.language_server_pb.WarmUpAgentProcessResponse` |
| `WarmUpEnvironment` | U | `exa.language_server_pb.WarmUpEnvironmentRequest` | `exa.language_server_pb.WarmUpEnvironmentResponse` |

#### Runtime, telemetry and miscellaneous (23)

| Method | Stream | Request | Response |
|---|---|---|---|
| `CreateDebugBundle` | U | `exa.language_server_pb.CreateDebugBundleRequest` | `exa.language_server_pb.CreateDebugBundleResponse` |
| `DeleteQueuedUserInputStep` | U | `exa.language_server_pb.DeleteQueuedUserInputStepRequest` | `exa.language_server_pb.DeleteQueuedUserInputStepResponse` |
| `DumpFlightRecorder` | U | `exa.language_server_pb.DumpFlightRecorderRequest` | `exa.language_server_pb.DumpFlightRecorderResponse` |
| `DumpPprof` | U | `exa.language_server_pb.DumpPprofRequest` | `exa.language_server_pb.DumpPprofResponse` |
| `Exit` | U | `exa.language_server_pb.ExitRequest` | `exa.language_server_pb.ExitResponse` |
| `GetChangelog` | U | `exa.language_server_pb.GetChangelogRequest` | `exa.language_server_pb.GetChangelogResponse` |
| `GetChatskiNotificationCount` | U | `exa.language_server_pb.GetChatskiNotificationCountRequest` | `exa.language_server_pb.GetChatskiNotificationCountResponse` |
| `GetContribVariants` | U | `exa.language_server_pb.GetContribVariantsRequest` | `exa.language_server_pb.GetContribVariantsResponse` |
| `GetDebugDiagnostics` | U | `exa.language_server_pb.GetDebugDiagnosticsRequest` | `exa.language_server_pb.GetDebugDiagnosticsResponse` |
| `GetGerritChangeStatus` | U | `exa.language_server_pb.GetGerritChangeStatusRequest` | `exa.language_server_pb.GetGerritChangeStatusResponse` |
| `GetGoogleChatLinkInfo` | U | `exa.language_server_pb.GetGoogleChatLinkInfoRequest` | `exa.language_server_pb.GetGoogleChatLinkInfoResponse` |
| `GetStandaloneDir` | U | `exa.language_server_pb.GetStandaloneDirRequest` | `exa.language_server_pb.GetStandaloneDirResponse` |
| `GetStatus` | U | `exa.language_server_pb.GetStatusRequest` | `exa.language_server_pb.GetStatusResponse` |
| `GetUpdateStatus` | U | `exa.language_server_pb.GetUpdateStatusRequest` | `exa.language_server_pb.GetUpdateStatusResponse` |
| `Heartbeat` | U | `exa.language_server_pb.HeartbeatRequest` | `exa.language_server_pb.HeartbeatResponse` |
| `IncludeBundleMember` | U | `exa.language_server_pb.IncludeBundleMemberRequest` | `exa.language_server_pb.IncludeBundleMemberResponse` |
| `RecordAnalyticsEvent` | U | `exa.language_server_pb.RecordAnalyticsEventRequest` | `exa.language_server_pb.RecordAnalyticsEventResponse` |
| `RecordError` | U | `exa.language_server_pb.RecordErrorRequest` | `exa.language_server_pb.RecordErrorResponse` |
| `RecordObservabilityData` | U | `exa.language_server_pb.RecordObservabilityDataRequest` | `exa.language_server_pb.RecordObservabilityDataResponse` |
| `Restart` | U | `exa.language_server_pb.RestartRequest` | `exa.language_server_pb.RestartResponse` |
| `SetCloudCodeURL` | U | `exa.language_server_pb.SetCloudCodeURLRequest` | `exa.language_server_pb.SetCloudCodeURLResponse` |
| `SimulateSegFault` | U | `exa.language_server_pb.SimulateSegFaultRequest` | `exa.language_server_pb.SimulateSegFaultResponse` |
| `UploadToDrive` | U | `exa.language_server_pb.UploadToDriveRequest` | `exa.language_server_pb.UploadToDriveResponse` |

### `exa.remoting.RemotingService` (7)

This is Antigravity's own remote-host orchestration service, not the SSH transport we verified for our app. The stream's requests/responses are listed in the recap above; no remote connection was created by the probe.

| Method | Stream | Request | Response |
|---|---|---|---|
| `ConnectRemote` | S | `exa.remoting.ConnectRemoteRequest` | `exa.remoting.ConnectRemoteResponse` |
| `DeleteRemote` | U | `exa.remoting.DeleteRemoteRequest` | `exa.remoting.DeleteRemoteResponse` |
| `DisconnectRemote` | U | `exa.remoting.DisconnectRemoteRequest` | `exa.remoting.DisconnectRemoteResponse` |
| `ListConnectedRemotes` | U | `exa.remoting.ListConnectedRemotesRequest` | `exa.remoting.ListConnectedRemotesResponse` |
| `ListRemotes` | U | `exa.remoting.ListRemotesRequest` | `exa.remoting.ListRemotesResponse` |
| `RespondToPrompt` | U | `exa.remoting.RespondToPromptRequest` | `exa.remoting.RespondToPromptResponse` |
| `SaveRemote` | U | `exa.remoting.SaveRemoteRequest` | `exa.remoting.SaveRemoteResponse` |

### `product.v1.ConversationService` (5)

Mounted path spelling from the binary's embedded documentation and live path probes. The matching descriptor uses `jetski.product.v1`, which is not mounted under that spelling on this listener. Streaming kinds are taken from that descriptor; the embedded examples use ordinary unary JSON.

| Method | Stream | Request | Response |
|---|---|---|---|
| `CreateConversation` | U | `jetski.product.v1.CreateConversationRequest` | `jetski.product.v1.CreateConversationResponse` |
| `DeleteConversation` | U | `jetski.product.v1.DeleteConversationRequest` | `jetski.product.v1.DeleteConversationResponse` |
| `GetConversation` | U | `jetski.product.v1.GetConversationRequest` | `jetski.product.v1.Conversation` |
| `ListConversations` | U | `jetski.product.v1.ListConversationsRequest` | `jetski.product.v1.ListConversationsResponse` |
| `UpdateConversation` | U | `jetski.product.v1.UpdateConversationRequest` | `jetski.product.v1.Conversation` |

## Appendix: descriptor services not mounted on this listener

All methods in this appendix returned HTTP 404 on the tested standalone HTTPS listener. A linked descriptor may belong to a cloud client, another process or port, a different runtime mode, or unused code; its presence does not imply a public or usable local API.

### `devtools_jetski_boq_api_proto.ApiService` (19)

`devtools/jetski/boq/api/proto/api.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `ConnectInstance` | B | `devtools_jetski_boq_api_proto.ConnectInstanceRequest` | `devtools_jetski_boq_api_proto.ConnectInstanceResponse` |
| `ConnectInstanceV2` | B | `devtools_jetski_boq_api_proto.ConnectInstanceRequestV2` | `devtools_jetski_boq_api_proto.ConnectInstanceResponseV2` |
| `DeleteInstance` | U | `devtools_jetski_boq_api_proto.DeleteInstanceRequest` | `devtools_jetski_boq_api_proto.DeleteInstanceResponse` |
| `EvictInstance` | U | `devtools_jetski_boq_api_proto.EvictInstanceRequest` | `devtools_jetski_boq_api_proto.EvictInstanceResponse` |
| `ForwardProxyCommand` | U | `devtools_jetski_boq_api_proto.ProxyCommandRequest` | `devtools_jetski_boq_api_proto.ProxyCommandResponse` |
| `ForwardStreamProxyCommand` | S | `devtools_jetski_boq_api_proto.ProxyCommandRequest` | `devtools_jetski_boq_api_proto.ProxyCommandResponse` |
| `InitiateMeshSession` | U | `devtools_jetski_boq_api_proto.InitiateMeshSessionRequest` | `devtools_jetski_boq_api_proto.InitiateMeshSessionResponse` |
| `ListAuthorizedDevices` | U | `devtools_jetski_boq_api_proto.ListAuthorizedDevicesRequest` | `devtools_jetski_boq_api_proto.ListAuthorizedDevicesResponse` |
| `ListInstances` | U | `devtools_jetski_boq_api_proto.ListInstancesRequest` | `devtools_jetski_boq_api_proto.ListInstancesResponse` |
| `NotifyUser` | U | `devtools_jetski_boq_api_proto.NotifyUserRequest` | `devtools_jetski_boq_api_proto.NotifyUserResponse` |
| `PollSignalingMessages` | U | `devtools_jetski_boq_api_proto.PollSignalingMessagesRequest` | `devtools_jetski_boq_api_proto.PollSignalingMessagesResponse` |
| `ProxyCommand` | U | `devtools_jetski_boq_api_proto.ProxyCommandRequest` | `devtools_jetski_boq_api_proto.ProxyCommandResponse` |
| `RecordClientEvent` | U | `devtools_jetski_boq_api_proto.RecordClientEventRequest` | `devtools_jetski_boq_api_proto.RecordClientEventResponse` |
| `RecordTrajectoryAnalytics` | U | `devtools_jetski_boq_api_proto.RecordTrajectoryAnalyticsRequest` | `devtools_jetski_boq_api_proto.RecordTrajectoryAnalyticsResponse` |
| `RegisterWebPush` | U | `devtools_jetski_boq_api_proto.RegisterWebPushRequest` | `devtools_jetski_boq_api_proto.RegisterWebPushResponse` |
| `RevokeAuthorizedDevice` | U | `devtools_jetski_boq_api_proto.RevokeAuthorizedDeviceRequest` | `devtools_jetski_boq_api_proto.RevokeAuthorizedDeviceResponse` |
| `SendSignalingMessage` | U | `devtools_jetski_boq_api_proto.SendSignalingMessageRequest` | `devtools_jetski_boq_api_proto.SendSignalingMessageResponse` |
| `StreamProxyCommand` | S | `devtools_jetski_boq_api_proto.ProxyCommandRequest` | `devtools_jetski_boq_api_proto.ProxyCommandResponse` |
| `UpdateInstance` | U | `devtools_jetski_boq_api_proto.UpdateInstanceRequest` | `devtools_jetski_boq_api_proto.UpdateInstanceResponse` |

### `exa.actuator_pb.ActuatorService` (4)

`third_party/jetski/actuator_pb/actuator.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `Fulfill` | U | `exa.actuator_pb.FulfillRequest` | `exa.actuator_pb.FulfillResponse` |
| `ReportStatus` | U | `exa.actuator_pb.ReportStatusRequest` | `exa.actuator_pb.ReportStatusResponse` |
| `Subscribe` | S | `exa.actuator_pb.SubscribeRequest` | `exa.actuator_pb.ServerMessage` |
| `Update` | U | `exa.actuator_pb.UpdateRequest` | `exa.actuator_pb.UpdateResponse` |

### `exa.analytics_pb.AnalyticsService` (7)

`third_party/jetski/analytics_pb/analytics.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `BatchRecordCompletions` | U | `exa.analytics_pb.BatchRecordCompletionsRequest` | `exa.analytics_pb.BatchRecordCompletionsResponse` |
| `BatchRecordPrompts` | U | `exa.analytics_pb.BatchRecordPromptsRequest` | `exa.analytics_pb.BatchRecordPromptsResponse` |
| `RecordCommandUsage` | U | `exa.analytics_pb.RecordCommandUsageRequest` | `exa.analytics_pb.RecordCommandUsageResponse` |
| `RecordCompletions` | U | `exa.analytics_pb.RecordCompletionsRequest` | `exa.analytics_pb.RecordCompletionsResponse` |
| `RecordContextToPrompt` | U | `exa.analytics_pb.RecordContextToPromptRequest` | `exa.analytics_pb.RecordContextToPromptResponse` |
| `RecordCortexTrajectory` | U | `exa.analytics_pb.RecordCortexTrajectoryRequest` | `exa.analytics_pb.RecordCortexTrajectoryResponse` |
| `RecordCortexTrajectoryStep` | U | `exa.analytics_pb.RecordCortexTrajectoryStepRequest` | `exa.analytics_pb.RecordCortexTrajectoryStepResponse` |

### `exa.api_server_pb.ApiServerService` (113)

`third_party/jetski/api_server_pb/api_server.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `ApplyTrajectoryHeuristics` | U | `exa.api_server_pb.ApplyTrajectoryHeuristicsRequest` | `exa.api_server_pb.ApplyTrajectoryHeuristicsResponse` |
| `BatchRecordChatRequestRecords` | U | `exa.api_server_pb.BatchRecordChatRequestRecordsRequest` | `exa.api_server_pb.BatchRecordChatRequestRecordsResponse` |
| `BatchRecordCompletions` | U | `exa.analytics_pb.BatchRecordCompletionsRequest` | `exa.analytics_pb.BatchRecordCompletionsResponse` |
| `BatchRecordPrompts` | U | `exa.analytics_pb.BatchRecordPromptsRequest` | `exa.analytics_pb.BatchRecordPromptsResponse` |
| `BatchRecordUserLastUpdateTimes` | U | `exa.api_server_pb.BatchRecordUserLastUpdateTimesRequest` | `exa.api_server_pb.BatchRecordUserLastUpdateTimesResponse` |
| `CheckHybridDeploymentStatus` | U | `exa.api_server_pb.CheckHybridDeploymentStatusRequest` | `exa.api_server_pb.CheckHybridDeploymentStatusResponse` |
| `ContactForm` | U | `exa.api_server_pb.ContactFormRequest` | `exa.api_server_pb.ContactFormResponse` |
| `CreateHybridDeploymentInternal` | U | `exa.api_server_pb.CreateHybridDeploymentInternalRequest` | `exa.api_server_pb.CreateHybridDeploymentInternalResponse` |
| `CreateTrajectoryShareStream` | C | `exa.api_server_pb.CreateTrajectoryShareStreamRequest` | `exa.api_server_pb.CreateTrajectoryShareStreamResponse` |
| `DeleteAllowlist` | U | `exa.api_server_pb.DeleteAllowlistRequest` | `exa.api_server_pb.DeleteAllowlistResponse` |
| `DeleteOidcProvider` | U | `exa.api_server_pb.DeleteOidcProviderRequest` | `exa.api_server_pb.DeleteOidcProviderResponse` |
| `DeleteTeamOrganizationalControls` | U | `exa.api_server_pb.DeleteTeamOrganizationalControlsRequest` | `exa.api_server_pb.DeleteTeamOrganizationalControlsResponse` |
| `DeleteTrajectoryShare` | U | `exa.api_server_pb.DeleteTrajectoryShareRequest` | `exa.api_server_pb.DeleteTrajectoryShareResponse` |
| `ExchangeOidcCode` | U | `exa.api_server_pb.ExchangeOidcCodeRequest` | `exa.api_server_pb.ExchangeOidcCodeResponse` |
| `FetchTrajectoryShare` | U | `exa.api_server_pb.FetchTrajectoryShareRequest` | `exa.api_server_pb.FetchTrajectoryShareResponse` |
| `FetchTrajectoryShareByUser` | U | `exa.api_server_pb.FetchTrajectoryShareByUserRequest` | `exa.api_server_pb.FetchTrajectoryShareByUserResponse` |
| `GenerateSyntheticRule` | U | `exa.api_server_pb.GenerateSyntheticRuleRequest` | `exa.api_server_pb.GenerateSyntheticRuleResponse` |
| `GetAllOidcProviders` | U | `exa.api_server_pb.GetAllOidcProvidersRequest` | `exa.api_server_pb.GetAllOidcProvidersResponse` |
| `GetAllowlist` | U | `exa.api_server_pb.GetAllowlistRequest` | `exa.api_server_pb.GetAllowlistResponse` |
| `GetCascadeModelConfigs` | U | `exa.api_server_pb.GetCascadeModelConfigsRequest` | `exa.api_server_pb.GetCascadeModelConfigsResponse` |
| `GetCascadeNuxes` | U | `exa.api_server_pb.GetCascadeNuxesRequest` | `exa.api_server_pb.GetCascadeNuxesResponse` |
| `GetChatMessage` | S | `exa.api_server_pb.GetChatMessageRequest` | `exa.api_server_pb.GetChatMessageResponse` |
| `GetCommandModelConfigs` | U | `exa.api_server_pb.GetCommandModelConfigsRequest` | `exa.api_server_pb.GetCommandModelConfigsResponse` |
| `GetCompletionExamples` | U | `exa.api_server_pb.GetCompletionExamplesRequest` | `exa.api_server_pb.GetCompletionExamplesResponse` |
| `GetDefaultWorkflowTemplates` | U | `exa.api_server_pb.GetDefaultWorkflowTemplatesRequest` | `exa.api_server_pb.GetDefaultWorkflowTemplatesResponse` |
| `GetDeploymentConfig` | U | `exa.api_server_pb.GetDeploymentConfigRequest` | `exa.api_server_pb.GetDeploymentConfigResponse` |
| `GetEmbeddings` | U | `exa.api_server_pb.GetEmbeddingsRequest` | `exa.api_server_pb.GetEmbeddingsResponse` |
| `GetExtensionStats` | U | `exa.api_server_pb.GetExtensionStatsRequest` | `exa.api_server_pb.GetExtensionStatsResponse` |
| `GetHybridDeploymentsInternal` | U | `exa.api_server_pb.GetHybridDeploymentsInternalRequest` | `exa.api_server_pb.GetHybridDeploymentsInternalResponse` |
| `GetImageGeneration` | U | `exa.api_server_pb.GetImageGenerationRequest` | `exa.api_server_pb.GetImageGenerationResponse` |
| `GetMQuery` | U | `exa.api_server_pb.GetMQueryRequest` | `exa.api_server_pb.GetMQueryResponse` |
| `GetMcpServerTemplates` | U | `exa.api_server_pb.GetMcpServerTemplatesRequest` | `exa.api_server_pb.GetMcpServerTemplatesResponse` |
| `GetModelInfos` | U | `exa.api_server_pb.GetModelInfosRequest` | `exa.api_server_pb.GetModelInfosResponse` |
| `GetModelStatuses` | U | `exa.api_server_pb.GetModelStatusesRequest` | `exa.api_server_pb.GetModelStatusesResponse` |
| `GetOidcAuthorizationUrl` | U | `exa.api_server_pb.GetOidcAuthorizationUrlRequest` | `exa.api_server_pb.GetOidcAuthorizationUrlResponse` |
| `GetStatus` | U | `exa.api_server_pb.GetStatusRequest` | `exa.api_server_pb.GetStatusResponse` |
| `GetStreamingExternalChatCompletions` | S | `exa.api_server_pb.GetStreamingExternalChatCompletionsRequest` | `exa.api_server_pb.GetStreamingExternalChatCompletionsResponse` |
| `GetStreamingModelAPITextCompletion` | S | `exa.api_server_pb.GetStreamingModelAPITextCompletionRequest` | `exa.api_server_pb.GetStreamingModelAPITextCompletionResponse` |
| `GetTeamOidcProviders` | U | `exa.api_server_pb.GetTeamOidcProvidersRequest` | `exa.api_server_pb.GetTeamOidcProvidersResponse` |
| `GetTeamOrganizationalControls` | U | `exa.api_server_pb.GetTeamOrganizationalControlsRequest` | `exa.api_server_pb.GetTeamOrganizationalControlsResponse` |
| `GetTeamOrganizationalControlsForSite` | U | `exa.api_server_pb.GetTeamOrganizationalControlsForSiteRequest` | `exa.api_server_pb.GetTeamOrganizationalControlsForSiteResponse` |
| `GetTranscription` | U | `exa.api_server_pb.GetTranscriptionRequest` | `exa.api_server_pb.GetTranscriptionResponse` |
| `GetUnleashContextFields` | U | `exa.api_server_pb.GetUnleashContextFieldsRequest` | `exa.api_server_pb.GetUnleashContextFieldsResponse` |
| `GetUserAllowlist` | U | `exa.api_server_pb.GetUserAllowlistRequest` | `exa.api_server_pb.GetUserAllowlistResponse` |
| `GetWebSearchRedirect` | U | `exa.api_server_pb.GetWebSearchRedirectRequest` | `exa.api_server_pb.GetWebSearchRedirectResponse` |
| `GetWebSearchResults` | U | `exa.api_server_pb.GetWebSearchResultsRequest` | `exa.api_server_pb.GetWebSearchResultsResponse` |
| `InsertAllowlist` | U | `exa.api_server_pb.InsertAllowlistRequest` | `exa.api_server_pb.InsertAllowlistResponse` |
| `IsConversationSharingBlocked` | U | `exa.api_server_pb.IsConversationSharingBlockedRequest` | `exa.api_server_pb.IsConversationSharingBlockedResponse` |
| `JoinWaitlist` | U | `exa.api_server_pb.JoinWaitlistRequest` | `exa.api_server_pb.JoinWaitlistResponse` |
| `LogChatHybrid` | U | `exa.api_server_pb.LogChatHybridRequest` | `exa.api_server_pb.LogChatHybridResponse` |
| `LogCompletionsHybrid` | U | `exa.api_server_pb.LogCompletionsHybridRequest` | `exa.api_server_pb.LogCompletionsHybridResponse` |
| `LogFeedbackHybrid` | U | `exa.api_server_pb.LogFeedbackHybridRequest` | `exa.api_server_pb.LogFeedbackHybridResponse` |
| `Ping` | U | `exa.api_server_pb.PingRequest` | `exa.api_server_pb.PingResponse` |
| `ProvideFeedback` | U | `exa.api_server_pb.ProvideFeedbackRequest` | `exa.api_server_pb.ProvideFeedbackResponse` |
| `RecordAsyncTelemetry` | U | `exa.api_server_pb.RecordAsyncTelemetryRequest` | `exa.api_server_pb.RecordAsyncTelemetryResponse` |
| `RecordCascadeUsage` | U | `exa.api_server_pb.RecordCascadeUsageRequest` | `exa.api_server_pb.RecordCascadeUsageResponse` |
| `RecordChat` | U | `exa.api_server_pb.RecordChatRequest` | `exa.api_server_pb.RecordChatResponse` |
| `RecordChatFeedback` | U | `exa.api_server_pb.RecordChatFeedbackRequest` | `exa.api_server_pb.RecordChatFeedbackResponse` |
| `RecordChatModelNodeRun` | U | `exa.api_server_pb.RecordChatModelNodeRunRequest` | `exa.api_server_pb.RecordChatModelNodeRunResponse` |
| `RecordChatPanelSession` | U | `exa.api_server_pb.RecordChatPanelSessionRequest` | `exa.api_server_pb.RecordChatPanelSessionResponse` |
| `RecordCodeTrackerUpdates` | U | `exa.api_server_pb.RecordCodeTrackerUpdatesRequest` | `exa.api_server_pb.RecordCodeTrackerUpdatesResponse` |
| `RecordCommandUsage` | U | `exa.analytics_pb.RecordCommandUsageRequest` | `exa.analytics_pb.RecordCommandUsageResponse` |
| `RecordCommitMessageGeneration` | U | `exa.api_server_pb.RecordCommitMessageGenerationRequest` | `exa.api_server_pb.RecordCommitMessageGenerationResponse` |
| `RecordCommitMessageSave` | U | `exa.api_server_pb.RecordCommitMessageSaveRequest` | `exa.api_server_pb.RecordCommitMessageSaveResponse` |
| `RecordCompletionExample` | U | `exa.api_server_pb.RecordCompletionExampleRequest` | `exa.api_server_pb.RecordCompletionExampleResponse` |
| `RecordCompletions` | U | `exa.analytics_pb.RecordCompletionsRequest` | `exa.analytics_pb.RecordCompletionsResponse` |
| `RecordContextRefresh` | U | `exa.api_server_pb.RecordContextRefreshRequest` | `exa.api_server_pb.RecordContextRefreshResponse` |
| `RecordContextToPrompt` | U | `exa.analytics_pb.RecordContextToPromptRequest` | `exa.analytics_pb.RecordContextToPromptResponse` |
| `RecordCortexCodingPlan` | U | `exa.api_server_pb.RecordCortexCodingPlanRequest` | `exa.api_server_pb.RecordCortexCodingPlanResponse` |
| `RecordCortexCodingStep` | U | `exa.api_server_pb.RecordCortexCodingStepRequest` | `exa.api_server_pb.RecordCortexCodingStepResponse` |
| `RecordCortexCodingStepFeedback` | U | `exa.api_server_pb.RecordCortexCodingStepFeedbackRequest` | `exa.api_server_pb.RecordCortexCodingStepFeedbackResponse` |
| `RecordCortexError` | U | `exa.api_server_pb.RecordCortexErrorRequest` | `exa.api_server_pb.RecordCortexErrorResponse` |
| `RecordCortexExecutionMetadata` | U | `exa.api_server_pb.RecordCortexExecutionMetadataRequest` | `exa.api_server_pb.RecordCortexExecutionMetadataResponse` |
| `RecordCortexFeedback` | U | `exa.api_server_pb.RecordCortexFeedbackRequest` | `exa.api_server_pb.RecordCortexFeedbackResponse` |
| `RecordCortexGeneratorMetadata` | U | `exa.api_server_pb.RecordCortexGeneratorMetadataRequest` | `exa.api_server_pb.RecordCortexGeneratorMetadataResponse` |
| `RecordCortexStep` | U | `exa.api_server_pb.RecordCortexStepRequest` | `exa.api_server_pb.RecordCortexStepResponse` |
| `RecordCortexTrajectory` | U | `exa.analytics_pb.RecordCortexTrajectoryRequest` | `exa.analytics_pb.RecordCortexTrajectoryResponse` |
| `RecordCortexTrajectoryStep` | U | `exa.analytics_pb.RecordCortexTrajectoryStepRequest` | `exa.analytics_pb.RecordCortexTrajectoryStepResponse` |
| `RecordDebounce` | U | `exa.api_server_pb.RecordDebounceRequest` | `exa.api_server_pb.RecordDebounceResponse` |
| `RecordEvent` | U | `exa.api_server_pb.RecordEventRequest` | `exa.api_server_pb.RecordEventResponse` |
| `RecordFullTrajectoryAnalytics` | U | `exa.api_server_pb.RecordFullTrajectoryAnalyticsRequest` | `exa.api_server_pb.RecordFullTrajectoryAnalyticsResponse` |
| `RecordGitTelemetry` | U | `exa.api_server_pb.RecordGitTelemetryRequest` | `exa.api_server_pb.RecordGitTelemetryResponse` |
| `RecordMQuery` | U | `exa.api_server_pb.RecordMQueryRequest` | `exa.api_server_pb.RecordMQueryResponse` |
| `RecordNewCortexPlan` | U | `exa.api_server_pb.RecordNewCortexPlanRequest` | `exa.api_server_pb.RecordNewCortexPlanResponse` |
| `RecordOpportunities` | U | `exa.api_server_pb.RecordOpportunitiesRequest` | `exa.api_server_pb.RecordOpportunitiesResponse` |
| `RecordPinnedContext` | U | `exa.api_server_pb.RecordPinnedContextRequest` | `exa.api_server_pb.RecordPinnedContextResponse` |
| `RecordProfilingData` | C | `exa.api_server_pb.RecordProfilingDataRequest` | `exa.api_server_pb.RecordProfilingDataResponse` |
| `RecordReadUrlContent` | U | `exa.api_server_pb.RecordReadUrlContentRequest` | `exa.api_server_pb.RecordReadUrlContentResponse` |
| `RecordSearch` | U | `exa.api_server_pb.RecordSearchRequest` | `exa.api_server_pb.RecordSearchResponse` |
| `RecordSearchDocOpen` | U | `exa.api_server_pb.RecordSearchDocOpenRequest` | `exa.api_server_pb.RecordSearchDocOpenResponse` |
| `RecordSearchResults` | U | `exa.api_server_pb.RecordSearchResultsRequest` | `exa.api_server_pb.RecordSearchResultsResponse` |
| `RecordSearchResultsView` | U | `exa.api_server_pb.RecordSearchResultsViewRequest` | `exa.api_server_pb.RecordSearchResultsViewResponse` |
| `RecordStateInitializationData` | U | `exa.api_server_pb.RecordStateInitializationDataRequest` | `exa.api_server_pb.RecordStateInitializationDataResponse` |
| `RecordTrajectorySegmentAnalytics` | U | `exa.api_server_pb.RecordTrajectorySegmentAnalyticsRequest` | `exa.api_server_pb.RecordTrajectorySegmentAnalyticsResponse` |
| `RecordTrajectorySegmentEvents` | U | `exa.api_server_pb.RecordTrajectorySegmentEventsRequest` | `exa.api_server_pb.RecordTrajectorySegmentEventsResponse` |
| `RefreshOidcToken` | U | `exa.api_server_pb.RefreshOidcTokenRequest` | `exa.api_server_pb.RefreshOidcTokenResponse` |
| `RegisterHybridDeployment` | U | `exa.api_server_pb.RegisterHybridDeploymentRequest` | `exa.api_server_pb.RegisterHybridDeploymentResponse` |
| `RegisterOidcProvider` | U | `exa.api_server_pb.RegisterOidcProviderRequest` | `exa.api_server_pb.RegisterOidcProviderResponse` |
| `RemoveHybridDeploymentInternal` | U | `exa.api_server_pb.RemoveHybridDeploymentInternalRequest` | `exa.api_server_pb.RemoveHybridDeploymentInternalResponse` |
| `RunCodeAlignment` | U | `exa.api_server_pb.RunCodeAlignmentRequest` | `exa.api_server_pb.RunCodeAlignmentResponse` |
| `SendReferralEmail` | U | `exa.api_server_pb.SendReferralEmailRequest` | `exa.api_server_pb.SendReferralEmailResponse` |
| `StreamingTest` | S | `exa.api_server_pb.StreamingTestRequest` | `exa.api_server_pb.StreamingTestResponse` |
| `Subscribe` | U | `exa.api_server_pb.SubscribeRequest` | `exa.api_server_pb.SubscribeResponse` |
| `SubscribeToBlog` | U | `exa.api_server_pb.SubscribeToBlogRequest` | `exa.api_server_pb.SubscribeToBlogResponse` |
| `SupportsRemoteIndexing` | U | `exa.api_server_pb.SupportsRemoteIndexingRequest` | `exa.api_server_pb.SupportsRemoteIndexingResponse` |
| `UnsubscribeFromEmails` | U | `exa.api_server_pb.UnsubscribeFromEmailsRequest` | `exa.api_server_pb.UnsubscribeFromEmailsResponse` |
| `UploadErrorTraces` | U | `exa.api_server_pb.UploadErrorTracesRequest` | `exa.api_server_pb.UploadErrorTracesResponse` |
| `UpsertDeploymentConfig` | U | `exa.api_server_pb.UpsertDeploymentConfigRequest` | `exa.api_server_pb.UpsertDeploymentConfigResponse` |
| `UpsertTeamOrganizationalControls` | U | `exa.api_server_pb.UpsertTeamOrganizationalControlsRequest` | `exa.api_server_pb.UpsertTeamOrganizationalControlsResponse` |
| `UpsertTeamOrganizationalControlsForSite` | U | `exa.api_server_pb.UpsertTeamOrganizationalControlsForSiteRequest` | `exa.api_server_pb.UpsertTeamOrganizationalControlsForSiteResponse` |
| `ValidateEmail` | U | `exa.api_server_pb.ValidateEmailRequest` | `exa.api_server_pb.ValidateEmailResponse` |
| `ValidateRegistrationCode` | U | `exa.api_server_pb.ValidateRegistrationCodeRequest` | `exa.api_server_pb.ValidateRegistrationCodeResponse` |
| `WhoAmI` | U | `exa.api_server_pb.WhoAmIRequest` | `exa.api_server_pb.WhoAmIResponse` |

### `exa.api_server_pb.EvalApiServerService` (1)

`third_party/jetski/api_server_pb/api_server.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `GetChatMessage` | S | `exa.api_server_pb.GetChatMessageRequest` | `exa.api_server_pb.GetChatMessageResponse` |

### `exa.browser_viewer_pb.BrowserViewerService` (9)

`third_party/jetski/language_server/browserviewerpb/browser_viewer_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CloseBrowserView` | U | `exa.browser_viewer_pb.CloseBrowserViewRequest` | `exa.browser_viewer_pb.CloseBrowserViewResponse` |
| `ControlBrowserTab` | U | `exa.browser_viewer_pb.ControlBrowserTabRequest` | `exa.browser_viewer_pb.ControlBrowserTabResponse` |
| `ListBrowserTabs` | U | `exa.browser_viewer_pb.ListBrowserTabsRequest` | `exa.browser_viewer_pb.ListBrowserTabsResponse` |
| `OpenBrowserView` | U | `exa.browser_viewer_pb.OpenBrowserViewRequest` | `exa.browser_viewer_pb.OpenBrowserViewResponse` |
| `PrepareBrowserView` | U | `exa.browser_viewer_pb.PrepareBrowserViewRequest` | `exa.browser_viewer_pb.PrepareBrowserViewResponse` |
| `ReadBrowserFrame` | U | `exa.browser_viewer_pb.ReadBrowserFrameRequest` | `exa.browser_viewer_pb.ReadBrowserFrameResponse` |
| `ReleaseBrowserControl` | U | `exa.browser_viewer_pb.ReleaseBrowserControlRequest` | `exa.browser_viewer_pb.ReleaseBrowserControlResponse` |
| `RenewBrowserView` | U | `exa.browser_viewer_pb.RenewBrowserViewRequest` | `exa.browser_viewer_pb.RenewBrowserViewResponse` |
| `TakeBrowserControl` | U | `exa.browser_viewer_pb.TakeBrowserControlRequest` | `exa.browser_viewer_pb.TakeBrowserControlResponse` |

### `exa.cascade_plugins_pb.CascadePluginsService` (3)

`third_party/jetski/cascade_plugins_pb/cascade_plugins.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `GetAvailableCascadePlugins` | U | `exa.cascade_plugins_pb.GetAvailableCascadePluginsRequest` | `exa.cascade_plugins_pb.GetAvailableCascadePluginsResponse` |
| `GetCascadePluginById` | U | `exa.cascade_plugins_pb.GetCascadePluginByIdRequest` | `exa.cascade_plugins_pb.GetCascadePluginByIdResponse` |
| `InstallCascadePlugin` | U | `exa.cascade_plugins_pb.InstallCascadePluginRequest` | `exa.cascade_plugins_pb.InstallCascadePluginResponse` |

### `exa.chat_client_server_pb.ChatClientServerService` (1)

`third_party/jetski/chat_client_server_pb/chat_client_server.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `StartChatClientRequestStream` | S | `exa.chat_client_server_pb.StartChatClientRequestStreamRequest` | `exa.chat_client_server_pb.ChatClientRequest` |

### `exa.computer_viewer_pb.ComputerViewerService` (5)

`third_party/jetski/language_server/computerviewerpb/computer_viewer_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CloseView` | U | `exa.computer_viewer_pb.CloseViewRequest` | `exa.computer_viewer_pb.CloseViewResponse` |
| `ListDesktops` | U | `exa.computer_viewer_pb.ListDesktopsRequest` | `exa.computer_viewer_pb.ListDesktopsResponse` |
| `OpenView` | U | `exa.computer_viewer_pb.OpenViewRequest` | `exa.computer_viewer_pb.OpenViewResponse` |
| `RenewView` | U | `exa.computer_viewer_pb.RenewViewRequest` | `exa.computer_viewer_pb.RenewViewResponse` |
| `WatchView` | S | `exa.computer_viewer_pb.WatchViewRequest` | `exa.computer_viewer_pb.WatchViewResponse` |

### `exa.dev_pb.DevService` (1)

`third_party/jetski/dev_pb/dev.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `Dev` | U | `exa.dev_pb.DevRequest` | `exa.dev_pb.DevResponse` |

### `exa.host_bridge_pb.HostBridgeService` (3)

`third_party/jetski/host_bridge_pb/host_bridge.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `ApplyUpdate` | U | `exa.host_bridge_pb.ApplyUpdateRequest` | `exa.host_bridge_pb.ApplyUpdateResponse` |
| `GetOAuthToken` | U | `exa.host_bridge_pb.GetOAuthTokenRequest` | `exa.host_bridge_pb.GetOAuthTokenResponse` |
| `GetUpdateStatus` | U | `exa.host_bridge_pb.GetUpdateStatusRequest` | `exa.host_bridge_pb.GetUpdateStatusResponse` |

### `exa.index_pb.IndexManagementService` (19)

`third_party/jetski/index_pb/index.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `AddIndex` | U | `exa.index_pb.AddIndexRequest` | `exa.index_pb.AddIndexResponse` |
| `AddRepository` | U | `exa.index_pb.AddRepositoryRequest` | `exa.index_pb.AddRepositoryResponse` |
| `CancelIndexing` | U | `exa.index_pb.CancelIndexingRequest` | `exa.index_pb.CancelIndexingResponse` |
| `DeleteIndex` | U | `exa.index_pb.DeleteIndexRequest` | `exa.index_pb.DeleteIndexResponse` |
| `DeleteRepository` | U | `exa.index_pb.DeleteRepositoryRequest` | `exa.index_pb.DeleteRepositoryResponse` |
| `DisableIndexing` | U | `exa.index_pb.DisableIndexingRequest` | `exa.index_pb.DisableIndexingResponse` |
| `EditRepository` | U | `exa.index_pb.EditRepositoryRequest` | `exa.index_pb.EditRepositoryResponse` |
| `EnableIndexing` | U | `exa.index_pb.EnableIndexingRequest` | `exa.index_pb.EnableIndexingResponse` |
| `GetConnectionsDebugInfo` | U | `exa.index_pb.GetConnectionsDebugInfoRequest` | `exa.index_pb.GetConnectionsDebugInfoResponse` |
| `GetDatabaseStats` | U | `exa.index_pb.GetDatabaseStatsRequest` | `exa.index_pb.GetDatabaseStatsResponse` |
| `GetIndex` | U | `exa.index_pb.GetIndexRequest` | `exa.index_pb.GetIndexResponse` |
| `GetIndexConfig` | U | `exa.index_pb.GetIndexConfigRequest` | `exa.index_pb.GetIndexConfigResponse` |
| `GetIndexes` | U | `exa.index_pb.GetIndexesRequest` | `exa.index_pb.GetIndexesResponse` |
| `GetNumberConnections` | U | `exa.index_pb.GetNumberConnectionsRequest` | `exa.index_pb.GetNumberConnectionsResponse` |
| `GetRemoteIndexStats` | U | `exa.index_pb.GetRemoteIndexStatsRequest` | `exa.index_pb.GetRemoteIndexStatsResponse` |
| `GetRepositories` | U | `exa.index_pb.GetRepositoriesRequest` | `exa.index_pb.GetRepositoriesResponse` |
| `PruneDatabase` | U | `exa.index_pb.PruneDatabaseRequest` | `exa.index_pb.PruneDatabaseResponse` |
| `RetryIndexing` | U | `exa.index_pb.RetryIndexingRequest` | `exa.index_pb.RetryIndexingResponse` |
| `SetIndexConfig` | U | `exa.index_pb.SetIndexConfigRequest` | `exa.index_pb.SetIndexConfigResponse` |

### `exa.index_pb.IndexService` (4)

`third_party/jetski/index_pb/index.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `GetEmbeddingsForCodeContextItems` | U | `exa.index_pb.GetEmbeddingsForCodeContextItemsRequest` | `exa.index_pb.GetEmbeddingsForCodeContextItemsResponse` |
| `GetIndexedRepositories` | U | `exa.index_pb.GetIndexedRepositoriesRequest` | `exa.index_pb.GetIndexedRepositoriesResponse` |
| `GetMatchingFilePaths` | U | `exa.index_pb.GetMatchingFilePathsRequest` | `exa.index_pb.GetMatchingFilePathsResponse` |
| `GetNearestCCIsFromEmbedding` | U | `exa.index_pb.GetNearestCCIsFromEmbeddingRequest` | `exa.index_pb.GetNearestCCIsFromEmbeddingResponse` |

### `exa.opensearch_clients_pb.CodeIndexService` (4)

`third_party/jetski/opensearch_clients_pb/opensearch_clients.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `GraphSearch` | U | `exa.opensearch_clients_pb.GraphSearchRequest` | `exa.opensearch_clients_pb.GraphSearchResponse` |
| `HybridSearch` | U | `exa.opensearch_clients_pb.HybridSearchRequest` | `exa.opensearch_clients_pb.HybridSearchResponse` |
| `OpenSearchAddRepository` | U | `exa.opensearch_clients_pb.OpenSearchAddRepositoryRequest` | `exa.opensearch_clients_pb.OpenSearchAddRepositoryResponse` |
| `OpenSearchGetIndex` | U | `exa.opensearch_clients_pb.OpenSearchGetIndexRequest` | `exa.opensearch_clients_pb.OpenSearchGetIndexResponse` |

### `exa.opensearch_clients_pb.KnowledgeBaseService` (20)

`third_party/jetski/opensearch_clients_pb/opensearch_clients.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `AddGithubUsers` | U | `exa.opensearch_clients_pb.AddGithubUsersRequest` | `exa.opensearch_clients_pb.AddGithubUsersResponse` |
| `AddUsers` | U | `exa.opensearch_clients_pb.AddUsersRequest` | `exa.opensearch_clients_pb.AddUsersResponse` |
| `CancelKnowledgeBaseJobs` | U | `exa.opensearch_clients_pb.CancelKnowledgeBaseJobsRequest` | `exa.opensearch_clients_pb.CancelKnowledgeBaseJobsResponse` |
| `ConnectKnowledgeBaseAccount` | U | `exa.opensearch_clients_pb.ConnectKnowledgeBaseAccountRequest` | `exa.opensearch_clients_pb.ConnectKnowledgeBaseAccountResponse` |
| `DeleteKnowledgeBaseConnection` | U | `exa.opensearch_clients_pb.DeleteKnowledgeBaseConnectionRequest` | `exa.opensearch_clients_pb.DeleteKnowledgeBaseConnectionResponse` |
| `ForwardSlackPayload` | U | `exa.opensearch_clients_pb.ForwardSlackPayloadRequest` | `exa.opensearch_clients_pb.ForwardSlackPayloadResponse` |
| `GetConnectorInternalConfig` | U | `exa.opensearch_clients_pb.GetConnectorInternalConfigRequest` | `exa.opensearch_clients_pb.GetConnectorInternalConfigResponse` |
| `GetKnowledgeBaseConnectorState` | U | `exa.opensearch_clients_pb.GetKnowledgeBaseConnectorStateRequest` | `exa.opensearch_clients_pb.GetKnowledgeBaseConnectorStateResponse` |
| `GetKnowledgeBaseItemsFromScopeItems` | U | `exa.opensearch_clients_pb.GetKnowledgeBaseItemsFromScopeItemsRequest` | `exa.opensearch_clients_pb.GetKnowledgeBaseItemsFromScopeItemsResponse` |
| `GetKnowledgeBaseJobStates` | U | `exa.opensearch_clients_pb.GetKnowledgeBaseJobStatesRequest` | `exa.opensearch_clients_pb.GetKnowledgeBaseJobStatesResponse` |
| `GetKnowledgeBaseScopeItems` | U | `exa.opensearch_clients_pb.GetKnowledgeBaseScopeItemsRequest` | `exa.opensearch_clients_pb.GetKnowledgeBaseScopeItemsResponse` |
| `GetKnowledgeBaseWebhookUrl` | U | `exa.opensearch_clients_pb.GetKnowledgeBaseWebhookUrlRequest` | `exa.opensearch_clients_pb.GetKnowledgeBaseWebhookUrlResponse` |
| `IngestGithubData` | U | `exa.opensearch_clients_pb.IngestGithubDataRequest` | `exa.opensearch_clients_pb.IngestGithubDataResponse` |
| `IngestGoogleDriveData` | U | `exa.opensearch_clients_pb.IngestGoogleDriveDataRequest` | `exa.opensearch_clients_pb.IngestGoogleDriveDataResponse` |
| `IngestJiraData` | U | `exa.opensearch_clients_pb.IngestJiraDataRequest` | `exa.opensearch_clients_pb.IngestJiraDataResponse` |
| `IngestJiraPayload` | U | `exa.opensearch_clients_pb.IngestJiraPayloadRequest` | `exa.opensearch_clients_pb.IngestJiraPayloadResponse` |
| `IngestSlackData` | U | `exa.opensearch_clients_pb.IngestSlackDataRequest` | `exa.opensearch_clients_pb.IngestSlackDataResponse` |
| `IngestSlackPayload` | U | `exa.opensearch_clients_pb.IngestSlackPayloadRequest` | `exa.opensearch_clients_pb.IngestSlackPayloadResponse` |
| `KnowledgeBaseSearch` | U | `exa.opensearch_clients_pb.KnowledgeBaseSearchRequest` | `exa.opensearch_clients_pb.KnowledgeBaseSearchResponse` |
| `UpdateConnectorConfig` | U | `exa.opensearch_clients_pb.UpdateConnectorConfigRequest` | `exa.opensearch_clients_pb.UpdateConnectorConfigResponse` |

### `exa.plugin_context_pb.ContextProviderService` (3)

`third_party/jetski/plugin_context_pb/plugin_context.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `Probe` | U | `exa.plugin_context_pb.ProbeRequest` | `exa.plugin_context_pb.ProbeResponse` |
| `ResolveUri` | U | `exa.plugin_context_pb.ResolveUriRequest` | `exa.plugin_context_pb.ResolveUriResponse` |
| `Search` | U | `exa.plugin_context_pb.SearchRequest` | `exa.plugin_context_pb.SearchResponse` |

### `exa.seat_management_pb.SeatManagementService` (96)

`third_party/jetski/seat_management_pb/seat_management.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `AcceptTermsOfService` | U | `exa.seat_management_pb.AcceptTermsOfServiceRequest` | `exa.seat_management_pb.AcceptTermsOfServiceResponse` |
| `AddExtraFlexCreditsInternal` | U | `exa.seat_management_pb.AddExtraFlexCreditsInternalRequest` | `exa.seat_management_pb.AddExtraFlexCreditsInternalResponse` |
| `AddTeamDomain` | U | `exa.seat_management_pb.AddTeamDomainRequest` | `exa.seat_management_pb.AddTeamDomainResponse` |
| `AddTeamDomainInternal` | U | `exa.seat_management_pb.AddTeamDomainInternalRequest` | `exa.seat_management_pb.AddTeamDomainInternalResponse` |
| `AddUserRole` | U | `exa.seat_management_pb.AddUserRoleRequest` | `exa.seat_management_pb.AddUserRoleResponse` |
| `BulkEditUserApprovals` | U | `exa.seat_management_pb.BulkEditUserApprovalsRequest` | `exa.seat_management_pb.BulkEditUserApprovalsResponse` |
| `BulkEditUserApprovalsInternal` | U | `exa.seat_management_pb.BulkEditUserApprovalsInternalRequest` | `exa.seat_management_pb.BulkEditUserApprovalsInternalResponse` |
| `BulkUpdateUserRoles` | U | `exa.seat_management_pb.BulkUpdateUserRolesRequest` | `exa.seat_management_pb.BulkUpdateUserRolesResponse` |
| `ConnectGithubAccount` | U | `exa.seat_management_pb.ConnectGithubAccountRequest` | `exa.seat_management_pb.ConnectGithubAccountResponse` |
| `ConnectNetlifyAccount` | U | `exa.seat_management_pb.ConnectNetlifyAccountRequest` | `exa.seat_management_pb.ConnectNetlifyAccountResponse` |
| `CreateRole` | U | `exa.seat_management_pb.CreateRoleRequest` | `exa.seat_management_pb.CreateRoleResponse` |
| `CreateTeamApiSecret` | U | `exa.seat_management_pb.CreateTeamApiSecretRequest` | `exa.seat_management_pb.CreateTeamApiSecretResponse` |
| `DeleteApiKey` | U | `exa.seat_management_pb.DeleteApiKeyRequest` | `exa.seat_management_pb.DeleteApiKeyResponse` |
| `DeleteProfilePicture` | U | `exa.seat_management_pb.DeleteProfilePictureRequest` | `exa.seat_management_pb.DeleteProfilePictureResponse` |
| `DeleteRole` | U | `exa.seat_management_pb.DeleteRoleRequest` | `exa.seat_management_pb.DeleteRoleResponse` |
| `DeleteTeam` | U | `exa.seat_management_pb.DeleteTeamRequest` | `exa.seat_management_pb.DeleteTeamResponse` |
| `DeleteTeamApiSecret` | U | `exa.seat_management_pb.DeleteTeamApiSecretRequest` | `exa.seat_management_pb.DeleteTeamApiSecretResponse` |
| `DeleteTeamDomain` | U | `exa.seat_management_pb.DeleteTeamDomainRequest` | `exa.seat_management_pb.DeleteTeamDomainResponse` |
| `DeleteTeamDomainInternal` | U | `exa.seat_management_pb.DeleteTeamDomainInternalRequest` | `exa.seat_management_pb.DeleteTeamDomainInternalResponse` |
| `DeleteUser` | U | `exa.seat_management_pb.DeleteUserRequest` | `exa.seat_management_pb.DeleteUserResponse` |
| `DeleteUserApiProviderKey` | U | `exa.seat_management_pb.DeleteUserApiProviderKeyRequest` | `exa.seat_management_pb.DeleteUserApiProviderKeyResponse` |
| `DisconnectGithubAccount` | U | `exa.seat_management_pb.DisconnectGithubAccountRequest` | `exa.seat_management_pb.DisconnectGithubAccountResponse` |
| `DisconnectNetlifyAccount` | U | `exa.seat_management_pb.DisconnectNetlifyAccountRequest` | `exa.seat_management_pb.DisconnectNetlifyAccountResponse` |
| `GetAllTeamApiSecrets` | U | `exa.seat_management_pb.GetAllTeamApiSecretsRequest` | `exa.seat_management_pb.GetAllTeamApiSecretsResponse` |
| `GetApiKeySummary` | U | `exa.seat_management_pb.GetApiKeySummaryRequest` | `exa.seat_management_pb.GetApiKeySummaryResponse` |
| `GetCascadeAnalytics` | U | `exa.seat_management_pb.GetCascadeAnalyticsRequest` | `exa.seat_management_pb.GetCascadeAnalyticsResponse` |
| `GetCurrentUser` | U | `exa.seat_management_pb.GetCurrentUserRequest` | `exa.seat_management_pb.GetCurrentUserResponse` |
| `GetGitHubAccessToken` | U | `exa.seat_management_pb.GetGitHubAccessTokenRequest` | `exa.seat_management_pb.GetGitHubAccessTokenResponse` |
| `GetGitHubAccountStatus` | U | `exa.seat_management_pb.GetGitHubAccountStatusRequest` | `exa.seat_management_pb.GetGitHubAccountStatusResponse` |
| `GetGroups` | U | `exa.seat_management_pb.GetGroupsRequest` | `exa.seat_management_pb.GetGroupsResponse` |
| `GetMucsInfo` | U | `exa.seat_management_pb.GetMucsInfoRequest` | `exa.seat_management_pb.GetMucsInfoResponse` |
| `GetNetlifyAccountStatus` | U | `exa.seat_management_pb.GetNetlifyAccountStatusRequest` | `exa.seat_management_pb.GetNetlifyAccountStatusResponse` |
| `GetOneTimeAuthToken` | U | `exa.seat_management_pb.GetOneTimeAuthTokenRequest` | `exa.seat_management_pb.GetOneTimeAuthTokenResponse` |
| `GetPlanStatus` | U | `exa.seat_management_pb.GetPlanStatusRequest` | `exa.seat_management_pb.GetPlanStatusResponse` |
| `GetPreapprovalForUser` | U | `exa.seat_management_pb.GetPreapprovalForUserRequest` | `exa.seat_management_pb.GetPreapprovalForUserResponse` |
| `GetPreapprovalMetadata` | U | `exa.seat_management_pb.GetPreapprovalMetadataRequest` | `exa.seat_management_pb.GetPreapprovalMetadataResponse` |
| `GetPreapprovals` | U | `exa.seat_management_pb.GetPreapprovalsRequest` | `exa.seat_management_pb.GetPreapprovalsResponse` |
| `GetProfileData` | U | `exa.seat_management_pb.GetProfileDataRequest` | `exa.seat_management_pb.GetProfileDataResponse` |
| `GetProfilePicturePresignedUploadUrl` | U | `exa.seat_management_pb.GetProfilePicturePresignedUploadUrlRequest` | `exa.seat_management_pb.GetProfilePicturePresignedUploadUrlResponse` |
| `GetPublicProfile` | U | `exa.seat_management_pb.GetPublicProfileRequest` | `exa.seat_management_pb.GetPublicProfileResponse` |
| `GetRoles` | U | `exa.seat_management_pb.GetRolesRequest` | `exa.seat_management_pb.GetRolesResponse` |
| `GetRolesForUser` | U | `exa.seat_management_pb.GetRolesForUserRequest` | `exa.seat_management_pb.GetRolesForUserResponse` |
| `GetSSOProvider` | U | `exa.seat_management_pb.GetSSOProviderRequest` | `exa.seat_management_pb.GetSSOProviderResponse` |
| `GetSetUserApiProviderKeys` | U | `exa.seat_management_pb.GetSetUserApiProviderKeysRequest` | `exa.seat_management_pb.GetSetUserApiProviderKeysResponse` |
| `GetTeamConfigRecord` | U | `exa.seat_management_pb.GetTeamConfigRecordRequest` | `exa.seat_management_pb.GetTeamConfigRecordResponse` |
| `GetTeamCreditEntries` | U | `exa.seat_management_pb.GetTeamCreditEntriesRequest` | `exa.seat_management_pb.GetTeamCreditEntriesResponse` |
| `GetTeamInfo` | U | `exa.seat_management_pb.GetTeamInfoRequest` | `exa.seat_management_pb.GetTeamInfoResponse` |
| `GetTeamMetadata` | U | `exa.seat_management_pb.GetTeamMetadataRequest` | `exa.seat_management_pb.GetTeamMetadataResponse` |
| `GetTeamSettings` | U | `exa.seat_management_pb.GetTeamSettingsRequest` | `exa.seat_management_pb.GetTeamSettingsResponse` |
| `GetTeamsFeatures` | U | `exa.seat_management_pb.GetTeamsFeaturesRequest` | `exa.seat_management_pb.GetTeamsFeaturesResponse` |
| `GetTeamsFeaturesInternal` | U | `exa.seat_management_pb.GetTeamsFeaturesInternalRequest` | `exa.seat_management_pb.GetTeamsFeaturesInternalResponse` |
| `GetTermsOfService` | U | `exa.seat_management_pb.GetTermsOfServiceRequest` | `exa.seat_management_pb.GetTermsOfServiceResponse` |
| `GetUserNotifications` | U | `exa.seat_management_pb.GetUserNotificationsRequest` | `exa.seat_management_pb.GetUserNotificationsResponse` |
| `GetUserStatus` | U | `exa.seat_management_pb.GetUserStatusRequest` | `exa.seat_management_pb.GetUserStatusResponse` |
| `GetUserSubscription` | U | `exa.seat_management_pb.GetUserSubscriptionRequest` | `exa.seat_management_pb.GetUserSubscriptionResponse` |
| `GetUsers` | U | `exa.seat_management_pb.GetUsersRequest` | `exa.seat_management_pb.GetUsersResponse` |
| `GetWrapped2024` | U | `exa.seat_management_pb.GetWrapped2024Request` | `exa.seat_management_pb.GetWrapped2024Response` |
| `GrantPreapproval` | U | `exa.seat_management_pb.GrantPreapprovalRequest` | `exa.seat_management_pb.GrantPreapprovalResponse` |
| `IsUsernameAvailable` | U | `exa.seat_management_pb.IsUsernameAvailableRequest` | `exa.seat_management_pb.IsUsernameAvailableResponse` |
| `IsValidReferralCode` | U | `exa.seat_management_pb.IsValidReferralCodeRequest` | `exa.seat_management_pb.IsValidReferralCodeResponse` |
| `ListTeamDomains` | U | `exa.seat_management_pb.ListTeamDomainsRequest` | `exa.seat_management_pb.ListTeamDomainsResponse` |
| `ListTeamDomainsInternal` | U | `exa.seat_management_pb.ListTeamDomainsInternalRequest` | `exa.seat_management_pb.ListTeamDomainsInternalResponse` |
| `LogOutUser` | U | `exa.seat_management_pb.LogOutUserRequest` | `exa.seat_management_pb.LogOutUserResponse` |
| `MigrateApiKey` | U | `exa.seat_management_pb.MigrateApiKeyRequest` | `exa.seat_management_pb.MigrateApiKeyResponse` |
| `ProcessReferralCode` | U | `exa.seat_management_pb.ProcessReferralCodeRequest` | `exa.seat_management_pb.ProcessReferralCodeResponse` |
| `ProfilePictureUploadComplete` | U | `exa.seat_management_pb.ProfilePictureUploadCompleteRequest` | `exa.seat_management_pb.ProfilePictureUploadCompleteResponse` |
| `RefreshTeamInviteId` | U | `exa.seat_management_pb.RefreshTeamInviteIdRequest` | `exa.seat_management_pb.RefreshTeamInviteIdResponse` |
| `RegisterGdmUser` | U | `exa.seat_management_pb.RegisterGdmUserRequest` | `exa.seat_management_pb.RegisterGdmUserResponse` |
| `RegisterUser` | U | `exa.seat_management_pb.RegisterUserRequest` | `exa.seat_management_pb.RegisterUserResponse` |
| `RejectPreapproval` | U | `exa.seat_management_pb.RejectPreapprovalRequest` | `exa.seat_management_pb.RejectPreapprovalResponse` |
| `RemoveUserFromTeam` | U | `exa.seat_management_pb.RemoveUserFromTeamRequest` | `exa.seat_management_pb.RemoveUserFromTeamResponse` |
| `RemoveUserRole` | U | `exa.seat_management_pb.RemoveUserRoleRequest` | `exa.seat_management_pb.RemoveUserRoleResponse` |
| `RequestTeamAccess` | U | `exa.seat_management_pb.RequestTeamAccessRequest` | `exa.seat_management_pb.RequestTeamAccessResponse` |
| `RevokePreapproval` | U | `exa.seat_management_pb.RevokePreapprovalRequest` | `exa.seat_management_pb.RevokePreapprovalResponse` |
| `SaveSSOProvider` | U | `exa.seat_management_pb.SaveSSOProviderRequest` | `exa.seat_management_pb.SaveSSOProviderResponse` |
| `SendEmailVerification` | U | `exa.seat_management_pb.SendEmailVerificationRequest` | `exa.seat_management_pb.SendEmailVerificationResponse` |
| `SendPhoneVerification` | U | `exa.seat_management_pb.SendPhoneVerificationRequest` | `exa.seat_management_pb.SendPhoneVerificationResponse` |
| `SetTeamsFeatures` | U | `exa.seat_management_pb.SetTeamsFeaturesRequest` | `exa.seat_management_pb.SetTeamsFeaturesResponse` |
| `SetUserApiProviderKey` | U | `exa.seat_management_pb.SetUserApiProviderKeyRequest` | `exa.seat_management_pb.SetUserApiProviderKeyResponse` |
| `UpdateCascadeWebSearchEnabled` | U | `exa.seat_management_pb.UpdateCascadeWebSearchEnabledRequest` | `exa.seat_management_pb.UpdateCascadeWebSearchEnabledResponse` |
| `UpdateInboundSource` | U | `exa.seat_management_pb.UpdateInboundSourceRequest` | `exa.seat_management_pb.UpdateInboundSourceResponse` |
| `UpdateName` | U | `exa.seat_management_pb.UpdateNameRequest` | `exa.seat_management_pb.UpdateNameResponse` |
| `UpdateOccupation` | U | `exa.seat_management_pb.UpdateOccupationRequest` | `exa.seat_management_pb.UpdateOccupationResponse` |
| `UpdateProfile` | U | `exa.seat_management_pb.UpdateProfileRequest` | `exa.seat_management_pb.UpdateProfileResponse` |
| `UpdateProfileVisibility` | U | `exa.seat_management_pb.UpdateProfileVisibilityRequest` | `exa.seat_management_pb.UpdateProfileVisibilityResponse` |
| `UpdateRole` | U | `exa.seat_management_pb.UpdateRoleRequest` | `exa.seat_management_pb.UpdateRoleResponse` |
| `UpdateTeamApiSecret` | U | `exa.seat_management_pb.UpdateTeamApiSecretRequest` | `exa.seat_management_pb.UpdateTeamApiSecretResponse` |
| `UpdateTeamConfig` | U | `exa.seat_management_pb.UpdateTeamConfigRequest` | `exa.seat_management_pb.UpdateTeamConfigResponse` |
| `UpdateTeamConfigExternal` | U | `exa.seat_management_pb.UpdateTeamConfigExternalRequest` | `exa.seat_management_pb.UpdateTeamConfigExternalResponse` |
| `UpdateTeamsFeaturesInternal` | U | `exa.seat_management_pb.UpdateTeamsFeaturesInternalRequest` | `exa.seat_management_pb.UpdateTeamsFeaturesInternalResponse` |
| `UpdateUserAccountSettings` | U | `exa.seat_management_pb.UpdateUserAccountSettingsRequest` | `exa.seat_management_pb.UpdateUserAccountSettingsResponse` |
| `UpdateUserFeaturesInternal` | U | `exa.seat_management_pb.UpdateUserFeaturesInternalRequest` | `exa.seat_management_pb.UpdateUserFeaturesInternalResponse` |
| `UpdateUserRoles` | U | `exa.seat_management_pb.UpdateUserRolesRequest` | `exa.seat_management_pb.UpdateUserRolesResponse` |
| `UpdateUsername` | U | `exa.seat_management_pb.UpdateUsernameRequest` | `exa.seat_management_pb.UpdateUsernameResponse` |
| `UserSSOLoginRedirect` | U | `exa.seat_management_pb.UserSSOLoginRedirectRequest` | `exa.seat_management_pb.UserSSOLoginRedirectResponse` |
| `VerifyTeamDomain` | U | `exa.seat_management_pb.VerifyTeamDomainRequest` | `exa.seat_management_pb.VerifyTeamDomainResponse` |

### `genai.InteractionService` (3)

`learning/genai/api/interactions/proto/interaction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CreateInteraction` | U | `genai.CreateInteractionEvent` | `genai.Interaction` |
| `CreateInteractionBidiStream` | B | `genai.ClientEventBatch` | `genai.ServerEventBatch` |
| `CreateInteractionStream` | S | `genai.CreateInteractionEvent` | `genai.ServerEventBatch` |

### `google.cloud.aiplatform.master.PredictionService` (34)

`google/cloud/aiplatform/master/prediction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `AsyncGenerateContent` | U | `google.cloud.aiplatform.master.AsyncGenerateContentRequest` | `google.longrunning.Operation` |
| `BatchEmbedContents` | U | `google.cloud.aiplatform.master.BatchEmbedContentsRequest` | `google.cloud.aiplatform.master.BatchEmbedContentsResponse` |
| `ChatCompletions` | S | `google.cloud.aiplatform.master.ChatCompletionsRequest` | `google.api.HttpBody` |
| `CompleteCode` | U | `google.cloud.aiplatform.master.CompleteCodeRequest` | `google.cloud.aiplatform.master.CompleteCodeResponse` |
| `CountTokens` | U | `google.cloud.aiplatform.master.CountTokensRequest` | `google.cloud.aiplatform.master.CountTokensResponse` |
| `DeleteResponse` | U | `google.cloud.aiplatform.master.DeleteResponseRequest` | `google.api.HttpBody` |
| `DetectContent` | U | `google.cloud.aiplatform.master.DetectContentRequest` | `google.cloud.aiplatform.master.DetectContentResponse` |
| `DirectPredict` | U | `google.cloud.aiplatform.master.DirectPredictRequest` | `google.cloud.aiplatform.master.DirectPredictResponse` |
| `DirectRawPredict` | U | `google.cloud.aiplatform.master.DirectRawPredictRequest` | `google.cloud.aiplatform.master.DirectRawPredictResponse` |
| `EmbedContent` | U | `google.cloud.aiplatform.master.EmbedContentRequest` | `google.cloud.aiplatform.master.EmbedContentResponse` |
| `Explain` | U | `google.cloud.aiplatform.master.ExplainRequest` | `google.cloud.aiplatform.master.ExplainResponse` |
| `FetchPredictOperation` | U | `google.cloud.aiplatform.master.FetchPredictOperationRequest` | `google.longrunning.Operation` |
| `GenerateContent` | U | `google.cloud.aiplatform.master.GenerateContentRequest` | `google.cloud.aiplatform.master.GenerateContentResponse` |
| `GetMaasModel` | U | `google.cloud.aiplatform.master.GetMaasModelRequest` | `google.api.HttpBody` |
| `GetResponse` | U | `google.cloud.aiplatform.master.GetResponseRequest` | `google.api.HttpBody` |
| `Invoke` | S | `google.cloud.aiplatform.master.InvokeRequest` | `google.api.HttpBody` |
| `InvokeApi` | S | `google.cloud.aiplatform.master.InvokeApiRequest` | `google.api.HttpBody` |
| `ListMaasModels` | U | `google.cloud.aiplatform.master.ListMaasModelsRequest` | `google.api.HttpBody` |
| `Predict` | U | `google.cloud.aiplatform.master.PredictRequest` | `google.cloud.aiplatform.master.PredictResponse` |
| `PredictLongRunning` | U | `google.cloud.aiplatform.master.PredictLongRunningRequest` | `google.longrunning.Operation` |
| `RawPredict` | U | `google.cloud.aiplatform.master.RawPredictRequest` | `google.api.HttpBody` |
| `RawPredictLongRunning` | U | `google.cloud.aiplatform.master.RawPredictLongRunningRequest` | `google.longrunning.Operation` |
| `ServerStreamingPredict` | S | `google.cloud.aiplatform.master.StreamingPredictRequest` | `google.cloud.aiplatform.master.StreamingPredictResponse` |
| `SpeechStreamingRecognize` | B | `google.cloud.aiplatform.master.SpeechStreamingRecognizeRequest` | `google.cloud.aiplatform.master.SpeechStreamingRecognizeResponse` |
| `StreamAsyncGenerateContent` | S | `google.cloud.aiplatform.master.StreamAsyncGenerateContentRequest` | `google.cloud.aiplatform.master.AsyncGenerateContentResponse` |
| `StreamDirectPredict` | B | `google.cloud.aiplatform.master.StreamDirectPredictRequest` | `google.cloud.aiplatform.master.StreamDirectPredictResponse` |
| `StreamDirectRawPredict` | B | `google.cloud.aiplatform.master.StreamDirectRawPredictRequest` | `google.cloud.aiplatform.master.StreamDirectRawPredictResponse` |
| `StreamGenerateContent` | S | `google.cloud.aiplatform.master.GenerateContentRequest` | `google.cloud.aiplatform.master.GenerateContentResponse` |
| `StreamInvoke` | B | `google.cloud.aiplatform.master.StreamInvokeRequest` | `google.cloud.aiplatform.master.StreamInvokeResponse` |
| `StreamPublisherInvoke` | B | `google.cloud.aiplatform.master.StreamPublisherInvokeRequest` | `google.api.HttpBody` |
| `StreamRawPredict` | S | `google.cloud.aiplatform.master.StreamRawPredictRequest` | `google.api.HttpBody` |
| `StreamingPredict` | B | `google.cloud.aiplatform.master.StreamingPredictRequest` | `google.cloud.aiplatform.master.StreamingPredictResponse` |
| `StreamingRawPredict` | B | `google.cloud.aiplatform.master.StreamingRawPredictRequest` | `google.cloud.aiplatform.master.StreamingRawPredictResponse` |
| `TestGrpcPredict` | U | `google.cloud.aiplatform.master.TestGrpcPredictRequest` | `google.cloud.aiplatform.master.TestGrpcPredictResponse` |

### `google.cloud.aiplatform.v1beta1.AgentService` (6)

`google/cloud/aiplatform/v1beta1/agent_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CreateAgent` | U | `google.cloud.aiplatform.v1beta1.CreateAgentRequest` | `google.longrunning.Operation` |
| `DeleteAgent` | U | `google.cloud.aiplatform.v1beta1.DeleteAgentRequest` | `google.longrunning.Operation` |
| `GetAgent` | U | `google.cloud.aiplatform.v1beta1.GetAgentRequest` | `google.cloud.aiplatform.v1beta1.Agent` |
| `ListAgents` | U | `google.cloud.aiplatform.v1beta1.ListAgentsRequest` | `google.cloud.aiplatform.v1beta1.ListAgentsResponse` |
| `SearchAgents` | U | `google.cloud.aiplatform.v1beta1.SearchAgentsRequest` | `google.cloud.aiplatform.v1beta1.SearchAgentsResponse` |
| `UpdateAgent` | U | `google.cloud.aiplatform.v1beta1.UpdateAgentRequest` | `google.longrunning.Operation` |

### `google.cloud.aiplatform.v1beta1.PredictionService` (27)

`google/cloud/aiplatform/v1beta1/prediction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `BatchEmbedContents` | U | `google.cloud.aiplatform.v1beta1.BatchEmbedContentsRequest` | `google.cloud.aiplatform.v1beta1.BatchEmbedContentsResponse` |
| `ChatCompletions` | S | `google.cloud.aiplatform.v1beta1.ChatCompletionsRequest` | `google.api.HttpBody` |
| `CountTokens` | U | `google.cloud.aiplatform.v1beta1.CountTokensRequest` | `google.cloud.aiplatform.v1beta1.CountTokensResponse` |
| `DeleteResponse` | U | `google.cloud.aiplatform.v1beta1.DeleteResponseRequest` | `google.api.HttpBody` |
| `DetectContent` | U | `google.cloud.aiplatform.v1beta1.DetectContentRequest` | `google.cloud.aiplatform.v1beta1.DetectContentResponse` |
| `DirectPredict` | U | `google.cloud.aiplatform.v1beta1.DirectPredictRequest` | `google.cloud.aiplatform.v1beta1.DirectPredictResponse` |
| `DirectRawPredict` | U | `google.cloud.aiplatform.v1beta1.DirectRawPredictRequest` | `google.cloud.aiplatform.v1beta1.DirectRawPredictResponse` |
| `EmbedContent` | U | `google.cloud.aiplatform.v1beta1.EmbedContentRequest` | `google.cloud.aiplatform.v1beta1.EmbedContentResponse` |
| `Explain` | U | `google.cloud.aiplatform.v1beta1.ExplainRequest` | `google.cloud.aiplatform.v1beta1.ExplainResponse` |
| `FetchPredictOperation` | U | `google.cloud.aiplatform.v1beta1.FetchPredictOperationRequest` | `google.longrunning.Operation` |
| `GenerateContent` | U | `google.cloud.aiplatform.v1beta1.GenerateContentRequest` | `google.cloud.aiplatform.v1beta1.GenerateContentResponse` |
| `GetMaasModel` | U | `google.cloud.aiplatform.v1beta1.GetMaasModelRequest` | `google.api.HttpBody` |
| `GetResponse` | U | `google.cloud.aiplatform.v1beta1.GetResponseRequest` | `google.api.HttpBody` |
| `Invoke` | S | `google.cloud.aiplatform.v1beta1.InvokeRequest` | `google.api.HttpBody` |
| `InvokeApi` | S | `google.cloud.aiplatform.v1beta1.InvokeApiRequest` | `google.api.HttpBody` |
| `ListMaasModels` | U | `google.cloud.aiplatform.v1beta1.ListMaasModelsRequest` | `google.api.HttpBody` |
| `Predict` | U | `google.cloud.aiplatform.v1beta1.PredictRequest` | `google.cloud.aiplatform.v1beta1.PredictResponse` |
| `PredictLongRunning` | U | `google.cloud.aiplatform.v1beta1.PredictLongRunningRequest` | `google.longrunning.Operation` |
| `RawPredict` | U | `google.cloud.aiplatform.v1beta1.RawPredictRequest` | `google.api.HttpBody` |
| `ServerStreamingPredict` | S | `google.cloud.aiplatform.v1beta1.StreamingPredictRequest` | `google.cloud.aiplatform.v1beta1.StreamingPredictResponse` |
| `StreamDirectPredict` | B | `google.cloud.aiplatform.v1beta1.StreamDirectPredictRequest` | `google.cloud.aiplatform.v1beta1.StreamDirectPredictResponse` |
| `StreamDirectRawPredict` | B | `google.cloud.aiplatform.v1beta1.StreamDirectRawPredictRequest` | `google.cloud.aiplatform.v1beta1.StreamDirectRawPredictResponse` |
| `StreamGenerateContent` | S | `google.cloud.aiplatform.v1beta1.GenerateContentRequest` | `google.cloud.aiplatform.v1beta1.GenerateContentResponse` |
| `StreamPublisherInvoke` | B | `google.cloud.aiplatform.v1beta1.StreamPublisherInvokeRequest` | `google.api.HttpBody` |
| `StreamRawPredict` | S | `google.cloud.aiplatform.v1beta1.StreamRawPredictRequest` | `google.api.HttpBody` |
| `StreamingPredict` | B | `google.cloud.aiplatform.v1beta1.StreamingPredictRequest` | `google.cloud.aiplatform.v1beta1.StreamingPredictResponse` |
| `StreamingRawPredict` | B | `google.cloud.aiplatform.v1beta1.StreamingRawPredictRequest` | `google.cloud.aiplatform.v1beta1.StreamingRawPredictResponse` |

### `google.cloud.aiplatform.v1beta1.TaskService` (24)

`google/cloud/aiplatform/v1beta1/task_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `AcquireEnvironmentControl` | U | `google.cloud.aiplatform.v1beta1.AcquireEnvironmentControlRequest` | `google.cloud.aiplatform.v1beta1.EnvironmentControl` |
| `CallMcpTool` | U | `google.cloud.aiplatform.v1beta1.CallMcpToolRequest` | `google.cloud.aiplatform.v1beta1.CallMcpToolResponse` |
| `CancelTask` | U | `google.cloud.aiplatform.v1beta1.CancelTaskRequest` | `google.cloud.aiplatform.v1beta1.Task` |
| `CancelTaskLro` | U | `google.cloud.aiplatform.v1beta1.CancelTaskRequest` | `google.longrunning.Operation` |
| `CreateTask` | U | `google.cloud.aiplatform.v1beta1.CreateTaskRequest` | `google.cloud.aiplatform.v1beta1.Task` |
| `CreateTaskBidiStream` | B | `google.cloud.aiplatform.v1beta1.TaskClientEventBatch` | `google.cloud.aiplatform.v1beta1.TaskServerEventBatch` |
| `DeleteTask` | U | `google.cloud.aiplatform.v1beta1.DeleteTaskRequest` | `google.longrunning.Operation` |
| `DeleteTaskArtifact` | U | `google.cloud.aiplatform.v1beta1.DeleteTaskArtifactRequest` | `google.cloud.aiplatform.v1beta1.DeleteTaskArtifactResponse` |
| `DownloadTaskArtifact` | S | `google.cloud.aiplatform.v1beta1.DownloadTaskArtifactRequest` | `google.api.HttpBody` |
| `FetchEnvironmentIceConfig` | U | `google.cloud.aiplatform.v1beta1.FetchEnvironmentIceConfigRequest` | `google.cloud.aiplatform.v1beta1.FetchEnvironmentIceConfigResponse` |
| `GetTask` | U | `google.cloud.aiplatform.v1beta1.GetTaskRequest` | `google.cloud.aiplatform.v1beta1.Task` |
| `ListTaskArtifacts` | U | `google.cloud.aiplatform.v1beta1.ListTaskArtifactsRequest` | `google.cloud.aiplatform.v1beta1.ListTaskArtifactsResponse` |
| `ListTaskEvents` | U | `google.cloud.aiplatform.v1beta1.ListTaskEventsRequest` | `google.cloud.aiplatform.v1beta1.ListTaskEventsResponse` |
| `ListTasks` | U | `google.cloud.aiplatform.v1beta1.ListTasksRequest` | `google.cloud.aiplatform.v1beta1.ListTasksResponse` |
| `ReadMcpAppResource` | U | `google.cloud.aiplatform.v1beta1.ReadMcpAppResourceRequest` | `google.cloud.aiplatform.v1beta1.ReadMcpAppResourceResponse` |
| `ReleaseEnvironmentControl` | U | `google.cloud.aiplatform.v1beta1.ReleaseEnvironmentControlRequest` | `google.cloud.aiplatform.v1beta1.EnvironmentControl` |
| `ResumeTask` | U | `google.cloud.aiplatform.v1beta1.ResumeTaskRequest` | `google.cloud.aiplatform.v1beta1.Task` |
| `SendEnvironmentIceCandidates` | U | `google.cloud.aiplatform.v1beta1.SendEnvironmentIceCandidatesRequest` | `google.cloud.aiplatform.v1beta1.SendEnvironmentIceCandidatesResponse` |
| `SendEnvironmentSdpOffer` | U | `google.cloud.aiplatform.v1beta1.SendEnvironmentSdpOfferRequest` | `google.cloud.aiplatform.v1beta1.SendEnvironmentSdpOfferResponse` |
| `SteerTask` | U | `google.cloud.aiplatform.v1beta1.SteerTaskRequest` | `google.cloud.aiplatform.v1beta1.SteerTaskResponse` |
| `StreamTask` | S | `google.cloud.aiplatform.v1beta1.StreamTaskRequest` | `google.cloud.aiplatform.v1beta1.TaskServerEventBatch` |
| `SuspendTask` | U | `google.cloud.aiplatform.v1beta1.SuspendTaskRequest` | `google.longrunning.Operation` |
| `UpdateTask` | U | `google.cloud.aiplatform.v1beta1.UpdateTaskRequest` | `google.cloud.aiplatform.v1beta1.Task` |
| `UploadTaskArtifact` | C | `google.cloud.aiplatform.v1beta1.UploadTaskArtifactRequest` | `google.cloud.aiplatform.v1beta1.TaskArtifactFile` |

### `google.cloud.businessaicode.v1beta.ManagementService` (6)

`google/cloud/businessaicode/v1beta/management_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `FetchConfig` | U | `google.cloud.businessaicode.v1beta.FetchConfigRequest` | `google.cloud.businessaicode.v1beta.FetchConfigResponse` |
| `FetchDefaultConfig` | U | `google.cloud.businessaicode.v1beta.FetchDefaultConfigRequest` | `google.cloud.businessaicode.v1beta.FetchDefaultConfigResponse` |
| `FetchExperiences` | U | `google.cloud.businessaicode.v1beta.FetchExperiencesRequest` | `google.cloud.businessaicode.v1beta.FetchExperiencesResponse` |
| `FetchLicenseLocations` | U | `google.cloud.businessaicode.v1beta.FetchLicenseLocationsRequest` | `google.cloud.businessaicode.v1beta.FetchLicenseLocationsResponse` |
| `FetchLicenses` | U | `google.cloud.businessaicode.v1beta.FetchLicensesRequest` | `google.cloud.businessaicode.v1beta.FetchLicensesResponse` |
| `SelfAssignLicense` | U | `google.cloud.businessaicode.v1beta.SelfAssignLicenseRequest` | `google.cloud.businessaicode.v1beta.SelfAssignLicenseResponse` |

### `google.cloud.businessaicode.v1beta.PredictionService` (3)

`google/cloud/businessaicode/v1beta/prediction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `FetchQuotaStatus` | U | `google.cloud.businessaicode.v1beta.FetchQuotaStatusRequest` | `google.cloud.businessaicode.v1beta.FetchQuotaStatusResponse` |
| `GenerateContent` | U | `google.cloud.businessaicode.v1beta.GenerateContentRequest` | `google.cloud.businessaicode.v1beta.GenerateContentResponse` |
| `StreamGenerateContent` | S | `google.cloud.businessaicode.v1beta.GenerateContentRequest` | `google.cloud.businessaicode.v1beta.GenerateContentResponse` |

### `google.cloud.businessaicode.v1beta.TelemetryService` (1)

`google/cloud/businessaicode/v1beta/telemetry_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `SendTelemetry` | U | `google.cloud.businessaicode.v1beta.SendTelemetryRequest` | `google.cloud.businessaicode.v1beta.SendTelemetryResponse` |

### `google.cloud.businessaicode.v1main.PredictionService` (3)

`google/cloud/businessaicode/v1main/prediction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `FetchQuotaStatus` | U | `google.cloud.businessaicode.v1main.FetchQuotaStatusRequest` | `google.cloud.businessaicode.v1main.FetchQuotaStatusResponse` |
| `GenerateContent` | U | `google.cloud.businessaicode.v1main.GenerateContentRequest` | `google.cloud.businessaicode.v1main.GenerateContentResponse` |
| `StreamGenerateContent` | S | `google.cloud.businessaicode.v1main.GenerateContentRequest` | `google.cloud.businessaicode.v1main.GenerateContentResponse` |

### `google.cloud.speech.v1p1beta1.Speech` (3)

`google/cloud/speech/v1p1beta1/cloud_speech.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `LongRunningRecognize` | U | `google.cloud.speech.v1p1beta1.LongRunningRecognizeRequest` | `google.longrunning.Operation` |
| `Recognize` | U | `google.cloud.speech.v1p1beta1.RecognizeRequest` | `google.cloud.speech.v1p1beta1.RecognizeResponse` |
| `StreamingRecognize` | B | `google.cloud.speech.v1p1beta1.StreamingRecognizeRequest` | `google.cloud.speech.v1p1beta1.StreamingRecognizeResponse` |

### `google.gca.aicode.v1main.JetskiRemoteAgentProxyService` (209)

`google/gca/aicode/v1main/remote_agent_proxy.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `AckAgentCoordinationMention` | U | `google.gca.aicode.v1main.AckAgentCoordinationMentionRequest` | `google.gca.aicode.v1main.AckAgentCoordinationMentionResponse` |
| `AddPermissionGrants` | U | `google.gca.aicode.v1main.AddPermissionGrantsRequest` | `google.gca.aicode.v1main.AddPermissionGrantsResponse` |
| `AppendAgentCoordinationMessage` | U | `google.gca.aicode.v1main.AppendAgentCoordinationMessageRequest` | `google.gca.aicode.v1main.AppendAgentCoordinationMessageResponse` |
| `AppendAgentRemoteSessionMessage` | U | `google.gca.aicode.v1main.AppendAgentRemoteSessionMessageRequest` | `google.gca.aicode.v1main.AppendAgentRemoteSessionMessageResponse` |
| `AskSideQuestion` | U | `google.gca.aicode.v1main.AskSideQuestionRequest` | `google.gca.aicode.v1main.AskSideQuestionResponse` |
| `CallMcpAppTool` | U | `google.gca.aicode.v1main.CallMcpAppToolRequest` | `google.gca.aicode.v1main.CallMcpAppToolResponse` |
| `CancelAgentRemoteSessionMessage` | U | `google.gca.aicode.v1main.CancelAgentRemoteSessionMessageRequest` | `google.gca.aicode.v1main.CancelAgentRemoteSessionMessageResponse` |
| `CancelAgentTurn` | U | `google.gca.aicode.v1main.CancelAgentTurnRequest` | `google.gca.aicode.v1main.CancelAgentTurnResponse` |
| `CancelCascade` | U | `google.gca.aicode.v1main.CancelCascadeRequest` | `google.gca.aicode.v1main.CancelCascadeResponse` |
| `ClaimAgentOutboundDeliveries` | U | `google.gca.aicode.v1main.ClaimAgentOutboundDeliveriesRequest` | `google.gca.aicode.v1main.ClaimAgentOutboundDeliveriesResponse` |
| `ClaimWatcherLease` | U | `google.gca.aicode.v1main.ClaimWatcherLeaseRequest` | `google.gca.aicode.v1main.ClaimWatcherLeaseResponse` |
| `CloseTerminal` | U | `google.gca.aicode.v1main.CloseTerminalRequest` | `google.gca.aicode.v1main.CloseTerminalResponse` |
| `CompleteDeploymentImport` | U | `google.gca.aicode.v1main.CompleteDeploymentImportRequest` | `google.gca.aicode.v1main.CompleteDeploymentImportResponse` |
| `ConnectSandboxWebRtc` | U | `google.gca.aicode.v1main.ConnectSandboxWebRtcRequest` | `google.gca.aicode.v1main.ConnectSandboxWebRtcResponse` |
| `CreateAgent` | U | `google.gca.aicode.v1main.CreateAgentRequest` | `google.gca.aicode.v1main.CreateAgentResponse` |
| `CreateAgentFeedView` | U | `google.gca.aicode.v1main.CreateAgentFeedViewRequest` | `google.gca.aicode.v1main.CreateAgentFeedViewResponse` |
| `CreateAgentRemoteSession` | U | `google.gca.aicode.v1main.CreateAgentRemoteSessionRequest` | `google.gca.aicode.v1main.CreateAgentRemoteSessionResponse` |
| `CreateProject` | U | `google.gca.aicode.v1main.CreateProjectRequest` | `google.gca.aicode.v1main.CreateProjectResponse` |
| `CreateSandboxWebPreview` | U | `google.gca.aicode.v1main.CreateSandboxWebPreviewRequest` | `google.gca.aicode.v1main.CreateSandboxWebPreviewResponse` |
| `CreateTerminal` | U | `google.gca.aicode.v1main.CreateTerminalRequest` | `google.gca.aicode.v1main.CreateTerminalResponse` |
| `CreateTrigger` | U | `google.gca.aicode.v1main.CreateTriggerRequest` | `google.gca.aicode.v1main.CreateTriggerResponse` |
| `CreateUserPlugin` | U | `google.gca.aicode.v1main.CreateUserPluginRequest` | `google.gca.aicode.v1main.UserPlugin` |
| `CreateWorkspace` | U | `google.gca.aicode.v1main.CreateWorkspaceRequest` | `google.gca.aicode.v1main.CreateWorkspaceResponse` |
| `DeleteAgent` | U | `google.gca.aicode.v1main.DeleteAgentRequest` | `google.gca.aicode.v1main.DeleteAgentResponse` |
| `DeleteAgentFeedView` | U | `google.gca.aicode.v1main.DeleteAgentFeedViewRequest` | `google.gca.aicode.v1main.DeleteAgentFeedViewResponse` |
| `DeleteAgentMessage` | U | `google.gca.aicode.v1main.DeleteAgentMessageRequest` | `google.gca.aicode.v1main.DeleteAgentMessageResponse` |
| `DeleteAllUserData` | U | `google.gca.aicode.v1main.DeleteAllUserDataRequest` | `google.gca.aicode.v1main.DeleteAllUserDataResponse` |
| `DeleteConversation` | U | `google.gca.aicode.v1main.DeleteConversationRequest` | `google.gca.aicode.v1main.DeleteConversationResponse` |
| `DeleteProject` | U | `google.gca.aicode.v1main.DeleteProjectRequest` | `google.gca.aicode.v1main.DeleteProjectResponse` |
| `DeleteRemoteControlCache` | U | `google.gca.aicode.v1main.DeleteRemoteControlCacheRequest` | `google.gca.aicode.v1main.DeleteRemoteControlCacheResponse` |
| `DeleteSkill` | U | `google.gca.aicode.v1main.DeleteSkillRequest` | `google.gca.aicode.v1main.DeleteSkillResponse` |
| `DeleteTrigger` | U | `google.gca.aicode.v1main.DeleteTriggerRequest` | `google.gca.aicode.v1main.DeleteTriggerResponse` |
| `DeleteUserCredential` | U | `google.gca.aicode.v1main.DeleteUserCredentialRequest` | `google.gca.aicode.v1main.DeleteUserCredentialResponse` |
| `DeleteUserPlugin` | U | `google.gca.aicode.v1main.DeleteUserPluginRequest` | `google.gca.aicode.v1main.DeleteUserPluginResponse` |
| `DeleteVoiceTrajectories` | U | `google.gca.aicode.v1main.DeleteVoiceTrajectoriesRequest` | `google.gca.aicode.v1main.DeleteVoiceTrajectoriesResponse` |
| `DeliverAgentEvent` | U | `google.gca.aicode.v1main.DeliverAgentEventRequest` | `google.gca.aicode.v1main.DeliverAgentEventResponse` |
| `DeliverPendingAgentRemoteSessionMessages` | U | `google.gca.aicode.v1main.DeliverPendingAgentRemoteSessionMessagesRequest` | `google.gca.aicode.v1main.DeliverPendingAgentRemoteSessionMessagesResponse` |
| `DeliverPendingEvents` | U | `google.gca.aicode.v1main.DeliverPendingEventsRequest` | `google.gca.aicode.v1main.DeliverPendingEventsResponse` |
| `DisableAgent` | U | `google.gca.aicode.v1main.DisableAgentRequest` | `google.gca.aicode.v1main.DisableAgentResponse` |
| `DisconnectPlugin` | U | `google.gca.aicode.v1main.DisconnectPluginRequest` | `google.gca.aicode.v1main.DisconnectPluginResponse` |
| `EliminateBattleModeArm` | U | `google.gca.aicode.v1main.EliminateBattleModeArmRequest` | `google.gca.aicode.v1main.EliminateBattleModeArmResponse` |
| `EnableAgent` | U | `google.gca.aicode.v1main.EnableAgentRequest` | `google.gca.aicode.v1main.EnableAgentResponse` |
| `EndBattleMode` | U | `google.gca.aicode.v1main.EndBattleModeRequest` | `google.gca.aicode.v1main.EndBattleModeResponse` |
| `EnsureEnvironment` | U | `google.gca.aicode.v1main.EnsureEnvironmentRequest` | `google.gca.aicode.v1main.EnsureEnvironmentResponse` |
| `FetchAdminControls` | U | `google.gca.aicode.v1main.FetchAdminControlsRequest` | `google.gca.aicode.v1main.FetchAdminControlsResponse` |
| `FetchSandboxPort` | U | `google.gca.aicode.v1main.FetchSandboxPortRequest` | `google.gca.aicode.v1main.FetchSandboxPortResponse` |
| `ForkConversation` | U | `google.gca.aicode.v1main.ForkConversationRequest` | `google.gca.aicode.v1main.ForkConversationResponse` |
| `GenerateAgentAvatars` | U | `google.gca.aicode.v1main.GenerateAgentAvatarsRequest` | `google.gca.aicode.v1main.GenerateAgentAvatarsResponse` |
| `GenerateConversationTitle` | U | `google.gca.aicode.v1main.GenerateConversationTitleRequest` | `google.gca.aicode.v1main.GenerateConversationTitleResponse` |
| `GeneratePluginAccessToken` | U | `google.gca.aicode.v1main.GeneratePluginAccessTokenRequest` | `google.gca.aicode.v1main.GeneratePluginAccessTokenResponse` |
| `GenerateText` | U | `google.gca.aicode.v1main.GenerateTextRequest` | `google.gca.aicode.v1main.GenerateTextResponse` |
| `GetAgent` | U | `google.gca.aicode.v1main.GetAgentRequest` | `google.gca.aicode.v1main.GetAgentResponse` |
| `GetAgentConfig` | U | `google.gca.aicode.v1main.GetAgentConfigRequest` | `google.gca.aicode.v1main.GetAgentConfigResponse` |
| `GetAgentMemory` | U | `google.gca.aicode.v1main.GetAgentMemoryRequest` | `google.gca.aicode.v1main.GetAgentMemoryResponse` |
| `GetAgentRemoteSession` | U | `google.gca.aicode.v1main.GetAgentRemoteSessionRequest` | `google.gca.aicode.v1main.GetAgentRemoteSessionResponse` |
| `GetAgentRemoteSessionAttachment` | U | `google.gca.aicode.v1main.GetAgentRemoteSessionAttachmentRequest` | `google.gca.aicode.v1main.GetAgentRemoteSessionAttachmentResponse` |
| `GetAgentRemoteSessionPresence` | U | `google.gca.aicode.v1main.GetAgentRemoteSessionPresenceRequest` | `google.gca.aicode.v1main.GetAgentRemoteSessionPresenceResponse` |
| `GetAgentRemoteSessionUnreadStates` | U | `google.gca.aicode.v1main.GetAgentRemoteSessionUnreadStatesRequest` | `google.gca.aicode.v1main.GetAgentRemoteSessionUnreadStatesResponse` |
| `GetCascadeNuxes` | U | `google.gca.aicode.v1main.GetCascadeNuxesRequest` | `google.gca.aicode.v1main.GetCascadeNuxesResponse` |
| `GetChangelistStatus` | U | `google.gca.aicode.v1main.GetChangelistStatusRequest` | `google.gca.aicode.v1main.GetChangelistStatusResponse` |
| `GetClientStorageItems` | U | `google.gca.aicode.v1main.GetClientStorageItemsRequest` | `google.gca.aicode.v1main.GetClientStorageItemsResponse` |
| `GetCodeActionDiff` | U | `google.gca.aicode.v1main.GetCodeActionDiffRequest` | `google.gca.aicode.v1main.GetCodeActionDiffResponse` |
| `GetConversation` | U | `google.gca.aicode.v1main.GetConversationRequest` | `google.gca.aicode.v1main.GetConversationResponse` |
| `GetConversationSidecarLogs` | U | `google.gca.aicode.v1main.GetConversationSidecarLogsRequest` | `google.gca.aicode.v1main.GetConversationSidecarLogsResponse` |
| `GetGitHubPullRequests` | U | `google.gca.aicode.v1main.GetGitHubPullRequestsRequest` | `google.gca.aicode.v1main.GetGitHubPullRequestsResponse` |
| `GetMarketplaceCustomization` | U | `google.gca.aicode.v1main.GetMarketplaceCustomizationRequest` | `google.gca.aicode.v1main.GetMarketplaceCustomizationResponse` |
| `GetMarketplaceFeatured` | U | `google.gca.aicode.v1main.GetMarketplaceFeaturedRequest` | `google.gca.aicode.v1main.GetMarketplaceFeaturedResponse` |
| `GetMcpAppResource` | U | `google.gca.aicode.v1main.GetMcpAppResourceRequest` | `google.gca.aicode.v1main.GetMcpAppResourceResponse` |
| `GetMendelFlags` | U | `google.gca.aicode.v1main.GetMendelFlagsRequest` | `google.gca.aicode.v1main.GetMendelFlagsResponse` |
| `GetOperation` | U | `google.longrunning.GetOperationRequest` | `google.longrunning.Operation` |
| `GetPermissionSettings` | U | `google.gca.aicode.v1main.GetPermissionSettingsRequest` | `google.gca.aicode.v1main.GetPermissionSettingsResponse` |
| `GetPluginDetails` | U | `google.gca.aicode.v1main.GetPluginDetailsRequest` | `google.gca.aicode.v1main.GetPluginDetailsResponse` |
| `GetSwarmOverview` | U | `google.gca.aicode.v1main.GetSwarmOverviewRequest` | `google.gca.aicode.v1main.GetSwarmOverviewResponse` |
| `GetTurnDiff` | U | `google.gca.aicode.v1main.GetTurnDiffRequest` | `google.gca.aicode.v1main.GetTurnDiffResponse` |
| `GetUserAccountSettings` | U | `google.gca.aicode.v1main.GetUserAccountSettingsRequest` | `google.gca.aicode.v1main.GetUserAccountSettingsResponse` |
| `GetUserDataDeletionStatus` | U | `google.gca.aicode.v1main.GetUserDataDeletionStatusRequest` | `google.gca.aicode.v1main.GetUserDataDeletionStatusResponse` |
| `GetUserProfile` | U | `google.gca.aicode.v1main.GetUserProfileRequest` | `google.gca.aicode.v1main.GetUserProfileResponse` |
| `GetUserQuotaSummary` | U | `google.gca.aicode.v1main.GetUserQuotaSummaryRequest` | `google.gca.aicode.v1main.GetUserQuotaSummaryResponse` |
| `GetVersionControlCommitDetails` | U | `google.gca.aicode.v1main.GetVersionControlCommitDetailsRequest` | `google.gca.aicode.v1main.GetVersionControlCommitDetailsResponse` |
| `GetVersionControlState` | U | `google.gca.aicode.v1main.GetVersionControlStateRequest` | `google.gca.aicode.v1main.GetVersionControlStateResponse` |
| `GetVoiceTrajectoryDebug` | U | `google.gca.aicode.v1main.GetVoiceTrajectoryDebugRequest` | `exa.remote_agent_proxy_pb.VoiceTrajectory` |
| `HandleCascadeUserInteraction` | U | `google.gca.aicode.v1main.HandleCascadeUserInteractionRequest` | `google.gca.aicode.v1main.HandleCascadeUserInteractionResponse` |
| `InstallCustomization` | U | `google.gca.aicode.v1main.InstallCustomizationRequest` | `google.gca.aicode.v1main.InstallCustomizationResponse` |
| `InstallPlugin` | U | `google.gca.aicode.v1main.InstallPluginRequest` | `google.gca.aicode.v1main.InstallPluginResponse` |
| `InvokeSubservice` | U | `google.gca.aicode.v1main.InvokeSubserviceRequest` | `google.gca.aicode.v1main.InvokeSubserviceResponse` |
| `LaunchMcpApp` | U | `google.gca.aicode.v1main.LaunchMcpAppRequest` | `google.gca.aicode.v1main.LaunchMcpAppResponse` |
| `ListAgentBlueprints` | U | `google.gca.aicode.v1main.ListAgentBlueprintsRequest` | `google.gca.aicode.v1main.ListAgentBlueprintsResponse` |
| `ListAgentConfiguredPlugins` | U | `google.gca.aicode.v1main.ListAgentConfiguredPluginsRequest` | `google.gca.aicode.v1main.ListAgentConfiguredPluginsResponse` |
| `ListAgentConversations` | U | `google.gca.aicode.v1main.ListAgentConversationsRequest` | `google.gca.aicode.v1main.ListAgentConversationsResponse` |
| `ListAgentCoordinationMessages` | U | `google.gca.aicode.v1main.ListAgentCoordinationMessagesRequest` | `google.gca.aicode.v1main.ListAgentCoordinationMessagesResponse` |
| `ListAgentFeedViews` | U | `google.gca.aicode.v1main.ListAgentFeedViewsRequest` | `google.gca.aicode.v1main.ListAgentFeedViewsResponse` |
| `ListAgentFiles` | U | `google.gca.aicode.v1main.ListAgentFilesRequest` | `google.gca.aicode.v1main.ListAgentFilesResponse` |
| `ListAgentInvitations` | U | `google.gca.aicode.v1main.ListAgentInvitationsRequest` | `google.gca.aicode.v1main.ListAgentInvitationsResponse` |
| `ListAgentMemories` | U | `google.gca.aicode.v1main.ListAgentMemoriesRequest` | `google.gca.aicode.v1main.ListAgentMemoriesResponse` |
| `ListAgentMemoryGroups` | U | `google.gca.aicode.v1main.ListAgentMemoryGroupsRequest` | `google.gca.aicode.v1main.ListAgentMemoryGroupsResponse` |
| `ListAgentParticipants` | U | `google.gca.aicode.v1main.ListAgentParticipantsRequest` | `google.gca.aicode.v1main.ListAgentParticipantsResponse` |
| `ListAgentRemoteSessionMessages` | U | `google.gca.aicode.v1main.ListAgentRemoteSessionMessagesRequest` | `google.gca.aicode.v1main.ListAgentRemoteSessionMessagesResponse` |
| `ListAgentRemoteSessions` | U | `google.gca.aicode.v1main.ListAgentRemoteSessionsRequest` | `google.gca.aicode.v1main.ListAgentRemoteSessionsResponse` |
| `ListAgentRuns` | U | `google.gca.aicode.v1main.ListAgentRunsRequest` | `google.gca.aicode.v1main.ListAgentRunsResponse` |
| `ListAgentSidecars` | U | `google.gca.aicode.v1main.ListAgentSidecarsRequest` | `google.gca.aicode.v1main.ListAgentSidecarsResponse` |
| `ListAgentTriggers` | U | `google.gca.aicode.v1main.ListAgentTriggersRequest` | `google.gca.aicode.v1main.ListAgentTriggersResponse` |
| `ListAgentWorkspacePermissions` | U | `google.gca.aicode.v1main.ListAgentWorkspacePermissionsRequest` | `google.gca.aicode.v1main.ListAgentWorkspacePermissionsResponse` |
| `ListAgents` | U | `google.gca.aicode.v1main.ListAgentsRequest` | `google.gca.aicode.v1main.ListAgentsResponse` |
| `ListAvailableModels` | U | `google.gca.aicode.v1main.ListAvailableModelsRequest` | `google.gca.aicode.v1main.ListAvailableModelsResponse` |
| `ListAvailableResources` | U | `google.gca.aicode.v1main.ListAvailableResourcesRequest` | `google.gca.aicode.v1main.ListAvailableResourcesResponse` |
| `ListConversationSidecars` | U | `google.gca.aicode.v1main.ListConversationSidecarsRequest` | `google.gca.aicode.v1main.ListConversationSidecarsResponse` |
| `ListConversations` | U | `google.gca.aicode.v1main.ListConversationsRequest` | `google.gca.aicode.v1main.ListConversationsResponse` |
| `ListCustomizations` | U | `google.gca.aicode.v1main.ListCustomizationsRequest` | `google.gca.aicode.v1main.ListCustomizationsResponse` |
| `ListEnvironmentSidecars` | U | `google.gca.aicode.v1main.ListEnvironmentSidecarsRequest` | `google.gca.aicode.v1main.ListEnvironmentSidecarsResponse` |
| `ListEnvironments` | U | `google.gca.aicode.v1main.ListEnvironmentsRequest` | `google.gca.aicode.v1main.ListEnvironmentsResponse` |
| `ListIdentities` | U | `google.gca.aicode.v1main.ListIdentitiesRequest` | `google.gca.aicode.v1main.ListIdentitiesResponse` |
| `ListImportableDeployments` | U | `google.gca.aicode.v1main.ListImportableDeploymentsRequest` | `google.gca.aicode.v1main.ListImportableDeploymentsResponse` |
| `ListInstalledPlugins` | U | `google.gca.aicode.v1main.ListInstalledPluginsRequest` | `google.gca.aicode.v1main.ListInstalledPluginsResponse` |
| `ListMcpServerTools` | U | `google.gca.aicode.v1main.ListMcpServerToolsRequest` | `google.gca.aicode.v1main.ListMcpServerToolsResponse` |
| `ListPluginInstallations` | U | `google.gca.aicode.v1main.ListPluginInstallationsRequest` | `google.gca.aicode.v1main.ListPluginInstallationsResponse` |
| `ListPlugins` | U | `google.gca.aicode.v1main.ListPluginsRequest` | `google.gca.aicode.v1main.ListPluginsResponse` |
| `ListProjectResources` | U | `google.gca.aicode.v1main.ListProjectResourcesRequest` | `google.gca.aicode.v1main.ListProjectResourcesResponse` |
| `ListProjects` | U | `google.gca.aicode.v1main.ListProjectsRequest` | `google.gca.aicode.v1main.ListProjectsResponse` |
| `ListResourceProviders` | U | `google.gca.aicode.v1main.ListResourceProvidersRequest` | `google.gca.aicode.v1main.ListResourceProvidersResponse` |
| `ListSlashCommands` | U | `google.gca.aicode.v1main.ListSlashCommandsRequest` | `google.gca.aicode.v1main.ListSlashCommandsResponse` |
| `ListSwarmMembers` | U | `google.gca.aicode.v1main.ListSwarmMembersRequest` | `google.gca.aicode.v1main.ListSwarmMembersResponse` |
| `ListSwarmMessages` | U | `google.gca.aicode.v1main.ListSwarmMessagesRequest` | `google.gca.aicode.v1main.ListSwarmMessagesResponse` |
| `ListTerminals` | U | `google.gca.aicode.v1main.ListTerminalsRequest` | `google.gca.aicode.v1main.ListTerminalsResponse` |
| `ListTriggerOptions` | U | `google.gca.aicode.v1main.ListTriggerOptionsRequest` | `google.gca.aicode.v1main.ListTriggerOptionsResponse` |
| `ListTriggers` | U | `google.gca.aicode.v1main.ListTriggersRequest` | `google.gca.aicode.v1main.ListTriggersResponse` |
| `ListUserCredentials` | U | `google.gca.aicode.v1main.ListUserCredentialsRequest` | `google.gca.aicode.v1main.ListUserCredentialsResponse` |
| `ListUserPlugins` | U | `google.gca.aicode.v1main.ListUserPluginsRequest` | `google.gca.aicode.v1main.ListUserPluginsResponse` |
| `ListVoiceTrajectories` | U | `google.gca.aicode.v1main.ListVoiceTrajectoriesRequest` | `google.gca.aicode.v1main.ListVoiceTrajectoriesResponse` |
| `ListWorkspaces` | U | `google.gca.aicode.v1main.ListWorkspacesRequest` | `google.gca.aicode.v1main.ListWorkspacesResponse` |
| `LookupRemoteControlCaches` | U | `google.gca.aicode.v1main.LookupRemoteControlCachesRequest` | `google.gca.aicode.v1main.LookupRemoteControlCachesResponse` |
| `ManageAgentMembership` | U | `google.gca.aicode.v1main.ManageAgentMembershipRequest` | `google.gca.aicode.v1main.ManageAgentMembershipResponse` |
| `ManageConversationSidecar` | U | `google.gca.aicode.v1main.ManageConversationSidecarRequest` | `google.gca.aicode.v1main.ManageConversationSidecarResponse` |
| `MergeAgentRemoteTopics` | U | `google.gca.aicode.v1main.MergeAgentRemoteTopicsRequest` | `google.gca.aicode.v1main.MergeAgentRemoteTopicsResponse` |
| `PreviewAgentRemoteTopicRoute` | U | `google.gca.aicode.v1main.PreviewAgentRemoteTopicRouteRequest` | `google.gca.aicode.v1main.PreviewAgentRemoteTopicRouteResponse` |
| `ReadAgentFile` | U | `google.gca.aicode.v1main.ReadAgentFileRequest` | `google.gca.aicode.v1main.ReadAgentFileResponse` |
| `ReadDir` | U | `google.gca.aicode.v1main.ReadDirRequest` | `google.gca.aicode.v1main.ReadDirResponse` |
| `ReadFile` | U | `google.gca.aicode.v1main.ReadFileRequest` | `google.gca.aicode.v1main.ReadFileResponse` |
| `ReadProjectResource` | U | `google.gca.aicode.v1main.ReadProjectResourceRequest` | `google.gca.aicode.v1main.ReadProjectResourceResponse` |
| `RefreshWorkspaceWatch` | U | `google.gca.aicode.v1main.RefreshWorkspaceWatchRequest` | `google.gca.aicode.v1main.RefreshWorkspaceWatchResponse` |
| `RegenerateAgentAvatar` | U | `google.gca.aicode.v1main.RegenerateAgentAvatarRequest` | `google.gca.aicode.v1main.RegenerateAgentAvatarResponse` |
| `ReleaseWatcherLease` | U | `google.gca.aicode.v1main.ReleaseWatcherLeaseRequest` | `google.gca.aicode.v1main.ReleaseWatcherLeaseResponse` |
| `RemovePermissionGrants` | U | `google.gca.aicode.v1main.RemovePermissionGrantsRequest` | `google.gca.aicode.v1main.RemovePermissionGrantsResponse` |
| `RenewTriggerCredentials` | U | `google.gca.aicode.v1main.RenewTriggerCredentialsRequest` | `google.gca.aicode.v1main.RenewTriggerCredentialsResponse` |
| `ReportAgentRemoteSessionPresence` | U | `google.gca.aicode.v1main.ReportAgentRemoteSessionPresenceRequest` | `google.gca.aicode.v1main.ReportAgentRemoteSessionPresenceResponse` |
| `ReportAgentSurfaceLatency` | U | `google.gca.aicode.v1main.ReportAgentSurfaceLatencyRequest` | `google.gca.aicode.v1main.ReportAgentSurfaceLatencyResponse` |
| `ReportCapsuleEvent` | U | `google.gca.aicode.v1main.ReportCapsuleEventRequest` | `google.gca.aicode.v1main.ReportCapsuleEventResponse` |
| `ReportCapsuleHeartbeat` | U | `google.gca.aicode.v1main.ReportCapsuleHeartbeatRequest` | `google.gca.aicode.v1main.ReportCapsuleHeartbeatResponse` |
| `ReportConversationFocus` | U | `google.gca.aicode.v1main.ReportConversationFocusRequest` | `google.gca.aicode.v1main.ReportConversationFocusResponse` |
| `ReportEnvironmentSidecars` | U | `google.gca.aicode.v1main.ReportEnvironmentSidecarsRequest` | `google.gca.aicode.v1main.ReportEnvironmentSidecarsResponse` |
| `ReportEvent` | U | `google.gca.aicode.v1main.ReportEventRequest` | `google.gca.aicode.v1main.ReportEventResponse` |
| `RequestAgentQuota` | U | `google.gca.aicode.v1main.RequestAgentQuotaRequest` | `google.gca.aicode.v1main.RequestAgentQuotaResponse` |
| `RevertCascadeToStep` | U | `google.gca.aicode.v1main.RevertCascadeToStepRequest` | `google.gca.aicode.v1main.RevertCascadeToStepResponse` |
| `RunTrigger` | U | `google.gca.aicode.v1main.RunTriggerRequest` | `google.gca.aicode.v1main.RunTriggerResponse` |
| `RunVersionControlAction` | U | `google.gca.aicode.v1main.RunVersionControlActionRequest` | `google.gca.aicode.v1main.RunVersionControlActionResponse` |
| `SaveUserCredential` | U | `google.gca.aicode.v1main.SaveUserCredentialRequest` | `google.gca.aicode.v1main.SaveUserCredentialResponse` |
| `SearchAgentRemoteSessionMessages` | U | `google.gca.aicode.v1main.SearchAgentRemoteSessionMessagesRequest` | `google.gca.aicode.v1main.SearchAgentRemoteSessionMessagesResponse` |
| `SearchAgentRemoteSessions` | U | `google.gca.aicode.v1main.SearchAgentRemoteSessionsRequest` | `google.gca.aicode.v1main.SearchAgentRemoteSessionsResponse` |
| `SearchConversations` | U | `google.gca.aicode.v1main.SearchConversationsRequest` | `google.gca.aicode.v1main.SearchConversationsResponse` |
| `SearchExtensions` | U | `google.gca.aicode.v1main.SearchExtensionsRequest` | `google.gca.aicode.v1main.SearchExtensionsResponse` |
| `SearchFiles` | U | `google.gca.aicode.v1main.SearchFilesRequest` | `google.gca.aicode.v1main.SearchFilesResponse` |
| `SearchGobRepos` | U | `google.gca.aicode.v1main.SearchGobReposRequest` | `google.gca.aicode.v1main.SearchGobReposResponse` |
| `SearchMarketplace` | U | `google.gca.aicode.v1main.SearchMarketplaceRequest` | `google.gca.aicode.v1main.SearchMarketplaceResponse` |
| `SendTerminalInput` | U | `google.gca.aicode.v1main.SendTerminalInputRequest` | `google.gca.aicode.v1main.SendTerminalInputResponse` |
| `SendUserCascadeMessage` | U | `google.gca.aicode.v1main.SendUserCascadeMessageRequest` | `google.gca.aicode.v1main.SendUserCascadeMessageResponse` |
| `SetAgentRemoteSessionMessageReaction` | U | `google.gca.aicode.v1main.SetAgentRemoteSessionMessageReactionRequest` | `google.gca.aicode.v1main.SetAgentRemoteSessionMessageReactionResponse` |
| `SetAgentTriggerPaused` | U | `google.gca.aicode.v1main.SetAgentTriggerPausedRequest` | `google.gca.aicode.v1main.SetAgentTriggerPausedResponse` |
| `SetAgentWorkspacePermissions` | U | `google.gca.aicode.v1main.SetAgentWorkspacePermissionsRequest` | `google.gca.aicode.v1main.SetAgentWorkspacePermissionsResponse` |
| `SetArtifactReviewMode` | U | `google.gca.aicode.v1main.SetArtifactReviewModeRequest` | `google.gca.aicode.v1main.SetArtifactReviewModeResponse` |
| `SetBrowserJsExecutionPolicy` | U | `google.gca.aicode.v1main.SetBrowserJsExecutionPolicyRequest` | `google.gca.aicode.v1main.SetBrowserJsExecutionPolicyResponse` |
| `SetCliSettings` | U | `google.gca.aicode.v1main.SetCliSettingsRequest` | `google.gca.aicode.v1main.SetCliSettingsResponse` |
| `SetCustomizationEnabled` | U | `google.gca.aicode.v1main.SetCustomizationEnabledRequest` | `google.gca.aicode.v1main.SetCustomizationEnabledResponse` |
| `SetPermissionPreset` | U | `google.gca.aicode.v1main.SetPermissionPresetRequest` | `google.gca.aicode.v1main.SetPermissionPresetResponse` |
| `SetPluginDefaultAccount` | U | `google.gca.aicode.v1main.SetPluginDefaultAccountRequest` | `google.gca.aicode.v1main.SetPluginDefaultAccountResponse` |
| `SetRemoteControlCache` | U | `google.gca.aicode.v1main.SetRemoteControlCacheRequest` | `google.gca.aicode.v1main.SetRemoteControlCacheResponse` |
| `SetUserAccountSettings` | U | `google.gca.aicode.v1main.SetUserAccountSettingsRequest` | `google.gca.aicode.v1main.SetUserAccountSettingsResponse` |
| `StartBattleMode` | U | `google.gca.aicode.v1main.StartBattleModeRequest` | `google.gca.aicode.v1main.StartBattleModeResponse` |
| `StartCascade` | U | `google.gca.aicode.v1main.StartCascadeRequest` | `google.gca.aicode.v1main.StartCascadeResponse` |
| `StartLocalPluginSignIn` | U | `google.gca.aicode.v1main.StartLocalPluginSignInRequest` | `google.gca.aicode.v1main.StartLocalPluginSignInResponse` |
| `StartPluginOAuth` | U | `google.gca.aicode.v1main.StartPluginOAuthRequest` | `google.gca.aicode.v1main.StartPluginOAuthResponse` |
| `StreamAgentStateUpdates` | S | `google.gca.aicode.v1main.StreamAgentStateUpdatesRequest` | `google.gca.aicode.v1main.StreamAgentStateUpdatesResponse` |
| `StreamAudioTranscription` | B | `google.gca.aicode.v1main.StreamAudioTranscriptionRequest` | `google.gca.aicode.v1main.StreamAudioTranscriptionResponse` |
| `StreamPreviewAgentRemoteTopicRoute` | S | `google.gca.aicode.v1main.PreviewAgentRemoteTopicRouteRequest` | `google.gca.aicode.v1main.StreamPreviewAgentRemoteTopicRouteResponse` |
| `StreamSubservice` | S | `google.gca.aicode.v1main.InvokeSubserviceRequest` | `google.gca.aicode.v1main.InvokeSubserviceResponse` |
| `StreamTerminalOutput` | S | `google.gca.aicode.v1main.StreamTerminalOutputRequest` | `google.gca.aicode.v1main.StreamTerminalOutputResponse` |
| `StreamVoice` | B | `google.gca.aicode.v1main.StreamVoiceRequest` | `google.gca.aicode.v1main.StreamVoiceResponse` |
| `SummarizeVoiceChat` | U | `google.gca.aicode.v1main.SummarizeVoiceChatRequest` | `google.gca.aicode.v1main.SummarizeVoiceChatResponse` |
| `SyncAgentEnvironment` | U | `google.gca.aicode.v1main.SyncAgentEnvironmentRequest` | `google.gca.aicode.v1main.SyncAgentEnvironmentResponse` |
| `SyncPluginInstallations` | U | `google.gca.aicode.v1main.SyncPluginInstallationsRequest` | `google.gca.aicode.v1main.SyncPluginInstallationsResponse` |
| `TranscribeAudio` | U | `google.gca.aicode.v1main.TranscribeAudioRequest` | `google.gca.aicode.v1main.TranscribeAudioResponse` |
| `UninstallCustomization` | U | `google.gca.aicode.v1main.UninstallCustomizationRequest` | `google.gca.aicode.v1main.UninstallCustomizationResponse` |
| `UninstallPlugin` | U | `google.gca.aicode.v1main.UninstallPluginRequest` | `google.gca.aicode.v1main.UninstallPluginResponse` |
| `UnmergeAgentRemoteTopic` | U | `google.gca.aicode.v1main.UnmergeAgentRemoteTopicRequest` | `google.gca.aicode.v1main.UnmergeAgentRemoteTopicResponse` |
| `UpdateAgent` | U | `google.gca.aicode.v1main.UpdateAgentRequest` | `google.gca.aicode.v1main.UpdateAgentResponse` |
| `UpdateAgentAccess` | U | `google.gca.aicode.v1main.UpdateAgentAccessRequest` | `google.gca.aicode.v1main.UpdateAgentAccessResponse` |
| `UpdateAgentConfig` | U | `google.gca.aicode.v1main.UpdateAgentConfigRequest` | `google.gca.aicode.v1main.UpdateAgentConfigResponse` |
| `UpdateAgentFeedView` | U | `google.gca.aicode.v1main.UpdateAgentFeedViewRequest` | `google.gca.aicode.v1main.UpdateAgentFeedViewResponse` |
| `UpdateAgentPlugins` | U | `google.gca.aicode.v1main.UpdateAgentPluginsRequest` | `google.gca.aicode.v1main.UpdateAgentPluginsResponse` |
| `UpdateAgentRemoteSession` | U | `google.gca.aicode.v1main.UpdateAgentRemoteSessionRequest` | `google.gca.aicode.v1main.UpdateAgentRemoteSessionResponse` |
| `UpdateAgentRemoteSessionViewerState` | U | `google.gca.aicode.v1main.UpdateAgentRemoteSessionViewerStateRequest` | `google.gca.aicode.v1main.UpdateAgentRemoteSessionViewerStateResponse` |
| `UpdateClientStorageItems` | U | `google.gca.aicode.v1main.UpdateClientStorageItemsRequest` | `google.gca.aicode.v1main.UpdateClientStorageItemsResponse` |
| `UpdatePermissionSettings` | U | `google.gca.aicode.v1main.UpdatePermissionSettingsRequest` | `google.gca.aicode.v1main.UpdatePermissionSettingsResponse` |
| `UpdateProject` | U | `google.gca.aicode.v1main.UpdateProjectRequest` | `google.gca.aicode.v1main.UpdateProjectResponse` |
| `UpdateProjectResources` | U | `google.gca.aicode.v1main.UpdateProjectResourcesRequest` | `google.gca.aicode.v1main.UpdateProjectResourcesResponse` |
| `UpdateTrigger` | U | `google.gca.aicode.v1main.UpdateTriggerRequest` | `google.gca.aicode.v1main.UpdateTriggerResponse` |
| `UploadAgentRemoteSessionAttachment` | U | `google.gca.aicode.v1main.UploadAgentRemoteSessionAttachmentRequest` | `google.gca.aicode.v1main.UploadAgentRemoteSessionAttachmentResponse` |
| `UploadProjectFile` | U | `google.gca.aicode.v1main.UploadProjectFileRequest` | `google.gca.aicode.v1main.UploadProjectFileResponse` |
| `UploadSkill` | U | `google.gca.aicode.v1main.UploadSkillRequest` | `google.gca.aicode.v1main.UploadSkillResponse` |
| `UpsertConversationConfig` | U | `google.gca.aicode.v1main.UpsertConversationConfigRequest` | `google.gca.aicode.v1main.UpsertConversationConfigResponse` |
| `WatchTopics` | S | `google.gca.aicode.v1main.WatchTopicsRequest` | `google.gca.aicode.v1main.WatchTopicsResponse` |

### `google.gca.aicode.v1main.ManagementService` (5)

`google/gca/aicode/v1main/management_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `FetchConfig` | U | `google.gca.aicode.v1main.FetchConfigRequest` | `google.gca.aicode.v1main.FetchConfigResponse` |
| `FetchLicenses` | U | `google.gca.aicode.v1main.FetchLicensesRequest` | `google.gca.aicode.v1main.FetchLicensesResponse` |
| `GetUserInfo` | U | `google.gca.aicode.v1main.GetUserInfoRequest` | `google.gca.aicode.v1main.UserInfo` |
| `GetUserSettings` | U | `google.gca.aicode.v1main.GetUserSettingsRequest` | `google.gca.aicode.v1main.UserSettings` |
| `UpdateUserSettings` | U | `google.gca.aicode.v1main.UpdateUserSettingsRequest` | `google.gca.aicode.v1main.UserSettings` |

### `google.gca.aicode.v1main.PredictionService` (5)

`google/gca/aicode/v1main/prediction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `BidiGenerateContent` | B | `google.gca.aicode.v1main.BidiGenerateContentClientMessage` | `google.gca.aicode.v1main.BidiGenerateContentServerMessage` |
| `ClaimBankedQuotaReset` | U | `google.gca.aicode.v1main.ClaimBankedQuotaResetRequest` | `google.gca.aicode.v1main.ClaimBankedQuotaResetResponse` |
| `FetchQuotaStatus` | U | `google.gca.aicode.v1main.FetchQuotaStatusRequest` | `google.gca.aicode.v1main.FetchQuotaStatusResponse` |
| `GenerateContent` | U | `google.gca.aicode.v1main.GenerateContentRequest` | `google.gca.aicode.v1main.GenerateContentResponse` |
| `StreamGenerateContent` | S | `google.gca.aicode.v1main.GenerateContentRequest` | `google.gca.aicode.v1main.GenerateContentResponse` |

### `google.internal.cloud.code.v1internal.CloudCode` (23)

`google/internal/cloud/code/v1internal/cloudcode.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CompleteCode` | U | `google.internal.cloud.code.v1internal.CompleteCodeRequest` | `google.internal.cloud.code.v1internal.CompleteCodeResponse` |
| `FetchAdminControls` | U | `google.internal.cloud.code.v1internal.FetchAdminControlsRequest` | `google.internal.cloud.code.v1internal.FetchAdminControlsResponse` |
| `FetchCodeCustomizationState` | U | `google.internal.cloud.code.v1internal.FetchCodeCustomizationStateRequest` | `google.internal.cloud.code.v1internal.FetchCodeCustomizationStateResponse` |
| `GenerateChat` | U | `google.internal.cloud.code.v1internal.GenerateChatRequest` | `google.internal.cloud.code.v1internal.GenerateChatResponse` |
| `GenerateCode` | U | `google.internal.cloud.code.v1internal.GenerateCodeRequest` | `google.internal.cloud.code.v1internal.GenerateCodeResponse` |
| `GetCodeAssistGlobalUserSetting` | U | `google.internal.cloud.code.v1internal.GetCodeAssistGlobalUserSettingRequest` | `google.internal.cloud.code.v1internal.CodeAssistGlobalUserSettingResponse` |
| `InternalAtomicAgenticChat` | U | `google.internal.cloud.code.v1internal.InternalAtomicAgenticChatRequest` | `google.internal.cloud.code.v1internal.InternalAtomicAgenticChatResponse` |
| `ListAgents` | U | `google.internal.cloud.code.v1internal.ListAgentsRequest` | `google.internal.cloud.code.v1internal.ListAgentsResponse` |
| `ListCloudAICompanionProjects` | U | `google.internal.cloud.code.v1internal.ListCloudAICompanionProjectsRequest` | `google.internal.cloud.code.v1internal.ListCloudAICompanionProjectsResponse` |
| `ListExperiments` | U | `google.internal.cloud.code.v1internal.ListExperimentsRequest` | `google.internal.cloud.code.v1internal.ListExperimentsResponse` |
| `ListModelConfigs` | U | `google.internal.cloud.code.v1internal.ListModelConfigsRequest` | `google.internal.cloud.code.v1internal.ListModelConfigsResponse` |
| `ListRemoteRepositories` | U | `google.internal.cloud.code.v1internal.ListRemoteRepositoriesRequest` | `google.internal.cloud.code.v1internal.ListRemoteRepositoriesResponse` |
| `LoadCodeAssist` | U | `google.internal.cloud.code.v1internal.LoadCodeAssistRequest` | `google.internal.cloud.code.v1internal.LoadCodeAssistResponse` |
| `MigrateDatabaseCode` | U | `google.internal.cloud.code.v1internal.MigrateDatabaseCodeRequest` | `google.internal.cloud.code.v1internal.MigrateDatabaseCodeResponse` |
| `OnboardUser` | U | `google.internal.cloud.code.v1internal.OnboardUserRequest` | `google.longrunning.Operation` |
| `OnboardUserBackgroundTasks` | U | `google.internal.cloud.code.v1internal.OnboardUserBackgroundTasksRequest` | `google.protobuf.Empty` |
| `RecordClientEvent` | U | `google.internal.cloud.code.v1internal.RecordClientEventRequest` | `google.protobuf.Empty` |
| `RecordCodeAssistMetrics` | U | `google.internal.cloud.code.v1internal.RecordCodeAssistMetricsRequest` | `google.protobuf.Empty` |
| `RecordSmartchoicesFeedback` | U | `google.internal.cloud.code.v1internal.RecordSmartchoicesFeedbackRequest` | `google.internal.cloud.code.v1internal.RecordSmartchoicesFeedbackResponse` |
| `SearchSnippets` | U | `google.internal.cloud.code.v1internal.SearchSnippetsRequest` | `google.internal.cloud.code.v1internal.SearchSnippetsResponse` |
| `SetCodeAssistGlobalUserSetting` | U | `google.internal.cloud.code.v1internal.SetCodeAssistGlobalUserSettingRequest` | `google.internal.cloud.code.v1internal.CodeAssistGlobalUserSettingResponse` |
| `StreamGenerateChat` | S | `google.internal.cloud.code.v1internal.GenerateChatRequest` | `google.internal.cloud.code.v1internal.GenerateChatResponse` |
| `TransformCode` | U | `google.internal.cloud.code.v1internal.TransformCodeRequest` | `google.internal.cloud.code.v1internal.TransformCodeResponse` |

### `google.internal.cloud.code.v1internal.JetskiService` (21)

`google/internal/cloud/code/v1internal/jetski_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `BattleModeAutoTrigger` | U | `google.internal.cloud.code.v1internal.BattleModeAutoTriggerRequest` | `google.internal.cloud.code.v1internal.BattleModeAutoTriggerResponse` |
| `BattleModeOverrides` | U | `google.internal.cloud.code.v1internal.BattleModeOverridesRequest` | `google.internal.cloud.code.v1internal.BattleModeOverridesResponse` |
| `CheckUrlAntivirus` | U | `google.internal.cloud.code.v1internal.CheckUrlAntivirusRequest` | `google.internal.cloud.code.v1internal.CheckUrlAntivirusResponse` |
| `CheckUrlDenylist` | U | `google.internal.cloud.code.v1internal.CheckUrlDenylistRequest` | `google.internal.cloud.code.v1internal.CheckUrlDenylistResponse` |
| `FetchFromTrawlerCache` | U | `google.internal.cloud.code.v1internal.FetchFromTrawlerCacheRequest` | `google.internal.cloud.code.v1internal.FetchFromTrawlerCacheResponse` |
| `FetchUserInfo` | U | `google.internal.cloud.code.v1internal.FetchUserInfoRequest` | `google.internal.cloud.code.v1internal.FetchUserInfoResponse` |
| `GetAgentPlugin` | U | `google.internal.cloud.code.v1internal.GetAgentPluginRequest` | `google.internal.cloud.code.v1internal.AgentPlugin` |
| `GetBundleWriteMint` | U | `google.internal.cloud.code.v1internal.GetBundleWriteMintRequest` | `google.internal.cloud.code.v1internal.GetBundleWriteMintResponse` |
| `GetHealth` | U | `google.internal.cloud.code.v1internal.GetHealthRequest` | `google.internal.cloud.code.v1internal.Health` |
| `ListAgentPlugins` | U | `google.internal.cloud.code.v1internal.ListAgentPluginsRequest` | `google.internal.cloud.code.v1internal.ListAgentPluginsResponse` |
| `ListBuildWithGooglePlugins` | U | `google.internal.cloud.code.v1internal.ListBuildWithGooglePluginsRequest` | `google.internal.cloud.code.v1internal.ListBuildWithGooglePluginsResponse` |
| `ListCascadeNuxes` | U | `google.internal.cloud.code.v1internal.ListCascadeNuxesRequest` | `google.internal.cloud.code.v1internal.ListCascadeNuxesResponse` |
| `ListWebDocsOptions` | U | `google.internal.cloud.code.v1internal.ListWebDocsOptionsRequest` | `google.internal.cloud.code.v1internal.ListWebDocsOptionsResponse` |
| `ProvisionConversationBundleDir` | U | `google.internal.cloud.code.v1internal.ProvisionConversationBundleDirRequest` | `google.internal.cloud.code.v1internal.ProvisionConversationBundleDirResponse` |
| `RecordTrajectoryAnalytics` | U | `google.internal.cloud.code.v1internal.RecordTrajectoryAnalyticsRequest` | `google.internal.cloud.code.v1internal.RecordTrajectoryAnalyticsResponse` |
| `RegisterInteraction` | U | `google.internal.cloud.code.v1internal.RegisterInteractionRequest` | `google.internal.cloud.code.v1internal.RegisterInteractionResponse` |
| `RewriteUri` | U | `google.internal.cloud.code.v1internal.RewriteUriRequest` | `google.internal.cloud.code.v1internal.RewriteUriResponse` |
| `SetUserSettings` | U | `google.internal.cloud.code.v1internal.SetUserSettingsRequest` | `google.internal.cloud.code.v1internal.SetUserSettingsResponse` |
| `TabChat` | S | `google.internal.cloud.code.v1internal.TabChatRequest` | `google.internal.cloud.code.v1internal.TabChatResponse` |
| `UploadPerformanceProfile` | U | `google.internal.cloud.code.v1internal.UploadPerformanceProfileRequest` | `google.internal.cloud.code.v1internal.UploadPerformanceProfileResponse` |
| `WriteTrajectoryACLs` | U | `google.internal.cloud.code.v1internal.WriteTrajectoryACLsRequest` | `google.internal.cloud.code.v1internal.WriteTrajectoryACLsResponse` |

### `google.internal.cloud.code.v1internal.PredictionService` (7)

`google/internal/cloud/code/v1internal/prediction_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `ClaimBankedQuotaReset` | U | `google.internal.cloud.code.v1internal.ClaimBankedQuotaResetRequest` | `google.internal.cloud.code.v1internal.ClaimBankedQuotaResetResponse` |
| `CountTokens` | U | `google.internal.cloud.code.v1internal.CountTokensRequest` | `google.internal.cloud.code.v1internal.CountTokensResponse` |
| `FetchAvailableModels` | U | `google.internal.cloud.code.v1internal.FetchAvailableModelsRequest` | `google.internal.cloud.code.v1internal.FetchAvailableModelsResponse` |
| `GenerateContent` | U | `google.internal.cloud.code.v1internal.GenerateContentRequest` | `google.internal.cloud.code.v1internal.GenerateContentResponse` |
| `RetrieveUserQuota` | U | `google.internal.cloud.code.v1internal.RetrieveUserQuotaRequest` | `google.internal.cloud.code.v1internal.RetrieveUserQuotaResponse` |
| `RetrieveUserQuotaSummary` | U | `google.internal.cloud.code.v1internal.RetrieveUserQuotaSummaryRequest` | `google.internal.cloud.code.v1internal.RetrieveUserQuotaSummaryResponse` |
| `StreamGenerateContent` | S | `google.internal.cloud.code.v1internal.GenerateContentRequest` | `google.internal.cloud.code.v1internal.GenerateContentResponse` |

### `google.longrunning.Operations` (5)

`google/longrunning/operations.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CancelOperation` | U | `google.longrunning.CancelOperationRequest` | `google.protobuf.Empty` |
| `DeleteOperation` | U | `google.longrunning.DeleteOperationRequest` | `google.protobuf.Empty` |
| `GetOperation` | U | `google.longrunning.GetOperationRequest` | `google.longrunning.Operation` |
| `ListOperations` | U | `google.longrunning.ListOperationsRequest` | `google.longrunning.ListOperationsResponse` |
| `WaitOperation` | U | `google.longrunning.WaitOperationRequest` | `google.longrunning.Operation` |

### `jetski.product.v1.ConversationService` (5)

`third_party/jetski/product_api_pb/v1/conversation_service.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `CreateConversation` | U | `jetski.product.v1.CreateConversationRequest` | `jetski.product.v1.CreateConversationResponse` |
| `DeleteConversation` | U | `jetski.product.v1.DeleteConversationRequest` | `jetski.product.v1.DeleteConversationResponse` |
| `GetConversation` | U | `jetski.product.v1.GetConversationRequest` | `jetski.product.v1.Conversation` |
| `ListConversations` | U | `jetski.product.v1.ListConversationsRequest` | `jetski.product.v1.ListConversationsResponse` |
| `UpdateConversation` | U | `jetski.product.v1.UpdateConversationRequest` | `jetski.product.v1.Conversation` |

### `s2a.proto.S2AService` (1)

`security/zatar/s2a/proto/s2a.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `SetUpSession` | B | `s2a.proto.SessionReq` | `s2a.proto.SessionResp` |

### `s2a.proto.v2.S2AService` (1)

`third_party/s2a_proto/s2a/proto/v2/s2a.proto`

| Method | Stream | Request | Response |
|---|---|---|---|
| `SetUpSession` | B | `s2a.proto.v2.SessionReq` | `s2a.proto.v2.SessionResp` |

---

## LS 2.43.0 新增已接入 RPC（实测记录）

- 发布元数据：`version = 2.43.0`，`execution_id = 5263520628080640`。
- Standalone 启动：`--https_server_port=<non-zero>` 规避逻辑继续生效，隔离探测 `GetStatus` 返回 `HTTP 200 {}`。

### 1. `exa.language_server_pb.LanguageServerService/ProbeMcpServerAuth` (Unary)
- **Request**：`{"serverUrl": "<absolute https URL>"}`
- **Response**：`{"requirement": "MCP_SERVER_AUTH_REQUIREMENT_UNSPECIFIED" | "MCP_SERVER_AUTH_REQUIREMENT_NONE" | "MCP_SERVER_AUTH_REQUIREMENT_OAUTH"}`（兼容数字枚举 `0 / 1 / 2`；proto3 默认值 `UNSPECIFIED` 时返回 `{}`）。
- **2.43.0 Standalone 实测**：
  - `https://mcp.notion.com/mcp` → `HTTP 200 {"requirement":"MCP_SERVER_AUTH_REQUIREMENT_OAUTH"}`
  - `https://example.com` → `HTTP 200 {}`（视为 `UNSPECIFIED`，桌面端自动回退 HTTP HEAD 探测）
  - `http://127.0.0.1:...` → `HTTP 400 invalid_argument`（LS 2.43.0 校验要求绝对 `https://` URL 且不含 userinfo/fragment；桌面端静默回退 HTTP HEAD 探测）
  - `< 2.43.0` 旧版 LS 返回 `404` / `unimplemented` 时静默回退 HTTP HEAD 探测。

### 2. `exa.language_server_pb.LanguageServerService/GetSuggestedUserInput` (Unary)
- **Request**：`{"cascadeId": "<uuid>"}`
- **Response**：`{"suggestedUserInput": "<string>", "stepIndex": <int32>}`
- **2.43.0 Standalone 实测**：
  - 无建议/空会话 → `HTTP 200 {}`（桌面端解析为 `suggestedUserInput: "", stepIndex: -1, supported: true`）
  - `< 2.43.0` 旧版 LS 返回 `404` / `unimplemented` 时，桌面端返回 `supported: false` 且不抛错弹窗。
  - 有真实登录态及已完成回复对话时的非空 `suggestedUserInput` 形态留待手工联调复测。
