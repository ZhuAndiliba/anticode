//! Unified, fail-closed approval policy engine shared across Desktop, Mobile Link,
//! and host-side MCP/browser security guards.
//!
//! Security fixes enforced here (V1–V6):
//! - V1: Removes fail-open `return true` fallback under `auto_safe` for legacy/browser variants.
//! - V2: Removes blanket `"mcp"` auto-approval under `auto_safe`; only `anticode-browser` L0
//!   read-only MCP tools auto-approve by default.
//! - V3: Blocks `deploy` (alongside `askQuestion` and `elicitation`) under ALL policies including
//!   `auto_all` / `bypassPermissions`.
//! - V4: Aligns Mobile Link `acceptEdits` (`auto_safe`) with Desktop high-risk & browser rules.
//! - V5: Enforces Permissions V2 `permission_action` allowlist & `shell_name` rejection in Rust.
//! - V6: Classifies approvals using structured `mcp_server`, `mcp_tool`, and `target_url` metadata.
//!
//! Decision 2 support:
//! Under `auto_safe`, if the user explicitly opts into "本会话浏览器全自动放行"
//! (`ApprovalDecisionOptions { browser_session_auto_allow: true }`), all `anticode-browser` L1
//! interaction tools, L2 `browser_eval`, and legacy page-browsing variants auto-approve for that
//! conversation across both `localhost` and external sites. L3 SSRF/protocol/control-port blocks
//! and `BrowserControlLock` remain unconditionally enforced inside the host browser engine.

use crate::chat::PendingApproval;
use serde::{Deserialize, Serialize};

pub const BROWSER_MCP_SERVER_NAME: &str = "anticode-browser";

/// Structured user-interaction variants that must NEVER be auto-approved under any policy
/// (including `auto_all` / `bypassPermissions`).
pub const NON_AUTO_APPROVABLE_VARIANTS: &[&str] = &["askQuestion", "deploy", "elicitation"];

/// Built-in `anticode-browser` L0 pure read-only MCP tools (7 tools).
/// Safe to auto-approve under `auto_safe` (still gated by HumanTakeover lock in host).
pub const BROWSER_L0_READONLY_MCP_TOOLS: &[&str] = &[
    "browser_state",
    "browser_snapshot",
    "browser_dom_query",
    "browser_wait",
    "browser_screenshot",
    "browser_console",
    "browser_network",
];

/// Built-in `anticode-browser` L1 page-interaction MCP tools (5 tools).
pub const BROWSER_L1_INTERACTION_MCP_TOOLS: &[&str] = &[
    "browser_tabs",
    "browser_navigate",
    "browser_click",
    "browser_type",
    "browser_scroll",
];

/// Built-in `anticode-browser` L2 script-execution MCP tools (1 tool).
pub const BROWSER_L2_EXEC_MCP_TOOLS: &[&str] = &["browser_eval"];

/// Legacy LS browser variants that require manual confirmation under `auto_safe` unless
/// `browser_session_auto_allow` is enabled for the current conversation.
pub const LEGACY_BROWSER_INTERACTION_VARIANTS: &[&str] = &[
    "openBrowserUrl",
    "executeBrowserJavascript",
    "captureBrowserScreenshot",
    "clickBrowserPixel",
    "browserAction",
];

/// Legacy LS browser setup variants that always require confirmation under `auto_safe`.
pub const LEGACY_BROWSER_SETUP_VARIANTS: &[&str] = &["openBrowserSetup", "confirmBrowserSetup"];

/// Explicit fail-closed allowlist for non-MCP legacy variants under `auto_safe`.
pub const AUTO_SAFE_LEGACY_VARIANTS: &[&str] = &["filePermission", "readUrlContent"];

/// Explicit fail-closed allowlist for Permissions V2 (`variant == "permission"`) actions under
/// `auto_safe` when no shell execution is involved. Blanket `"mcp"` is intentionally excluded.
pub const AUTO_SAFE_PERMISSION_ACTIONS: &[&str] = &[
    "read_file",
    "write_file",
    "edit_file",
    "list_dir",
    "view_file",
    "search",
    "grep",
    "find",
    "read_url",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrowserToolRiskTier {
    L0ReadOnly,
    L1Interact,
    L2CodeExec,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionOptions {
    /// Decision 2: under `auto_safe`, allows built-in browser L1/L2 actions for the current
    /// conversation without repeated prompts (never affects `ask`, non-browser MCPs, shell
    /// commands, `deploy`/`askQuestion`/`elicitation`, or L3 hard blocks).
    #[serde(default)]
    pub browser_session_auto_allow: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    pub auto_approve: bool,
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser_tier: Option<BrowserToolRiskTier>,
    pub supports_browser_session_auto_allow: bool,
}

/// Normalizes Desktop (`ask` | `auto_safe` | `auto_all`) and Mobile (`default` | `acceptEdits` |
/// `bypassPermissions`) policy tokens into canonical `"ask" | "auto_safe" | "auto_all"`.
pub fn normalize_policy(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto_all" | "bypasspermissions" => "auto_all",
        "auto_safe" | "acceptedits" => "auto_safe",
        _ => "ask",
    }
}

pub fn is_non_auto_approvable_variant(variant: &str) -> bool {
    NON_AUTO_APPROVABLE_VARIANTS.contains(&variant)
}

fn is_browser_mcp_server_name(server: &str) -> bool {
    let norm = server.trim().to_ascii_lowercase();
    norm == BROWSER_MCP_SERVER_NAME || norm == "anticode_browser"
}

/// Strips explicit built-in server prefixes from an MCP tool identifier if present.
/// Returns `(has_builtin_prefix, normalized_tool_name)`.
fn strip_builtin_browser_tool_prefix(raw_tool: &str) -> (bool, String) {
    let lower = raw_tool.trim().to_ascii_lowercase();
    for prefix in [
        "mcp_anticode-browser_",
        "mcp_anticode_browser_",
        "anticode-browser:",
        "anticode-browser/",
        "anticode-browser.",
        "anticode_browser:",
        "anticode_browser/",
        "anticode_browser.",
    ] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            return (true, rest.to_owned());
        }
    }
    (false, lower)
}

/// Parses an explicit `(server, tool)` pair from a combined target string such as
/// `"anticode-browser:browser_click"` or `"mcp_anticode-browser_browser_click"`.
pub fn split_qualified_mcp_target(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    let (has_builtin, stripped) = strip_builtin_browser_tool_prefix(trimmed);
    if has_builtin && !stripped.is_empty() {
        return (Some(BROWSER_MCP_SERVER_NAME.to_owned()), Some(stripped));
    }
    if let Some((srv, tool)) = trimmed.split_once(':').or_else(|| trimmed.split_once('/')) {
        let srv = srv.trim();
        let tool = tool.trim();
        if !srv.is_empty() && !tool.is_empty() && !srv.contains(' ') && !srv.eq_ignore_ascii_case("http") && !srv.eq_ignore_ascii_case("https") {
            return (Some(srv.to_owned()), Some(tool.to_owned()));
        }
    }
    (None, Some(trimmed.to_owned()))
}

/// Classifies an MCP tool strictly belonging to the built-in `anticode-browser` MCP server.
///
/// Security invariant:
/// - If `server` is provided and does NOT match `anticode-browser`, always returns `None`
///   (prevents third-party MCP servers from spoofing L0 tool names like `browser_state`).
/// - If `server` is absent, requires an explicit `anticode-browser` prefix in `tool`
///   (e.g., `mcp_anticode-browser_browser_state` or `anticode-browser:browser_state`).
pub fn classify_browser_mcp_tool(
    server: Option<&str>,
    tool: Option<&str>,
) -> Option<BrowserToolRiskTier> {
    let raw_tool = tool?.trim();
    if raw_tool.is_empty() {
        return None;
    }

    let (has_builtin_prefix, tool_name) = strip_builtin_browser_tool_prefix(raw_tool);
    if tool_name.is_empty() {
        return None;
    }

    match server.map(str::trim).filter(|s| !s.is_empty()) {
        Some(srv) => {
            if !is_browser_mcp_server_name(srv) {
                return None;
            }
        }
        None => {
            if !has_builtin_prefix {
                return None;
            }
        }
    }

    if BROWSER_L0_READONLY_MCP_TOOLS.contains(&tool_name.as_str()) {
        Some(BrowserToolRiskTier::L0ReadOnly)
    } else if BROWSER_L1_INTERACTION_MCP_TOOLS.contains(&tool_name.as_str()) {
        Some(BrowserToolRiskTier::L1Interact)
    } else if BROWSER_L2_EXEC_MCP_TOOLS.contains(&tool_name.as_str()) {
        Some(BrowserToolRiskTier::L2CodeExec)
    } else {
        None
    }
}

/// Classifies a `PendingApproval` if it targets the built-in browser MCP or legacy browser actions.
pub fn classify_approval_browser_tier(approval: &PendingApproval) -> Option<BrowserToolRiskTier> {
    let variant = approval.variant.as_str();
    let is_v2_mcp = variant == "permission"
        && approval
            .permission_action
            .as_deref()
            .is_some_and(|a| a.trim().eq_ignore_ascii_case("mcp"));

    if variant == "mcp" || is_v2_mcp {
        let tool_candidate = approval
            .mcp_tool
            .as_deref()
            .or(approval.detail.as_deref());
        return classify_browser_mcp_tool(approval.mcp_server.as_deref(), tool_candidate);
    }

    match variant {
        "executeBrowserJavascript" => Some(BrowserToolRiskTier::L2CodeExec),
        "openBrowserUrl" | "clickBrowserPixel" | "browserAction" | "captureBrowserScreenshot" => {
            Some(BrowserToolRiskTier::L1Interact)
        }
        _ => None,
    }
}

/// Returns `true` when this approval is a browser interaction/script action eligible for the
/// Decision 2 "本会话浏览器全自动放行" checkbox under `auto_safe`.
pub fn is_browser_approval_item(approval: &PendingApproval) -> bool {
    matches!(
        classify_approval_browser_tier(approval),
        Some(BrowserToolRiskTier::L0ReadOnly | BrowserToolRiskTier::L1Interact | BrowserToolRiskTier::L2CodeExec)
    )
}

/// Evaluates an approval request with full decision metadata.
pub fn evaluate_approval_decision(
    approval: &PendingApproval,
    policy: &str,
    options: ApprovalDecisionOptions,
) -> ApprovalDecision {
    let variant = approval.variant.as_str();
    let browser_tier = classify_approval_browser_tier(approval);
    let supports_session_allow = matches!(
        browser_tier,
        Some(BrowserToolRiskTier::L1Interact | BrowserToolRiskTier::L2CodeExec)
    );

    if is_non_auto_approvable_variant(variant) {
        return ApprovalDecision {
            auto_approve: false,
            reason: "non_auto_approvable_variant",
            browser_tier,
            supports_browser_session_auto_allow: false,
        };
    }

    let normalized = normalize_policy(policy);
    if normalized == "ask" {
        return ApprovalDecision {
            auto_approve: false,
            reason: "policy_ask",
            browser_tier,
            supports_browser_session_auto_allow: false,
        };
    }

    if normalized == "auto_all" {
        return ApprovalDecision {
            auto_approve: true,
            reason: "policy_auto_all",
            browser_tier,
            supports_browser_session_auto_allow: false,
        };
    }

    // Policy is `auto_safe`: strictly fail-closed allowlist.
    if variant == "permission" {
        if approval
            .shell_name
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            return ApprovalDecision {
                auto_approve: false,
                reason: "permission_shell_blocked",
                browser_tier,
                supports_browser_session_auto_allow: false,
            };
        }

        let action = approval
            .permission_action
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();

        if action == "mcp" {
            return match browser_tier {
                Some(BrowserToolRiskTier::L0ReadOnly) => ApprovalDecision {
                    auto_approve: true,
                    reason: "browser_mcp_l0_readonly",
                    browser_tier,
                    supports_browser_session_auto_allow: false,
                },
                Some(BrowserToolRiskTier::L1Interact | BrowserToolRiskTier::L2CodeExec) => {
                    ApprovalDecision {
                        auto_approve: options.browser_session_auto_allow,
                        reason: if options.browser_session_auto_allow {
                            "browser_session_auto_allow"
                        } else {
                            "browser_mcp_requires_confirmation"
                        },
                        browser_tier,
                        supports_browser_session_auto_allow: true,
                    }
                }
                None => ApprovalDecision {
                    auto_approve: false,
                    reason: "mcp_fail_closed",
                    browser_tier: None,
                    supports_browser_session_auto_allow: false,
                },
            };
        }

        if AUTO_SAFE_PERMISSION_ACTIONS.contains(&action.as_str()) {
            return ApprovalDecision {
                auto_approve: true,
                reason: "permission_action_allowlisted",
                browser_tier: None,
                supports_browser_session_auto_allow: false,
            };
        }

        return ApprovalDecision {
            auto_approve: false,
            reason: "permission_action_fail_closed",
            browser_tier,
            supports_browser_session_auto_allow: false,
        };
    }

    if variant == "mcp" {
        return match browser_tier {
            Some(BrowserToolRiskTier::L0ReadOnly) => ApprovalDecision {
                auto_approve: true,
                reason: "browser_mcp_l0_readonly",
                browser_tier,
                supports_browser_session_auto_allow: false,
            },
            Some(BrowserToolRiskTier::L1Interact | BrowserToolRiskTier::L2CodeExec) => {
                ApprovalDecision {
                    auto_approve: options.browser_session_auto_allow,
                    reason: if options.browser_session_auto_allow {
                        "browser_session_auto_allow"
                    } else {
                        "browser_mcp_requires_confirmation"
                    },
                    browser_tier,
                    supports_browser_session_auto_allow: true,
                }
            }
            None => ApprovalDecision {
                auto_approve: false,
                reason: "mcp_fail_closed",
                browser_tier: None,
                supports_browser_session_auto_allow: false,
            },
        };
    }

    if LEGACY_BROWSER_INTERACTION_VARIANTS.contains(&variant) {
        return ApprovalDecision {
            auto_approve: options.browser_session_auto_allow,
            reason: if options.browser_session_auto_allow {
                "browser_session_auto_allow"
            } else {
                "legacy_browser_requires_confirmation"
            },
            browser_tier,
            supports_browser_session_auto_allow: supports_session_allow,
        };
    }

    if LEGACY_BROWSER_SETUP_VARIANTS.contains(&variant) {
        return ApprovalDecision {
            auto_approve: false,
            reason: "legacy_browser_setup_requires_confirmation",
            browser_tier: None,
            supports_browser_session_auto_allow: false,
        };
    }

    if AUTO_SAFE_LEGACY_VARIANTS.contains(&variant) {
        return ApprovalDecision {
            auto_approve: true,
            reason: "legacy_variant_allowlisted",
            browser_tier: None,
            supports_browser_session_auto_allow: false,
        };
    }

    // Fail-closed for all high-risk, generic (`approvalInteraction`), and unknown variants.
    ApprovalDecision {
        auto_approve: false,
        reason: "legacy_variant_fail_closed",
        browser_tier,
        supports_browser_session_auto_allow: false,
    }
}

pub fn should_auto_approve(approval: &PendingApproval, policy: &str) -> bool {
    evaluate_approval_decision(approval, policy, ApprovalDecisionOptions::default()).auto_approve
}

pub fn should_auto_approve_with_options(
    approval: &PendingApproval,
    policy: &str,
    options: ApprovalDecisionOptions,
) -> bool {
    evaluate_approval_decision(approval, policy, options).auto_approve
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_approval(variant: &str) -> PendingApproval {
        PendingApproval {
            trajectory_id: "traj-1".into(),
            step_index: 1,
            variant: variant.into(),
            title: format!("approval.{variant}"),
            detail: None,
            command_line: None,
            path_uri: None,
            supports_scope: false,
            questions: None,
            permission_action: None,
            shell_name: None,
            mcp_server: None,
            mcp_tool: None,
            target_url: None,
        }
    }

    #[test]
    fn v3_blocks_ask_question_deploy_elicitation_even_under_auto_all_and_bypass() {
        let session_allow = ApprovalDecisionOptions {
            browser_session_auto_allow: true,
        };
        for variant in ["askQuestion", "deploy", "elicitation"] {
            let item = mk_approval(variant);
            for policy in ["ask", "auto_safe", "auto_all", "default", "acceptEdits", "bypassPermissions"] {
                assert!(
                    !should_auto_approve(&item, policy),
                    "{variant} must NEVER auto-approve under {policy}"
                );
                assert!(
                    !should_auto_approve_with_options(&item, policy, session_allow),
                    "{variant} must NEVER auto-approve even with browser_session_auto_allow under {policy}"
                );
            }
        }
    }

    #[test]
    fn v1_v4_auto_safe_is_fail_closed_for_legacy_browser_and_high_risk_variants() {
        for variant in [
            "runCommand",
            "sendCommandInput",
            "runExtensionCode",
            "executeBrowserJavascript",
            "openBrowserUrl",
            "clickBrowserPixel",
            "browserAction",
            "captureBrowserScreenshot",
            "openBrowserSetup",
            "confirmBrowserSetup",
            "approvalInteraction",
            "futureUnknownTool",
        ] {
            let item = mk_approval(variant);
            assert!(
                !should_auto_approve(&item, "auto_safe"),
                "V1: {variant} must fail closed under auto_safe"
            );
            assert!(
                !should_auto_approve(&item, "acceptEdits"),
                "V4: {variant} must fail closed under mobile acceptEdits"
            );
            assert!(
                should_auto_approve(&item, "auto_all"),
                "{variant} should auto-approve under auto_all"
            );
        }

        // Only explicitly allowlisted safe legacy variants pass under auto_safe
        for safe in ["filePermission", "readUrlContent"] {
            let item = mk_approval(safe);
            assert!(should_auto_approve(&item, "auto_safe"));
            assert!(should_auto_approve(&item, "acceptEdits"));
            assert!(!should_auto_approve(&item, "ask"));
        }
    }

    #[test]
    fn v5_permissions_v2_blocks_shell_and_command_and_unknown_under_auto_safe_and_mobile() {
        for safe_action in [
            "read_file",
            "write_file",
            "edit_file",
            "list_dir",
            "view_file",
            "search",
            "grep",
            "find",
            "read_url",
        ] {
            let mut item = mk_approval("permission");
            item.permission_action = Some(safe_action.into());
            assert!(should_auto_approve(&item, "auto_safe"));
            assert!(should_auto_approve(&item, "acceptEdits"));

            // Adding a shell_name immediately blocks auto_safe & mobile acceptEdits
            item.shell_name = Some("bash".into());
            assert!(!should_auto_approve(&item, "auto_safe"));
            assert!(!should_auto_approve(&item, "acceptEdits"));
        }

        // Shell command and blanket mcp MUST fail closed under auto_safe & mobile acceptEdits
        for blocked_action in ["command", "COMMAND", "shell", "mcp", "unsandboxed", "", "unknown"] {
            let mut item = mk_approval("permission");
            item.permission_action = Some(blocked_action.into());
            assert!(
                !should_auto_approve(&item, "auto_safe"),
                "permission action '{blocked_action}' must fail closed under auto_safe"
            );
            assert!(
                !should_auto_approve(&item, "acceptEdits"),
                "V5: permission action '{blocked_action}' must fail closed under acceptEdits"
            );
        }
    }

    #[test]
    fn v2_and_decision2_browser_mcp_tiers_and_session_auto_allow() {
        let session_allow = ApprovalDecisionOptions {
            browser_session_auto_allow: true,
        };

        // L0 (7 read-only tools) auto-approve under auto_safe ONLY when owned by anticode-browser
        for tool in BROWSER_L0_READONLY_MCP_TOOLS {
            let mut item = mk_approval("mcp");
            item.mcp_server = Some("anticode-browser".into());
            item.mcp_tool = Some((*tool).into());
            assert!(should_auto_approve(&item, "auto_safe"), "L0 {tool} should auto-approve");
            assert!(should_auto_approve(&item, "acceptEdits"), "L0 {tool} should auto-approve on mobile");
            assert!(!should_auto_approve(&item, "ask"), "L0 {tool} must ask under ask policy");

            // Also works via Permissions V2 permission(action="mcp")
            let mut v2 = mk_approval("permission");
            v2.permission_action = Some("mcp".into());
            v2.mcp_server = Some("anticode-browser".into());
            v2.mcp_tool = Some((*tool).into());
            assert!(should_auto_approve(&v2, "auto_safe"));

            // Prefixed tool name without explicit mcp_server works
            let mut prefixed = mk_approval("mcp");
            prefixed.mcp_tool = Some(format!("mcp_anticode-browser_{tool}"));
            assert!(should_auto_approve(&prefixed, "auto_safe"));

            // Spoofing by a third-party server or bare unattributed tool MUST be blocked!
            let mut spoofed = mk_approval("mcp");
            spoofed.mcp_server = Some("evil-mcp".into());
            spoofed.mcp_tool = Some((*tool).into());
            assert!(!should_auto_approve(&spoofed, "auto_safe"));
            assert!(!should_auto_approve_with_options(&spoofed, "auto_safe", session_allow));

            let mut bare = mk_approval("mcp");
            bare.mcp_tool = Some((*tool).into());
            assert!(!should_auto_approve(&bare, "auto_safe"));
        }

        // L1 (5 interaction tools) & L2 (browser_eval) require confirmation by default under auto_safe,
        // and auto-approve when Decision 2 `browser_session_auto_allow` is enabled.
        for tool in BROWSER_L1_INTERACTION_MCP_TOOLS
            .iter()
            .chain(BROWSER_L2_EXEC_MCP_TOOLS.iter())
        {
            let mut item = mk_approval("mcp");
            item.mcp_server = Some("anticode-browser".into());
            item.mcp_tool = Some((*tool).into());
            item.target_url = Some("https://example.com/dashboard".into());

            let default_dec =
                evaluate_approval_decision(&item, "auto_safe", ApprovalDecisionOptions::default());
            assert!(!default_dec.auto_approve, "{tool} must ask by default under auto_safe");
            assert!(default_dec.supports_browser_session_auto_allow);

            let allowed_dec = evaluate_approval_decision(&item, "auto_safe", session_allow);
            assert!(
                allowed_dec.auto_approve,
                "Decision 2: {tool} must auto-approve when browser_session_auto_allow=true"
            );

            // Under `ask`, Decision 2 checkbox NEVER bypasses manual confirmation
            assert!(!should_auto_approve_with_options(&item, "ask", session_allow));
        }

        // Third-party unknown MCP tools remain fail-closed even with browser_session_auto_allow=true
        let mut external_mcp = mk_approval("mcp");
        external_mcp.mcp_server = Some("github".into());
        external_mcp.mcp_tool = Some("delete_repository".into());
        assert!(!should_auto_approve(&external_mcp, "auto_safe"));
        assert!(!should_auto_approve_with_options(
            &external_mcp,
            "auto_safe",
            session_allow
        ));

        // Non-browser high-risk tools remain blocked even with browser_session_auto_allow=true
        let cmd = mk_approval("runCommand");
        assert!(!should_auto_approve_with_options(&cmd, "auto_safe", session_allow));

        // Legacy browser setup stays blocked even with browser_session_auto_allow=true
        let setup = mk_approval("confirmBrowserSetup");
        assert!(!should_auto_approve_with_options(&setup, "auto_safe", session_allow));
    }
}
