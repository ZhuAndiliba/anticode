//! Routes authenticated Remote Workspace RPC invocations into AntiCode's existing
//! Tauri command handlers without duplicating any business logic.

use super::*;
use anticode::remote_workspace::{BoxFuture, RemoteCommandDispatcher};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::mpsc;

pub struct TauriRemoteDispatcher {
    pub app: AppHandle,
}

fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T> {
    let val = args.get(key).cloned().unwrap_or(Value::Null);
    serde_json::from_value(val).with_context(|| format!("Invalid remote argument '{key}'"))
}

fn opt_arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<Option<T>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone())
            .map(Some)
            .with_context(|| format!("Invalid optional remote argument '{key}'")),
    }
}

fn to_json<T: Serialize>(res: CommandResult<T>) -> Result<Value> {
    match res {
        Ok(val) => Ok(serde_json::to_value(val)?),
        Err(msg) => bail!("{msg}"),
    }
}

fn stream_channel<T: Serialize>(
    stream_tx: Option<mpsc::UnboundedSender<Value>>,
) -> Channel<T> {
    Channel::new(move |body| {
        if let Some(ref tx) = stream_tx {
            let val = match body {
                tauri::ipc::InvokeResponseBody::Json(s) => {
                    serde_json::from_str(&s).unwrap_or(Value::String(s))
                }
                tauri::ipc::InvokeResponseBody::Raw(bytes) => {
                    json!({
                        "raw": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
                    })
                }
            };
            let _ = tx.send(val);
        }
        Ok(())
    })
}

impl RemoteCommandDispatcher for TauriRemoteDispatcher {
    fn dispatch(
        &self,
        command: String,
        args: Value,
        stream_tx: Option<mpsc::UnboundedSender<Value>>,
    ) -> BoxFuture<'_, Result<Value>> {
        let app = self.app.clone();
        Box::pin(async move { dispatch_inner(app, &command, &args, stream_tx).await })
    }
}

async fn dispatch_inner(
    app: AppHandle,
    command: &str,
    args: &Value,
    stream_tx: Option<mpsc::UnboundedSender<Value>>,
) -> Result<Value> {
    let state = app.state::<AppState>();
    match command {
        // Core sidebar, settings, hosts
        "sidebar" => to_json(sidebar(state).await),
        "get_app_settings" => to_json(get_app_settings(state).await),
        "save_app_settings" => to_json(save_app_settings(state, arg(args, "settings")?).await),
        "scan_local_targets" => to_json(scan_local_targets(state).await),
        "save_ssh_host" => to_json(save_ssh_host(app.clone(), state, arg(args, "input")?).await),
        "delete_ssh_host" => to_json(delete_ssh_host(app.clone(), state, arg(args, "alias")?).await),
        "test_ssh_host" => to_json(test_ssh_host(state, arg(args, "alias")?).await),
        "respond_ssh_auth_prompt" => to_json(
            respond_ssh_auth_prompt(
                arg(args, "requestId")?,
                opt_arg(args, "answers")?,
                opt_arg(args, "cancelled")?,
            )
            .await,
        ),
        "app_ssh_public_key" => to_json(app_ssh_public_key(state).await),
        "regenerate_app_ssh_key" => to_json(regenerate_app_ssh_key(state).await),
        "list_known_hosts" => to_json(list_known_hosts(state).await),
        "trust_ssh_host_key" => to_json(
            trust_ssh_host_key(
                state,
                arg(args, "hostname")?,
                arg(args, "port")?,
                arg(args, "publicKey")?,
            )
            .await,
        ),
        "remove_known_host" => to_json(remove_known_host(state, arg(args, "endpoint")?).await),

        // LS management
        "ls_status" => to_json(ls_status(state, arg(args, "host")?).await),
        "ls_fetch_official_releases" => to_json(ls_fetch_official_releases(state).await),
        "ls_install" => to_json(
            ls_install(
                state,
                arg(args, "host")?,
                arg(args, "version")?,
                opt_arg(args, "executionId")?,
                stream_channel(stream_tx),
            )
            .await,
        ),
        "ls_import_official" => to_json(
            ls_import_official(
                state,
                arg(args, "host")?,
                arg(args, "candidatePath")?,
                opt_arg(args, "version")?,
            )
            .await,
        ),
        "ls_activate" => to_json(ls_activate(state, arg(args, "host")?, arg(args, "version")?).await),
        "ls_uninstall" => to_json(ls_uninstall(state, arg(args, "host")?, arg(args, "version")?).await),
        "ls_set_custom_path" => {
            to_json(ls_set_custom_path(state, arg(args, "host")?, opt_arg(args, "path")?).await)
        }

        // Projects & workspaces
        "add_project" => to_json(add_project(app.clone(), state, arg(args, "host")?, arg(args, "path")?).await),
        "hide_project" => to_json(hide_project(app.clone(), state, arg(args, "host")?, arg(args, "path")?).await),
        "unhide_project" => to_json(unhide_project(app.clone(), state, arg(args, "host")?, arg(args, "path")?).await),
        "list_host_projects" => to_json(list_host_projects(state, arg(args, "host")?).await),
        "list_host_workspaces" => to_json(list_host_workspaces(state, arg(args, "host")?).await),
        "list_host_directories" => to_json(
            list_host_directories(
                state,
                arg(args, "host")?,
                opt_arg(args, "path")?,
                opt_arg(args, "includeHidden")?,
                opt_arg(args, "limit")?,
            )
            .await,
        ),
        "create_workspace" => to_json(
            create_workspace(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "paths")?,
                opt_arg(args, "name")?,
                opt_arg(args, "primaryPath")?,
            )
            .await,
        ),
        "rename_workspace" => to_json(
            rename_workspace(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "workspaceId")?,
                arg(args, "name")?,
            )
            .await,
        ),
        "add_workspace_dir" => to_json(
            add_workspace_dir(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "workspaceId")?,
                arg(args, "path")?,
            )
            .await,
        ),
        "remove_workspace_dir" => to_json(
            remove_workspace_dir(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "workspaceId")?,
                arg(args, "path")?,
            )
            .await,
        ),
        "set_workspace_primary_dir" => to_json(
            set_workspace_primary_dir(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "workspaceId")?,
                arg(args, "path")?,
            )
            .await,
        ),
        "delete_workspace" => to_json(
            delete_workspace(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "workspaceId")?,
                opt_arg(args, "hidePaths")?,
            )
            .await,
        ),

        // Host lifecycle & auth
        "connect" => to_json(connect(state, arg(args, "host")?, opt_arg(args, "isolated")?).await),
        "disconnect" => to_json(disconnect(state, arg(args, "host")?).await),
        "host_status" => to_json(host_status(state, arg(args, "host")?).await),
        "get_ls_memory_usage" => to_json(get_ls_memory_usage(state, arg(args, "host")?).await),
        "restart_ls_smoothly" => {
            to_json(restart_ls_smoothly(state, arg(args, "host")?, opt_arg(args, "force")?).await)
        }
        "check_official_conflict" => to_json(check_official_conflict(state, arg(args, "host")?).await),
        "stop_official_conflict" => {
            to_json(stop_official_conflict(state, arg(args, "host")?, arg(args, "pid")?).await)
        }
        "upgrade_language_server" => to_json(upgrade_language_server(state, arg(args, "host")?).await),
        "account_auth_status" => to_json(account_auth_status(state, arg(args, "host")?).await),
        "start_account_login" => to_json(
            start_account_login(
                app.clone(),
                state,
                arg(args, "host")?,
                false,
                opt_arg(args, "preferAuthCode")?,
            )
            .await,
        ),
        "switch_account_login_to_code" => {
            to_json(switch_account_login_to_code(app.clone(), state, arg(args, "host")?, false).await)
        }
        "submit_account_login_code" => {
            to_json(submit_account_login_code(app.clone(), state, arg(args, "host")?, arg(args, "code")?).await)
        }
        "cancel_account_login" => to_json(cancel_account_login(state, arg(args, "host")?).await),
        "logout_account" => to_json(logout_account(app.clone(), state, arg(args, "host")?).await),
        "submit_login" => to_json(submit_login(state, arg(args, "host")?, arg(args, "callback")?).await),

        // Models, quota, usage, pricing
        "model_catalog" => to_json(model_catalog(state, arg(args, "host")?).await),
        "get_user_quota" => to_json(get_user_quota(state, arg(args, "host")?).await),
        "get_usage_dashboard" => {
            to_json(get_usage_dashboard(state, arg(args, "host")?, opt_arg(args, "forceRefresh")?).await)
        }
        "get_pricing_catalog" => to_json(get_pricing_catalog(state, opt_arg(args, "forceRefresh")?).await),
        "get_custom_pricing" => to_json(get_custom_pricing(state).await),
        "save_custom_pricing_rate" => to_json(
            save_custom_pricing_rate(
                state,
                arg(args, "model")?,
                arg(args, "input")?,
                arg(args, "cache")?,
                arg(args, "output")?,
            )
            .await,
        ),
        "delete_custom_pricing_rate" => {
            to_json(delete_custom_pricing_rate(state, arg(args, "model")?).await)
        }

        // Conversations, chat, streaming, approvals, diffs
        "list_conversations" => to_json(
            list_conversations(
                app.clone(),
                state,
                arg(args, "host")?,
                opt_arg(args, "project")?,
                opt_arg(args, "forceRefresh")?,
            )
            .await,
        ),
        "load_conversation" => to_json(
            load_conversation(
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                opt_arg(args, "project")?,
            )
            .await,
        ),
        "update_conversation" => to_json(
            update_conversation(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                opt_arg(args, "title")?,
                opt_arg(args, "pinned")?,
                opt_arg(args, "archived")?,
                opt_arg(args, "starred")?,
            )
            .await,
        ),
        "set_conversation_approval_policy" => to_json(
            set_conversation_approval_policy(
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                arg(args, "effectivePolicy")?,
            )
            .await,
        ),
        "search_conversations" => {
            to_json(search_conversations(state, arg(args, "host")?, arg(args, "query")?).await)
        }
        "search_conversation_bodies" => {
            to_json(search_conversation_bodies(state, arg(args, "host")?, arg(args, "query")?).await)
        }
        "delete_conversation" => {
            to_json(delete_conversation(app.clone(), state, arg(args, "host")?, arg(args, "cascadeId")?).await)
        }
        "subscribe_conversation" => to_json(
            subscribe_conversation_remote(
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                opt_arg(args, "project")?,
                opt_arg(args, "roots")?,
                stream_channel(stream_tx),
            )
            .await,
        ),
        "unsubscribe_conversation" => {
            to_json(unsubscribe_conversation_remote(state, opt_arg(args, "subscriptionId")?).await)
        }
        "dispatch_message" => to_json(
            dispatch_message(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "model")?,
                arg(args, "text")?,
                opt_arg(args, "cascadeId")?,
                opt_arg(args, "images")?,
                opt_arg(args, "effort")?,
                opt_arg(args, "workspaceId")?,
                opt_arg(args, "workspacePaths")?,
                opt_arg(args, "approvalPolicy")?,
            )
            .await,
        ),
        "send_message" => to_json(
            send_message(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "model")?,
                arg(args, "text")?,
                opt_arg(args, "cascadeId")?,
                opt_arg(args, "images")?,
                opt_arg(args, "effort")?,
                opt_arg(args, "ephemeral")?,
                opt_arg(args, "workspaceId")?,
                opt_arg(args, "workspacePaths")?,
                stream_channel(stream_tx),
            )
            .await,
        ),
        "edit_and_resend" => to_json(
            edit_and_resend(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                arg(args, "stepIndex")?,
                arg(args, "text")?,
                arg(args, "model")?,
                opt_arg(args, "project")?,
                opt_arg(args, "images")?,
                opt_arg(args, "effort")?,
                opt_arg(args, "approvalPolicy")?,
                stream_channel(stream_tx),
            )
            .await,
        ),
        "fork_conversation" => to_json(
            fork_conversation(
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                opt_arg(args, "stepIndex")?,
            )
            .await,
        ),
        "get_suggested_user_input" => to_json(
            get_suggested_user_input(state, arg(args, "host")?, arg(args, "cascadeId")?).await,
        ),
        "move_conversation_project" => to_json(
            move_conversation_project(
                app.clone(),
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                arg(args, "projectPath")?,
                opt_arg(args, "workspaceId")?,
                opt_arg(args, "workspacePaths")?,
            )
            .await,
        ),
        "export_conversation_markdown" => to_json(
            export_conversation_markdown(
                state,
                arg(args, "host")?,
                arg(args, "cascadeId")?,
                opt_arg(args, "title")?,
                opt_arg(args, "includeTools")?,
            )
            .await,
        ),
        "get_slash_commands" => {
            to_json(get_slash_commands(state, arg(args, "host")?, opt_arg(args, "project")?).await)
        }
        "diagnose_error_zh" => {
            let raw: String = arg(args, "rawError")?;
            Ok(serde_json::to_value(chat_ops::diagnose_error_zh(&raw))?)
        }
        "load_btw_threads" => to_json(load_btw_threads(app.clone(), arg(args, "cascadeId")?).await),
        "save_btw_threads" => {
            to_json(save_btw_threads(app.clone(), arg(args, "cascadeId")?, arg(args, "threads")?).await)
        }
        "cancel_chat" => to_json(
            cancel_chat(state, arg(args, "host")?, arg(args, "project")?, opt_arg(args, "cascadeId")?).await,
        ),
        "respond_approval" => to_json(
            respond_approval(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                opt_arg(args, "cascadeId")?,
                arg(args, "response")?,
            )
            .await,
        ),
        "get_diffs" => to_json(
            get_diffs(state, arg(args, "host")?, arg(args, "project")?, opt_arg(args, "roots")?).await,
        ),
        "discard_diff" => to_json(
            discard_diff(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "diffs")?,
                opt_arg(args, "roots")?,
            )
            .await,
        ),

        // Swarm
        "swarm_snapshot" => to_json(
            swarm_snapshot(state, arg(args, "host")?, arg(args, "project")?, opt_arg(args, "cascadeId")?).await,
        ),
        "swarm_transcript" => to_json(
            swarm_transcript(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                opt_arg(args, "cascadeId")?,
                arg(args, "member")?,
            )
            .await,
        ),
        "swarm_stop" => to_json(
            swarm_stop(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                opt_arg(args, "cascadeId")?,
                arg(args, "member")?,
            )
            .await,
        ),

        // Project files & search
        "list_project_dir" => to_json(
            list_project_dir(state, arg(args, "host")?, arg(args, "project")?, arg(args, "path")?).await,
        ),
        "read_project_file" => to_json(
            read_project_file(state, arg(args, "host")?, arg(args, "project")?, arg(args, "path")?).await,
        ),
        "read_project_file_binary" => to_json(
            read_project_file_binary(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                opt_arg(args, "maxBytes")?,
            )
            .await,
        ),
        "save_project_file" => to_json(
            save_project_file(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                arg(args, "content")?,
                arg(args, "previous")?,
            )
            .await,
        ),
        "create_project_entry" => to_json(
            create_project_entry(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                arg(args, "name")?,
                arg(args, "directory")?,
            )
            .await,
        ),
        "rename_project_entry" => to_json(
            rename_project_entry(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                arg(args, "name")?,
                arg(args, "directory")?,
            )
            .await,
        ),
        "delete_project_entry" => to_json(
            delete_project_entry(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                arg(args, "directory")?,
            )
            .await,
        ),
        "search_file_candidates" => to_json(
            search_file_candidates(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "query")?,
                arg(args, "refresh")?,
                opt_arg(args, "roots")?,
            )
            .await,
        ),
        "search_workspace" => to_json(
            search_workspace(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "query")?,
                opt_arg(args, "caseSensitive")?,
                opt_arg(args, "isRegex")?,
                opt_arg(args, "maxResults")?,
                opt_arg(args, "roots")?,
            )
            .await,
        ),
        "replace_in_workspace" => to_json(
            replace_in_workspace(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "query")?,
                arg(args, "replacement")?,
                opt_arg(args, "paths")?,
                opt_arg(args, "caseSensitive")?,
            )
            .await,
        ),
        "reveal_in_explorer" | "open_in_external_editor" => {
            bail!("当前处于远程连接模式，暂不支持在宿主机打开本地文件管理器或外部编辑器。")
        }

        // Git
        "git_status" => to_json(git_status(state, arg(args, "host")?, arg(args, "project")?).await),
        "git_file_diff" => to_json(
            git_file_diff(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                arg(args, "staged")?,
            )
            .await,
        ),
        "git_stage" => {
            to_json(git_stage(state, arg(args, "host")?, arg(args, "project")?, arg(args, "paths")?).await)
        }
        "git_unstage" => {
            to_json(git_unstage(state, arg(args, "host")?, arg(args, "project")?, arg(args, "paths")?).await)
        }
        "git_discard_file" => to_json(
            git_discard_file(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "path")?,
                opt_arg(args, "untracked")?,
            )
            .await,
        ),
        "git_commit" => {
            to_json(git_commit(state, arg(args, "host")?, arg(args, "project")?, arg(args, "message")?).await)
        }
        "git_branches" => to_json(git_branches(state, arg(args, "host")?, arg(args, "project")?).await),
        "git_checkout" => to_json(
            git_checkout(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "branch")?,
                opt_arg(args, "create")?,
            )
            .await,
        ),
        "git_push" => to_json(git_push(state, arg(args, "host")?, arg(args, "project")?).await),
        "git_pull" => to_json(git_pull(state, arg(args, "host")?, arg(args, "project")?).await),
        "git_log" => {
            to_json(git_log(state, arg(args, "host")?, arg(args, "project")?, opt_arg(args, "limit")?).await)
        }
        "git_commit_files" => to_json(
            git_commit_files(state, arg(args, "host")?, arg(args, "project")?, arg(args, "hash")?).await,
        ),
        "git_commit_file_diff" => to_json(
            git_commit_file_diff(
                state,
                arg(args, "host")?,
                arg(args, "project")?,
                arg(args, "hash")?,
                arg(args, "path")?,
            )
            .await,
        ),
        "git_stash_list" => to_json(git_stash_list(state, arg(args, "host")?, arg(args, "project")?).await),
        "git_stash_apply" => {
            to_json(git_stash_apply(state, arg(args, "host")?, arg(args, "project")?, arg(args, "index")?).await)
        }
        "git_stash_drop" => {
            to_json(git_stash_drop(state, arg(args, "host")?, arg(args, "project")?, arg(args, "index")?).await)
        }

        // Terminal (streaming + multi-subscriber attach)
        "terminal_open" => to_json(
            terminal_open(
                state,
                arg(args, "host")?,
                opt_arg(args, "cwd")?,
                arg(args, "cols")?,
                arg(args, "rows")?,
                stream_channel(stream_tx),
            )
            .await,
        ),
        "terminal_attach" => {
            let id: String = arg(args, "id")?;
            let (backlog, mut rx) = state.terminals.attach(&id).await?;
            if let Some(tx) = stream_tx {
                if !backlog.is_empty() {
                    let _ = tx.send(json!({ "type": "output", "data": backlog }));
                }
                tokio::spawn(async move {
                    while let Ok(ev) = rx.recv().await {
                        if let Ok(val) = serde_json::to_value(&ev)
                            && tx.send(val).is_err()
                        {
                            break;
                        }
                    }
                });
            }
            Ok(Value::Null)
        }
        "terminal_write" => to_json(terminal_write(state, arg(args, "id")?, arg(args, "data")?).await),
        "terminal_resize" => {
            to_json(terminal_resize(state, arg(args, "id")?, arg(args, "cols")?, arg(args, "rows")?).await)
        }
        "terminal_close" => to_json(terminal_close(state, arg(args, "id")?).await),

        // Customizations, drafts, diagnostics, previews
        "list_customizations" => to_json(list_customizations(state, arg(args, "host")?).await),
        "get_marketplace_customization" => to_json(
            get_marketplace_customization(
                state,
                arg(args, "host")?,
                arg(args, "catalogId")?,
                opt_arg(args, "includePreview")?,
            )
            .await,
        ),
        "install_marketplace_customization" => to_json(
            install_marketplace_customization(
                state,
                arg(args, "host")?,
                arg(args, "catalogId")?,
                opt_arg(args, "bundleId")?,
            )
            .await,
        ),
        "list_plugin_auth_providers" => to_json(
            list_plugin_auth_providers(
                state,
                arg(args, "host")?,
                opt_arg(args, "pluginId")?,
                opt_arg(args, "syncRemoteSignIns")?,
            )
            .await,
        ),
        "start_plugin_auth_sign_in" => {
            let _open_browser: Option<bool> = opt_arg(args, "openBrowser")?;
            to_json(
                start_plugin_auth_sign_in_inner(
                    app.clone(),
                    state,
                    arg(args, "host")?,
                    arg(args, "pluginId")?,
                    arg(args, "provider")?,
                    opt_arg(args, "accountId")?,
                    opt_arg(args, "addAccount")?,
                    Some(false),
                    true,
                )
                .await,
            )
        }
        "submit_plugin_auth_secret" => to_json(
            submit_plugin_auth_secret(
                state,
                arg(args, "host")?,
                arg(args, "pluginId")?,
                arg(args, "provider")?,
                arg(args, "secret")?,
                opt_arg(args, "accountId")?,
                opt_arg(args, "addAccount")?,
            )
            .await,
        ),
        "sign_out_plugin_auth_provider" => to_json(
            sign_out_plugin_auth_provider(
                state,
                arg(args, "host")?,
                arg(args, "pluginId")?,
                arg(args, "provider")?,
                opt_arg(args, "accountId")?,
            )
            .await,
        ),
        "set_default_plugin_auth_account" => to_json(
            set_default_plugin_auth_account(
                state,
                arg(args, "host")?,
                arg(args, "pluginId")?,
                arg(args, "provider")?,
                arg(args, "accountId")?,
            )
            .await,
        ),
        "toggle_mcp_server" => {
            to_json(toggle_mcp_server(state, arg(args, "host")?, arg(args, "name")?, arg(args, "enabled")?).await)
        }
        "read_customization_file" => {
            to_json(read_customization_file(state, arg(args, "host")?, arg(args, "path")?).await)
        }
        "write_customization_file" => to_json(
            write_customization_file(state, arg(args, "host")?, arg(args, "path")?, arg(args, "content")?).await,
        ),
        "create_customization_item" => to_json(
            create_customization_item(
                state,
                arg(args, "host")?,
                arg(args, "kind")?,
                arg(args, "name")?,
                arg(args, "content")?,
            )
            .await,
        ),
        "probe_mcp_server" => {
            to_json(probe_mcp_server(state, arg(args, "host")?, arg(args, "command")?, opt_arg(args, "args")?).await)
        }
        "load_composer_drafts" => to_json(load_composer_drafts(app.clone(), state).await),
        "save_composer_drafts" => to_json(
            save_composer_drafts(
                app.clone(),
                state,
                arg(args, "expectedRevision")?,
                arg(args, "store")?,
            )
            .await,
        ),
        "composer_draft_revision" => to_json(composer_draft_revision(app.clone(), state).await),
        "clear_composer_drafts" => {
            to_json(clear_composer_drafts(app.clone(), state, arg(args, "expectedRevision")?).await)
        }
        "get_storage_stats" => to_json(get_storage_stats(app.clone(), state).await),
        "clear_app_caches" => to_json(
            clear_app_caches(
                app.clone(),
                state,
                arg(args, "clearLogs")?,
                arg(args, "clearConversationCache")?,
                arg(args, "clearSnapshots")?,
            )
            .await,
        ),
        "scan_orphan_conversations" => to_json(scan_orphan_conversations(state, arg(args, "host")?).await),
        "snapshot_conversation_index" => {
            to_json(snapshot_conversation_index(app.clone(), state, arg(args, "host")?).await)
        }
        "read_app_log_tail" => to_json(read_app_log_tail(opt_arg(args, "lines")?).await),
        "read_task_log_tail" => to_json(
            read_task_log_tail(state, arg(args, "host")?, arg(args, "path")?, opt_arg(args, "maxBytes")?).await,
        ),
        "read_inline_image" => to_json(
            read_inline_image(state, arg(args, "host")?, arg(args, "path")?, opt_arg(args, "project")?).await,
        ),
        "read_artifact_file" => to_json(read_artifact_file(state, arg(args, "host")?, arg(args, "path")?).await),
        "read_html_preview" => to_json(
            read_html_preview(state, arg(args, "host")?, arg(args, "path")?, opt_arg(args, "project")?).await,
        ),
        "get_app_log_path" => to_json(get_app_log_path().await),
        "get_active_stream_count" => Ok(json!(state.active_streams.load(Ordering::SeqCst))),

        // Plugins & Mobile Link
        "plugin_list" => to_json(plugin_list(state).await),
        "plugin_enable" => to_json(plugin_enable(state, arg(args, "pluginId")?).await),
        "plugin_disable" => to_json(plugin_disable(state, arg(args, "pluginId")?).await),
        "plugin_get_settings" => to_json(plugin_get_settings(state, arg(args, "pluginId")?).await),
        "plugin_set_settings" => {
            to_json(plugin_set_settings(state, arg(args, "pluginId")?, arg(args, "patch")?).await)
        }
        "plugin_invoke_capability" => to_json(
            plugin_invoke_capability(
                state,
                arg(args, "pluginId")?,
                arg(args, "capability")?,
                opt_arg(args, "params")?,
            )
            .await,
        ),
        "mobile_link_status" => to_json(mobile_link_status(state).await),
        "remote_workspace_get_handoff_snapshot" => {
            let snap = state.remote_workspace.get_handoff_snapshot().await?;
            Ok(serde_json::to_value(snap)?)
        }
        "remote_workspace_save_handoff_snapshot" => {
            state
                .remote_workspace
                .save_handoff_snapshot(arg(args, "snapshot")?)
                .await?;
            Ok(Value::Null)
        }

        // Built-in Browser subsystem (remote media frames bypass JSON control_rx via WSS BinaryPacket)
        "browser_runtime_status" => to_json(browser_runtime_status(state).await),
        "browser_runtime_install" => to_json(
            browser_runtime_install(
                state,
                opt_arg(args, "mirrorMode")?,
                stream_channel(stream_tx),
            )
            .await,
        ),
        "browser_runtime_cancel_install" => to_json(browser_runtime_cancel_install(state).await),
        "browser_runtime_set_custom_path" => {
            to_json(browser_runtime_set_custom_path(state, opt_arg(args, "path")?).await)
        }
        "browser_profile_clear" => {
            to_json(browser_profile_clear(state, arg(args, "mode")?).await)
        }
        // Remote workspace clients always stream headless Chrome tabs from the host rather than
        // opening OS-native child WebViews on the host's physical display.
        "browser_session_set" => {
            let session_key: String = arg(args, "sessionKey")?;
            Ok(serde_json::to_value(
                state.browser.set_active_session_for_engine(
                    crate::browser::BrowserEngineMode::Chrome,
                    &session_key,
                ),
            )?)
        }
        "browser_session_migrate" => {
            let from_session_key: String = arg(args, "fromSessionKey")?;
            let to_session_key: String = arg(args, "toSessionKey")?;
            Ok(serde_json::to_value(
                state.browser.migrate_session_for_engine(
                    crate::browser::BrowserEngineMode::Chrome,
                    &from_session_key,
                    &to_session_key,
                ),
            )?)
        }
        "browser_tab_list" => {
            let session_key: Option<String> = opt_arg(args, "sessionKey")?;
            Ok(serde_json::to_value(
                state.browser.list_tabs_for_engine(
                    crate::browser::BrowserEngineMode::Chrome,
                    session_key.as_deref(),
                ),
            )?)
        }
        "browser_tab_create" => {
            let url: Option<String> = opt_arg(args, "url")?;
            let viewport: Option<crate::browser::TabViewportInput> = opt_arg(args, "viewport")?;
            let session_key: Option<String> = opt_arg(args, "sessionKey")?;
            let tab = state
                .browser
                .create_tab_for_engine(
                    crate::browser::BrowserEngineMode::Chrome,
                    url,
                    viewport,
                    session_key,
                )
                .await?;
            register_browser_mcp_for_connected_hosts(&state).await;
            Ok(serde_json::to_value(tab)?)
        }
        "browser_tab_close" => to_json(browser_tab_close(state, arg(args, "tabId")?).await),
        "browser_tab_activate" => to_json(browser_tab_activate(state, arg(args, "tabId")?).await),
        "browser_tab_navigate" => to_json(
            browser_tab_navigate(
                state,
                arg(args, "tabId")?,
                arg(args, "action")?,
                opt_arg(args, "url")?,
            )
            .await,
        ),
        "browser_tab_resize" => to_json(
            browser_tab_resize(
                state,
                arg(args, "tabId")?,
                arg(args, "width")?,
                arg(args, "height")?,
                arg(args, "dpr")?,
                opt_arg(args, "mobile")?,
            )
            .await,
        ),
        "browser_stream_subscribe" => {
            let tab_id: String = arg(args, "tabId")?;
            let quality_preset: Option<String> = opt_arg(args, "qualityPreset")?;
            let info = state
                .browser
                .subscribe_remote_stream(
                    &tab_id,
                    quality_preset.as_deref(),
                    Arc::clone(&state.remote_workspace),
                )
                .await?;
            Ok(json!({ "streamId": info.stream_id }))
        }
        "browser_stream_unsubscribe" => {
            to_json(browser_stream_unsubscribe(state, arg(args, "streamId")?).await)
        }
        "browser_input_mouse" => to_json(
            browser_input_mouse(
                state,
                arg(args, "tabId")?,
                arg(args, "eventType")?,
                arg(args, "button")?,
                opt_arg(args, "buttons")?,
                opt_arg(args, "clickCount")?,
                opt_arg(args, "modifiers")?,
                arg(args, "x")?,
                arg(args, "y")?,
            )
            .await,
        ),
        "browser_input_key" => to_json(
            browser_input_key(
                state,
                arg(args, "tabId")?,
                arg(args, "eventType")?,
                arg(args, "key")?,
                arg(args, "code")?,
                opt_arg(args, "windowsVirtualKeyCode")?,
                opt_arg(args, "modifiers")?,
                opt_arg(args, "text")?,
                opt_arg(args, "semanticCommand")?,
            )
            .await,
        ),
        "browser_input_ime_insert" => {
            to_json(browser_input_ime_insert(state, arg(args, "tabId")?, arg(args, "text")?).await)
        }
        "browser_input_clipboard" => to_json(
            browser_input_clipboard(
                state,
                arg(args, "tabId")?,
                arg(args, "op")?,
                opt_arg(args, "text")?,
            )
            .await,
        ),
        "browser_devtools_subscribe" => to_json(
            browser_devtools_subscribe(state, arg(args, "tabId")?, stream_channel(stream_tx)).await,
        ),
        "browser_devtools_unsubscribe" => {
            to_json(browser_devtools_unsubscribe(state, arg(args, "subscriptionId")?).await)
        }
        "browser_network_body" => to_json(
            browser_network_body(state, arg(args, "tabId")?, arg(args, "requestId")?).await,
        ),
        "browser_control_takeover" => to_json(
            browser_control_takeover(state, arg(args, "tabId")?, opt_arg(args, "reason")?).await,
        ),
        "browser_control_release" => {
            to_json(browser_control_release(state, arg(args, "tabId")?).await)
        }
        "browser_control_status" => {
            to_json(browser_control_status(state, arg(args, "tabId")?).await)
        }
        "browser_control_release_session" => {
            to_json(browser_control_release_session(state, arg(args, "sessionKey")?).await)
        }
        "browser_control_end_ai_lease" => {
            to_json(browser_control_end_ai_lease(state, arg(args, "sessionKey")?).await)
        }
        "browser_element_picker_set" => to_json(
            browser_element_picker_set(state, arg(args, "tabId")?, arg(args, "enabled")?).await,
        ),
        "browser_ssh_forward_open" => to_json(
            browser_ssh_forward_open(state, arg(args, "host")?, arg(args, "remotePort")?).await,
        ),
        "browser_ssh_forward_stop" => to_json(
            browser_ssh_forward_stop(state, arg(args, "host")?, arg(args, "remotePort")?).await,
        ),
        other => bail!("远程宿主机不支持命令：{other}"),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    fn extract_dispatched_commands(src: &str) -> Vec<&str> {
        let body = src
            .split_once("async fn dispatch_inner(")
            .map(|(_, rest)| rest)
            .unwrap_or("");
        let match_body = body
            .split_once("match command {")
            .map(|(_, rest)| rest)
            .unwrap_or("");
        let mut cmds = Vec::new();
        for line in match_body.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("other =>") {
                break;
            }
            if !trimmed.starts_with('"') || !trimmed.contains("=>") {
                continue;
            }
            let arm_lhs = trimmed.split_once("=>").map(|(lhs, _)| lhs).unwrap_or("");
            for part in arm_lhs.split('|') {
                let p = part.trim();
                if let Some(name) = p.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                    cmds.push(name);
                }
            }
        }
        cmds
    }

    fn extract_invoke_handler_commands(main_src: &str) -> HashSet<&str> {
        let after = main_src
            .split_once("tauri::generate_handler![")
            .map(|(_, rest)| rest)
            .unwrap_or("");
        let block = after.split_once("])").map(|(b, _)| b).unwrap_or("");
        block
            .lines()
            .filter_map(|line| {
                let trimmed = line.trim().trim_end_matches(',');
                if trimmed.is_empty() || trimmed.starts_with("//") {
                    None
                } else {
                    Some(trimmed)
                }
            })
            .collect()
    }

    #[test]
    fn remote_dispatch_registers_required_commands_without_duplicates() {
        let dispatch_src = include_str!("remote_dispatch.rs");
        let main_src = include_str!("main.rs");

        let dispatched = extract_dispatched_commands(dispatch_src);
        let registered = extract_invoke_handler_commands(main_src);

        // No duplicate arms in remote_dispatch
        let mut seen = HashSet::new();
        for &cmd in &dispatched {
            assert!(
                seen.insert(cmd),
                "Duplicate remote_dispatch route for '{cmd}'"
            );
        }

        // Key LS 2.43 and core commands must exist in both invoke_handler! and remote_dispatch
        for required in [
            "probe_mcp_server",
            "get_marketplace_customization",
            "install_marketplace_customization",
            "list_plugin_auth_providers",
            "start_plugin_auth_sign_in",
            "submit_plugin_auth_secret",
            "sign_out_plugin_auth_provider",
            "set_default_plugin_auth_account",
            "get_suggested_user_input",
            "fork_conversation",
            "get_slash_commands",
            "ls_status",
            "ls_fetch_official_releases",
            "read_project_file_binary",
            "list_host_directories",
            "set_conversation_approval_policy",
            "browser_runtime_status",
            "browser_runtime_install",
            "browser_session_set",
            "browser_session_migrate",
            "browser_tab_list",
            "browser_tab_create",
            "browser_tab_navigate",
            "browser_stream_subscribe",
            "browser_stream_unsubscribe",
            "browser_devtools_subscribe",
            "browser_devtools_unsubscribe",
            "browser_control_takeover",
            "browser_control_release",
            "browser_control_release_session",
            "browser_control_end_ai_lease",
            "browser_element_picker_set",
            "browser_ssh_forward_open",
        ] {
            assert!(
                seen.contains(required),
                "remote_dispatch is missing required command '{required}'"
            );
            assert!(
                registered.contains(required),
                "main.rs invoke_handler! is missing required command '{required}'"
            );
        }
        assert!(
            !seen.contains("remote_workspace_disconnect_client"),
            "remote_workspace_disconnect_client must remain host-local only"
        );
        assert!(
            registered.contains("remote_workspace_disconnect_client"),
            "main.rs invoke_handler! is missing remote_workspace_disconnect_client"
        );

        // Every dispatched command (except host-internal remote helpers) must exist in invoke_handler!
        let internal_only: HashSet<&str> = [
            "terminal_attach",
            "remote_workspace_get_handoff_snapshot",
            "remote_workspace_save_handoff_snapshot",
        ]
        .into_iter()
        .collect();
        for &cmd in &dispatched {
            if internal_only.contains(cmd) {
                continue;
            }
            assert!(
                registered.contains(cmd),
                "remote_dispatch route '{cmd}' is not registered in main.rs invoke_handler!"
            );
        }
    }
}
