(() => {
  "use strict";

  const USD_TO_CNY = 7.25;
  const VALID_TABS = new Set(["workspace", "swarm", "usage", "settings"]);

  /* ========================================================
     Safe DOM & SVG Builders (DOM-only, Zero Raw HTML Injection)
     ======================================================== */

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val === undefined || val === null || val === false) continue;
        if (key === "class") {
          node.className = val;
        } else if (key === "text") {
          node.textContent = String(val);
        } else if (key === "dataset") {
          for (const [dk, dv] of Object.entries(val)) {
            if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
          }
        } else if (key.startsWith("on") && typeof val === "function") {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (key === "disabled" || key === "hidden" || key === "readOnly") {
          node[key] = Boolean(val);
        } else {
          node.setAttribute(key, val === true ? "" : String(val));
        }
      }
    }
    if (children !== undefined && children !== null) {
      appendChildren(node, children);
    }
    return node;
  }

  function appendChildren(parent, children) {
    if (Array.isArray(children)) {
      for (const child of children) appendChildren(parent, child);
      return;
    }
    if (children === null || children === undefined || children === false) return;
    if (typeof children === "string" || typeof children === "number") {
      parent.appendChild(document.createTextNode(String(children)));
    } else if (children instanceof Node) {
      parent.appendChild(children);
    }
  }

  const SVG_NS = "http://www.w3.org/2000/svg";

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (const child of children) {
        if (child instanceof Node) node.appendChild(child);
      }
    }
    return node;
  }

  function iconChevronDown() {
    return svgEl("svg", { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, [
      svgEl("path", { d: "M4 6l4 4 4-4" }),
    ]);
  }

  function iconFolder() {
    return svgEl("svg", { viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, [
      svgEl("path", { d: "M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.3 1.5h5.4A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z" }),
    ]);
  }

  function iconHex() {
    return svgEl("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.9", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }, [
      svgEl("path", { d: "M12 2l8 4.6v9.2L12 20.4l-8-4.6V6.6z" }),
      svgEl("path", { d: "M12 11.2l8-4.6M12 11.2L4 6.6M12 11.2v9.2" }),
    ]);
  }

  function formatKB(bytes) {
    const kb = bytes / 1024;
    if (kb >= 1024) return `${(kb / 1024).toFixed(2)} MB`;
    return `${Math.max(1, Math.round(kb))} KB`;
  }

  function formatMoney(usdAmount, currency) {
    if (currency === "CNY") {
      return `¥${(usdAmount * USD_TO_CNY).toFixed(2)}`;
    }
    return `$${usdAmount.toFixed(2)}`;
  }

  function formatRate(usdPerM, currency) {
    if (currency === "CNY") {
      const cny = usdPerM * USD_TO_CNY;
      return `¥${cny < 1 ? cny.toFixed(3) : cny.toFixed(2)}`;
    }
    return `$${usdPerM < 1 ? usdPerM.toFixed(3) : usdPerM.toFixed(2)}`;
  }

  function randomDigits(len) {
    const buf = new Uint32Array(len);
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      window.crypto.getRandomValues(buf);
    } else {
      for (let i = 0; i < len; i += 1) buf[i] = Math.floor(Math.random() * 10);
    }
    let out = "";
    for (let i = 0; i < len; i += 1) out += String(buf[i] % 10);
    return out;
  }

  function formatPairCode(raw8) {
    return `${raw8.slice(0, 4)} - ${raw8.slice(4, 8)}`;
  }

  function formatSecurityCode(raw12) {
    return `${raw12.slice(0, 3)} · ${raw12.slice(3, 6)} · ${raw12.slice(6, 9)} · ${raw12.slice(9, 12)}`;
  }

  function formatCountdown(sec) {
    const s = Math.max(0, sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    } catch {
      // Ignore clipboard fallback failure in restricted contexts
    }
  }

  /* ========================================================
     Realistic AntiCode Demo Data (Sanitized, Zero AI Fluff)
     ======================================================== */

  const ENVIRONMENTS = {
    local: {
      id: "local",
      label: "本机 macOS",
      short: "本机",
      sub: "回环 HTTPS · LS v2.43.0 · 本地直接运行",
      statusBadge: "本机直连 · 2 目录",
      titlePrefix: "AntiCode — ",
    },
    remote: {
      id: "remote",
      label: "家里 Mac · TLS 1.3 (:47600)",
      short: "家里 Mac",
      sub: "TLS 1.3 WebSocket · 指纹 9f:4a…c2 已固定",
      statusBadge: "远程接管 · 14 ms · 源码留远端",
      titlePrefix: "AntiCode — [远程接管] 家里 Mac / ",
    },
  };

  const HOSTS = [
    {
      id: "local-mac",
      name: "本机 macOS",
      tag: "Local",
      sub: "LS v2.43.0",
      avatar: "D",
      account: "dev@anticode.dev",
      plan: "Pro",
      workspacePath: "/Users/dev/anticode",
      projectName: "AntiCode (2 目录)",
      prompt: "dev@mac-mini ~/anticode",
      branch: "main",
      quota: { claude5h: 78, gemini5h: 92, weekly: 64, reset: "3天9小时后重置" },
      sshBanner: "// Host: 本机 macOS (Local · LS v2.43.0) — 隔离 russh 密钥目录",
      termCmd: "cargo test --workspace",
    },
    {
      id: "wsl-ubuntu",
      name: "WSL2 · Ubuntu-24.04",
      tag: "零 SSH",
      sub: "wsl.exe 直连",
      avatar: "W",
      account: "wsl-dev@anticode.dev",
      plan: "Pro",
      workspacePath: "/home/dev/api-gateway",
      projectName: "api-gateway (2 目录)",
      prompt: "dev@ubuntu-wsl ~/api-gateway",
      branch: "feat/wsl-bridge",
      quota: { claude5h: 85, gemini5h: 95, weekly: 71, reset: "4天2小时后重置" },
      sshBanner: "// Host: WSL2 Ubuntu-24.04 (wsl.exe · 免 sshd) — Linux 文件系统原生运行",
      termCmd: "cargo test --workspace",
    },
    {
      id: "prod-gpu-01",
      name: "prod-gpu-01",
      tag: "SSH",
      sub: "russh · 10.24.8.12",
      avatar: "P",
      account: "gpu-ops@anticode.dev",
      plan: "Team",
      workspacePath: "/srv/inference-engine",
      projectName: "inference-engine (2 目录)",
      prompt: "ops@prod-gpu-01 /srv/inference-engine",
      branch: "release/v0.4",
      quota: { claude5h: 62, gemini5h: 88, weekly: 54, reset: "2天14小时后重置" },
      sshBanner: "// Host: prod-gpu-01 (russh · 独立 known_hosts.json，不读写 ~/.ssh)",
      termCmd: "cargo test --workspace",
    },
  ];

  const WORKSPACE_FILES = [
    {
      id: "src-tauri/src/ssh.rs",
      dir: "src-tauri/src",
      name: "ssh.rs",
      ext: "RS",
      git: "M",
      lang: "rust",
      meta: "UTF-8 · Rust · 上限 2 MiB",
    },
    {
      id: "docs/release-notes.md",
      dir: "docs",
      name: "release-notes.md",
      ext: "MD",
      git: "M",
      lang: "md",
      meta: "UTF-8 · Markdown · 支持 Mermaid",
    },
    {
      id: "bench/latency.csv",
      dir: "bench",
      name: "latency.csv",
      ext: "CSV",
      git: null,
      lang: "csv",
      meta: "UTF-8 · 逗号分隔 · 6 行 × 5 列",
    },
  ];

  function getFileContent(fileId, host) {
    if (fileId === "src-tauri/src/ssh.rs") {
      return [
        host.sshBanner,
        `// Workspace: ${host.workspacePath}`,
        "",
        "use std::path::PathBuf;",
        "use anyhow::{bail, Result};",
        "use russh_keys::PublicKeyBase64;",
        "",
        "pub struct SshIsolationStore {",
        "    pub private_dir: PathBuf, // 应用私有目录，不读写 ~/.ssh",
        "    pub known_hosts: PathBuf, // known_hosts.json 独立存储",
        "}",
        "",
        "pub fn verify_host_fingerprint(",
        "    store: &SshIsolationStore,",
        "    host_port: &str,",
        "    server_key: &russh_keys::key::PublicKey,",
        ") -> Result<bool> {",
        "    let fp = sha256_fingerprint(server_key.public_key_base64());",
        "    match store.lookup_known_host(host_port)? {",
        "        Some(saved) if saved == fp => Ok(true),",
        "        Some(_) => bail!(\"主机指纹已变更，已阻断连接并等待人工核对\"),",
        "        None => Ok(false), // 触发应用内首次指纹确认弹窗",
        "    }",
        "}",
        "",
        "// 控制面 RPC 与交互 PTY 各自使用独立 russh 通道，避免终端刷屏拖卡对话",
        "pub const CONTROL_CHANNEL_WINDOW: u32 = 2 * 1024 * 1024;",
      ].join("\n");
    }
    if (fileId === "docs/release-notes.md") {
      return [
        `# AntiCode v0.4.2 说明（${host.name}）`,
        "",
        "## 重点更新",
        "- 内置推荐官方 `language_server` 升级至 `v2.43.0`，支持共享官方与隔离双开目录切换。",
        "- 新增远程电脑接管：TLS 1.3 WebSocket（默认端口 `47600`）+ SHA-256 指纹固定。",
        "- 手机互联升级为 BaoCode Link v2：原生 Iroh P2P（QUIC）+ 12 位安全码。",
        "- 右侧工作台合并 Git 变更审阅，支持 CSV / Markdown / Notebook 与 20 MB 内媒体预览。",
        "",
        "```mermaid",
        "flowchart LR",
        "  Client[桌面端 / BaoCode 手机] -->|TLS 1.3 / Iroh P2P| Bridge[Rust 传输层]",
        "  Bridge -->|Loopback HTTPS| LS[官方 language_server v2.43.0]",
        "```",
      ].join("\n");
    }
    return [
      "环境模式,连接协议,冷启动(ms),常驻内存(MB),往返延迟(ms)",
      "本机 macOS,Loopback HTTPS,410,148,1.2",
      "WSL2 Ubuntu-24.04,wsl.exe 隧道,520,162,2.8",
      "prod-gpu-01 (SSH),russh 独立通道,640,156,18.4",
      "家里 Mac (远程接管),TLS 1.3 :47600,480,152,14.0",
      "手机互联 (局域网),Iroh QUIC :47500,390,94,6.5",
      "手机互联 (加密中继),Iroh Relay E2EE,760,96,42.3",
    ].join("\n");
  }

  const CSV_COLUMNS = [
    { key: "env", label: "环境模式", numeric: false },
    { key: "proto", label: "连接协议", numeric: false },
    { key: "boot", label: "冷启动 (ms)", numeric: true },
    { key: "mem", label: "内存 (MB)", numeric: true },
    { key: "rtt", label: "延迟 (ms)", numeric: true },
  ];

  const CSV_ROWS = [
    { env: "本机 macOS", proto: "Loopback HTTPS", boot: 410, mem: 148, rtt: 1.2 },
    { env: "WSL2 Ubuntu-24.04", proto: "wsl.exe 隧道", boot: 520, mem: 162, rtt: 2.8 },
    { env: "prod-gpu-01 (SSH)", proto: "russh 独立通道", boot: 640, mem: 156, rtt: 18.4 },
    { env: "家里 Mac (远程接管)", proto: "TLS 1.3 :47600", boot: 480, mem: 152, rtt: 14.0 },
    { env: "手机互联 (局域网)", proto: "Iroh QUIC :47500", boot: 390, mem: 94, rtt: 6.5 },
    { env: "手机互联 (加密中继)", proto: "Iroh Relay E2EE", boot: 760, mem: 96, rtt: 42.3 },
  ];

  const INITIAL_GIT_FILES = [
    {
      path: "src-tauri/src/ssh.rs",
      status: "M",
      staged: true,
      add: 12,
      del: 3,
      hunk: "@@ -48,9 +48,18 @@ pub fn verify_host_fingerprint(",
      lines: [
        { type: "ctx", o: 48, n: 48, text: "    let fp = sha256_fingerprint(server_key.public_key_base64());" },
        { type: "del", o: 49, n: "", text: "    if store.known_hosts_path().starts_with(\"~/.ssh\") {" },
        { type: "del", o: 50, n: "", text: "        return Ok(false);" },
        { type: "del", o: 51, n: "", text: "    }" },
        { type: "add", o: "", n: 49, text: "    // 严格隔离在应用私有目录 known_hosts.json，不读写 ~/.ssh" },
        { type: "add", o: "", n: 50, text: "    match store.lookup_known_host(host_port)? {" },
        { type: "add", o: "", n: 51, text: "        Some(saved) if saved == fp => Ok(true)," },
        { type: "add", o: "", n: 52, text: "        Some(_) => bail!(\"主机指纹已变更，已阻断连接\")," },
        { type: "add", o: "", n: 53, text: "        None => Ok(false)," },
        { type: "add", o: "", n: 54, text: "    }" },
        { type: "ctx", o: 52, n: 55, text: "}" },
      ],
    },
    {
      path: "src-tauri/src/remote_workspace/tls.rs",
      status: "M",
      staged: false,
      add: 7,
      del: 1,
      hunk: "@@ -19,6 +19,12 @@ pub fn build_tls_acceptor(",
      lines: [
        { type: "ctx", o: 19, n: 19, text: "pub const DEFAULT_REMOTE_PORT: u16 = 47600;" },
        { type: "del", o: 20, n: "", text: "let versions = &[&rustls::version::TLS12, &rustls::version::TLS13];" },
        { type: "add", o: "", n: 20, text: "let versions = &[&rustls::version::TLS13];" },
        { type: "add", o: "", n: 21, text: "let pinned = compute_cert_sha256(&cert_der);" },
        { type: "add", o: "", n: 22, text: "store.pin_peer_fingerprint(peer_id, &pinned)?;" },
        { type: "ctx", o: 21, n: 23, text: "Ok(TlsAcceptor::from(Arc::new(config)))" },
      ],
    },
    {
      path: "docs/release-notes.md",
      status: "A",
      staged: false,
      add: 14,
      del: 0,
      hunk: "@@ -0,0 +1,14 @@",
      lines: [
        { type: "add", o: "", n: 1, text: "# AntiCode v0.4.2 说明" },
        { type: "add", o: "", n: 2, text: "- 内置推荐官方 language_server 升级至 v2.43.0" },
        { type: "add", o: "", n: 3, text: "- 远程电脑接管：TLS 1.3 (:47600) + SHA-256 指纹固定" },
        { type: "add", o: "", n: 4, text: "- 手机互联 BaoCode Link v2：Iroh P2P (QUIC) + 12 位安全码" },
      ],
    },
  ];

  const POLICY_META = {
    ask: {
      label: "每次询问",
      note: "本对话：所有终端命令与敏感写入均需确认。",
    },
    safe: {
      label: "仅高危询问",
      note: "本对话：常规文件读取自动放行，终端命令仍需确认。",
    },
    auto: {
      label: "全自动",
      note: "本对话：常规工具自动放行，ask_question 仍需人工确认。",
    },
  };

  const USAGE_PROFILES = {
    personal: {
      id: "personal",
      label: "dev@anticode.dev · Pro",
      pools: [
        { name: "Claude 模型池", models: "2 个模型", h5: 78, h5Reset: "3小时21分后重置", week: 64, weekReset: "3天9小时后重置", remUsd: 7.07, capUsd: 11.04, tone: "accent" },
        { name: "Gemini Pro 模型池", models: "1 个模型", h5: 92, h5Reset: "4小时3分后重置", week: 81, weekReset: "3天23小时后重置", remUsd: 14.58, capUsd: 18.0, tone: "emerald" },
        { name: "Gemini Flash 模型池", models: "1 个模型", h5: 96, h5Reset: "4小时33分后重置", week: 91, weekReset: "4天13小时后重置", remUsd: 9.1, capUsd: 10.0, tone: "emerald" },
      ],
      requests: 77,
      tokensM: 6.64,
      costUsdKeepAlive: 4.71,
      costUsdNoKeepAlive: 6.84,
      usedContextK: 184,
    },
    team: {
      id: "team",
      label: "team-gpu@anticode.dev · Team",
      pools: [
        { name: "Claude 模型池", models: "2 个模型", h5: 54, h5Reset: "1小时48分后重置", week: 49, weekReset: "2天11小时后重置", remUsd: 14.7, capUsd: 30.0, tone: "amber" },
        { name: "Gemini Pro 模型池", models: "1 个模型", h5: 84, h5Reset: "2小时55分后重置", week: 72, weekReset: "3天4小时后重置", remUsd: 21.6, capUsd: 30.0, tone: "accent" },
        { name: "Gemini Flash 模型池", models: "1 个模型", h5: 93, h5Reset: "4小时12分后重置", week: 88, weekReset: "5天1小时后重置", remUsd: 17.6, capUsd: 20.0, tone: "emerald" },
      ],
      requests: 142,
      tokensM: 12.85,
      costUsdKeepAlive: 9.26,
      costUsdNoKeepAlive: 13.42,
      usedContextK: 216,
    },
  };

  const PRICING_ROWS = [
    { model: "claude-opus-4-6", tier: "自定义", tierTone: "is-amber", input: 4.5, cache: 0.45, output: 22.5 },
    { model: "claude-sonnet-4-6", tier: "远端 pricing.json", tierTone: "is-accent", input: 3.0, cache: 0.3, output: 15.0 },
    { model: "gemini-3.1-pro", tier: "远端 pricing.json", tierTone: "is-accent", input: 2.0, cache: 0.2, output: 12.0 },
    { model: "gemini-3-flash", tier: "内置默认", tierTone: "", input: 0.5, cache: 0.05, output: 3.0 },
  ];

  const INITIAL_CLIENTS = [
    {
      id: "local",
      name: "本机 macOS",
      tag: "Local",
      detail: "回环 HTTPS · 127.0.0.1",
      activeDataMode: "shared",
      selectedDataMode: "shared",
      lsVersion: "v2.43.0",
      lsStatus: "running",
      reconnecting: false,
    },
    {
      id: "wsl",
      name: "WSL2 · Ubuntu-24.04",
      tag: "wsl.exe",
      detail: "自动发现发行版 · 无需 sshd",
      activeDataMode: "isolated",
      selectedDataMode: "isolated",
      lsVersion: "v2.43.0",
      lsStatus: "running",
      reconnecting: false,
    },
    {
      id: "ssh",
      name: "prod-gpu-01",
      tag: "SSH · russh",
      detail: "10.24.8.12:22 · 独立密钥库",
      activeDataMode: "isolated",
      selectedDataMode: "isolated",
      lsVersion: "v2.42.0",
      lsStatus: "running",
      reconnecting: false,
    },
  ];

  /* ========================================================
     Lightweight Safe Syntax Highlighter (DOM Nodes Only)
     ======================================================== */

  const RUST_KW = new Set([
    "pub", "fn", "struct", "use", "let", "match", "if", "const", "return", "Some", "None", "Ok", "Result", "bool", "u32", "str", "PathBuf",
  ]);

  function renderCodeLine(line, lang) {
    const span = el("span", { class: "ac-line-text" });
    if (!line) {
      span.textContent = " ";
      return span;
    }
    if (lang === "rust") {
      const commentIdx = line.indexOf("//");
      const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
      const comPart = commentIdx >= 0 ? line.slice(commentIdx) : "";
      const tokenRe = /("(?:\\.|[^"\\])*")|(\b\d+\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
      let last = 0;
      let m;
      while ((m = tokenRe.exec(codePart)) !== null) {
        if (m.index > last) span.appendChild(document.createTextNode(codePart.slice(last, m.index)));
        if (m[1]) {
          span.appendChild(el("span", { class: "ac-tok-str", text: m[1] }));
        } else if (m[2]) {
          span.appendChild(el("span", { class: "ac-tok-num", text: m[2] }));
        } else if (m[3]) {
          if (RUST_KW.has(m[3])) {
            const isType = /^[A-Z]/.test(m[3]);
            span.appendChild(el("span", { class: isType ? "ac-tok-type" : "ac-tok-kw", text: m[3] }));
          } else {
            span.appendChild(document.createTextNode(m[3]));
          }
        }
        last = tokenRe.lastIndex;
      }
      if (last < codePart.length) span.appendChild(document.createTextNode(codePart.slice(last)));
      if (comPart) span.appendChild(el("span", { class: "ac-tok-com", text: comPart }));
      return span;
    }
    if (lang === "md") {
      if (line.startsWith("#")) {
        span.appendChild(el("span", { class: "ac-tok-kw", text: line }));
      } else if (line.startsWith("```")) {
        span.appendChild(el("span", { class: "ac-tok-com", text: line }));
      } else if (line.startsWith("- ")) {
        span.appendChild(el("span", { class: "ac-tok-key", text: "- " }));
        span.appendChild(document.createTextNode(line.slice(2)));
      } else {
        span.textContent = line;
      }
      return span;
    }
    // CSV
    const parts = line.split(",");
    parts.forEach((cell, idx) => {
      if (idx > 0) span.appendChild(el("span", { class: "ac-tok-com", text: "," }));
      const isNum = /^\d+(\.\d+)?$/.test(cell.trim());
      span.appendChild(el("span", { class: isNum ? "ac-tok-num" : idx === 0 ? "ac-tok-kw" : "", text: cell }));
    });
    return span;
  }

  /* ========================================================
     SVG Helpers: Mermaid Mini Diagram & QR Matrix
     ======================================================== */

  function buildMermaidDiagram() {
    const svg = svgEl("svg", {
      class: "ac-mermaid-svg",
      viewBox: "0 0 540 86",
      role: "img",
      "aria-label": "AntiCode 跨端与语言服务器链路图",
    });

    const nodes = [
      { x: 6, y: 16, w: 144, h: 52, title: "桌面端 / 手机端", sub: "Tauri 2 · BaoCode", accent: false },
      { x: 198, y: 16, w: 142, h: 52, title: "Rust 传输桥接", sub: "TLS 1.3 · Iroh P2P", accent: true },
      { x: 388, y: 16, w: 146, h: 52, title: "language_server", sub: "v2.43.0 · 本地回环", accent: false },
    ];

    // Connectors
    const arrows = [
      { x1: 150, x2: 196, label: "E2EE" },
      { x1: 340, x2: 386, label: "HTTPS" },
    ];

    arrows.forEach((a) => {
      svg.appendChild(svgEl("line", {
        x1: a.x1, y1: 42, x2: a.x2 - 5, y2: 42,
        stroke: "var(--accent)", "stroke-width": "1.6", "stroke-dasharray": "4 3",
      }));
      svg.appendChild(svgEl("polygon", {
        points: `${a.x2},42 ${a.x2 - 6},38 ${a.x2 - 6},46`,
        fill: "var(--accent)",
      }));
      const txt = svgEl("text", {
        x: (a.x1 + a.x2) / 2, y: 34, "text-anchor": "middle",
        fill: "var(--muted)", "font-size": "9.5", "font-family": "var(--mono)",
      });
      txt.textContent = a.label;
      svg.appendChild(txt);
    });

    nodes.forEach((n) => {
      svg.appendChild(svgEl("rect", {
        x: n.x, y: n.y, width: n.w, height: n.h, rx: 8,
        fill: n.accent ? "var(--accent-soft)" : "var(--bg-elevated)",
        stroke: n.accent ? "var(--accent-border)" : "var(--line-strong)",
        "stroke-width": "1.2",
      }));
      const t1 = svgEl("text", {
        x: n.x + n.w / 2, y: n.y + 23, "text-anchor": "middle",
        fill: n.accent ? "var(--accent)" : "var(--ink)",
        "font-size": "11", "font-weight": "650",
      });
      t1.textContent = n.title;
      svg.appendChild(t1);

      const t2 = svgEl("text", {
        x: n.x + n.w / 2, y: n.y + 39, "text-anchor": "middle",
        fill: "var(--muted)", "font-size": "9.5", "font-family": "var(--mono)",
      });
      t2.textContent = n.sub;
      svg.appendChild(t2);
    });

    return svg;
  }

  function buildQrSvg(seedStr) {
    const size = 21;
    const svg = svgEl("svg", {
      viewBox: `0 0 ${size} ${size}`,
      role: "img",
      "aria-label": "BaoCode Link v2 扫码配对二维码（演示）",
    });
    svg.appendChild(svgEl("rect", { x: 0, y: 0, width: size, height: size, fill: "#ffffff" }));

    function finder(ox, oy) {
      svg.appendChild(svgEl("rect", { x: ox, y: oy, width: 7, height: 7, fill: "#0f172a" }));
      svg.appendChild(svgEl("rect", { x: ox + 1, y: oy + 1, width: 5, height: 5, fill: "#ffffff" }));
      svg.appendChild(svgEl("rect", { x: ox + 2, y: oy + 2, width: 3, height: 3, fill: "#0f172a" }));
    }
    finder(0, 0);
    finder(size - 7, 0);
    finder(0, size - 7);

    let hash = 2166136261;
    for (let i = 0; i < seedStr.length; i += 1) {
      hash ^= seedStr.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }

    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const inTopLeft = x < 8 && y < 8;
        const inTopRight = x >= size - 8 && y < 8;
        const inBotLeft = x < 8 && y >= size - 8;
        if (inTopLeft || inTopRight || inBotLeft) continue;
        hash ^= (x * 37 + y * 91);
        hash = Math.imul(hash, 16777619);
        if ((hash >>> 0) % 100 < 47) {
          svg.appendChild(svgEl("rect", { x, y, width: 1, height: 1, fill: "#0f172a" }));
        }
      }
    }
    return svg;
  }

  /* ========================================================
     Singleton Showcase Controller
     ======================================================== */

  let activeInstance = null;

  function createShowcaseInstance(containerEl, opts) {
    const options = opts || {};
    const swarmUrl = typeof options.swarmUrl === "string" && options.swarmUrl.trim()
      ? options.swarmUrl.trim()
      : "demos/swarm-3d.html";

    const initialTab = VALID_TABS.has(options.initialTab) ? options.initialTab : "workspace";
    const rootThemeAttr = document.documentElement.getAttribute("data-theme");
    const initialTheme = options.initialTheme === "dark" || options.initialTheme === "light"
      ? options.initialTheme
      : (rootThemeAttr === "dark" ? "dark" : "light");

    const state = {
      activeTab: initialTab,
      theme: initialTheme,
      isActive: options.initialActive !== undefined ? Boolean(options.initialActive) : true,
      envId: "local",
      envMenuOpen: false,
      hostId: "local-mac",
      fileId: "src-tauri/src/ssh.rs",
      centerTab: "code", // code | preview | git | terminal
      csvSearch: "",
      csvSortKey: null,
      csvSortDir: null, // asc | desc | null
      gitFiles: INITIAL_GIT_FILES.map((f) => ({ ...f })),
      activeGitPath: INITIAL_GIT_FILES[0].path,
      taskRunning: true,
      taskElapsedSec: 12,
      termLogs: [
        { cls: "is-cmd", text: "$ cargo test --workspace" },
        { cls: "is-muted", text: "   Compiling anticode-core v0.4.2 (/Users/dev/anticode/src-tauri)" },
        { cls: "is-muted", text: "    Finished `test` profile [unoptimized + debuginfo] target(s) in 2.41s" },
        { cls: "is-ok", text: "     Running unittests src/lib.rs (target/debug/deps/anticode_core)" },
        { cls: "is-ok", text: "test ssh::tests::isolated_known_hosts ... ok" },
        { cls: "is-ok", text: "test remote_workspace::tls::pin_sha256_cert ... ok" },
        { cls: "is-muted", text: "running integration suite: mobile_link::iroh_handshake ..." },
      ],
      termExtraIdx: 0,
      policy: "safe", // ask | safe | auto
      approvalOption: 0,
      approvalState: "pending", // pending | approved | denied
      chatMessages: [
        {
          id: "m1",
          role: "user",
          text: "核查一下 russh 指纹校验是否完全隔离 ~/.ssh，改完顺手跑单测。",
        },
        {
          id: "m2",
          role: "agent",
          text: "已检查 src-tauri/src/ssh.rs：主机配置、Ed25519 密钥与 known_hosts.json 均落在应用私有目录，不会读写 ~/.ssh。确认下方策略后我执行单测。",
        },
      ],
      // Swarm lazy state
      swarmStatus: "idle", // idle | downloading | initializing | ready | error
      swarmIframe: null,
      swarmAbort: null,
      swarmFallbackTimer: null,
      swarmFadeTimer: null,
      // Usage state
      usageProfile: "personal",
      currency: "USD",
      keepAlive: true,
      compaction: "512K",
      usageSyncText: "实时额度已同步",
      // Settings state
      clients: INITIAL_CLIENTS.map((c) => ({ ...c })),
      xdevTab: "remote", // remote | mobile
      pairCode: "48297315",
      pairSeconds: 600,
      pairCopied: false,
      mobileSecCode: "384917602548",
      mobileMode: "auto", // auto | direct | custom
      customRelay: "relay.internal.example:3340",
    };

    const STREAM_TASK_LINES = [
      { cls: "is-ok", text: "test mobile_link::iroh_handshake ... ok" },
      { cls: "is-ok", text: "test ls::range_extract::verify_sha256 ... ok" },
      { cls: "is-ok", text: "test plugins::minisign::verify_registry_sig ... ok" },
      { cls: "is-muted", text: "waiting for next file change (watch mode idle)..." },
    ];

    const timers = new Set();
    const intervals = new Set();
    let streamTimer = null;

    function addTimeout(fn, ms) {
      const id = window.setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    }

    function addInterval(fn, ms) {
      const id = window.setInterval(fn, ms);
      intervals.add(id);
      return id;
    }

    function currentHost() {
      return HOSTS.find((h) => h.id === state.hostId) || HOSTS[0];
    }

    function currentEnv() {
      return ENVIRONMENTS[state.envId] || ENVIRONMENTS.local;
    }

    function computeTitle(tabKey) {
      const key = tabKey || state.activeTab;
      if (key === "workspace") {
        const env = currentEnv();
        const host = currentHost();
        if (env.id === "remote") {
          return `AntiCode — 家里 Mac · TLS 1.3 (:47600) / ${host.projectName}`;
        }
        return `AntiCode — ${host.name} / ${host.projectName} · IDE 模式`;
      }
      if (key === "swarm") return "AntiCode — 原生 3D Swarm 协作蜂群";
      if (key === "usage") return "AntiCode — 用量概览与模型池额度";
      return "AntiCode — 配置中心 · 客户端与语言服务器";
    }

    function emitTitle() {
      if (typeof options.onTitleChange === "function") {
        options.onTitleChange(computeTitle(state.activeTab));
      }
    }

    /* --------------------------------------------------------
       Root Shell Construction
       -------------------------------------------------------- */
    containerEl.textContent = "";
    const root = el("div", {
      class: "ac-sandbox",
      dataset: { acTheme: state.theme },
    });

    const viewWorkspace = el("section", { class: "ac-view ac-workspace", dataset: { view: "workspace" } });
    const viewSwarm = el("section", { class: "ac-view ac-swarm-view", dataset: { view: "swarm" } });
    const viewUsage = el("section", { class: "ac-view ac-usage-view", dataset: { view: "usage" } });
    const viewSettings = el("section", { class: "ac-view ac-settings-view", dataset: { view: "settings" } });

    root.appendChild(viewWorkspace);
    root.appendChild(viewSwarm);
    root.appendChild(viewUsage);
    root.appendChild(viewSettings);
    containerEl.appendChild(root);

    /* ========================================================
       VIEW 1: WORKSPACE
       ======================================================== */
    const envDot = el("span", { class: "ac-dot is-emerald" });
    const envLabelEl = el("span", { text: currentEnv().label });
    const envTrigger = el("button", {
      type: "button",
      class: "ac-env-trigger",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      onClick: (e) => {
        e.stopPropagation();
        state.envMenuOpen = !state.envMenuOpen;
        syncEnvDropdown();
      },
    }, [envDot, envLabelEl, iconChevronDown()]);

    const envPopover = el("div", { class: "ac-env-popover", role: "menu", "aria-label": "切换工作环境" });
    const envStatusEl = el("span", { class: "ac-env-status", text: currentEnv().statusBadge });

    const taskDot = el("span", { class: "ac-dot is-emerald is-pulse" });
    const taskCmdEl = el("span", { class: "ac-task-pill-cmd", text: "cargo test --workspace" });
    const taskStateEl = el("span", { text: "运行中 · 12s" });
    const taskPillBtn = el("button", {
      type: "button",
      class: "ac-task-pill",
      title: "点击跳转到终端查看实时日志",
      onClick: () => {
        setCenterTab("terminal");
      },
    }, [taskDot, taskCmdEl, taskStateEl]);

    const topbar = el("div", { class: "ac-topbar" }, [
      el("div", { class: "ac-topbar-left" }, [
        el("div", { class: "ac-env-wrap" }, [envTrigger, envPopover]),
        envStatusEl,
      ]),
      el("div", { class: "ac-topbar-right" }, [taskPillBtn]),
    ]);

    // Left sidebar: hosts + multi-root file tree
    const hostListEl = el("div", { class: "ac-host-list" });
    const treeRootPathEl = el("div", { class: "ac-tree-root-path" });
    const fileTreeEl = el("div", { class: "ac-file-tree ac-scroll" });

    const sidebar = el("aside", { class: "ac-sidebar", "aria-label": "主机与工作区文件树" }, [
      el("div", { class: "ac-side-section" }, [
        el("div", { class: "ac-side-title" }, [
          el("span", { text: "客户端主机" }),
          el("span", { class: "ac-mono", text: "3" }),
        ]),
        hostListEl,
      ]),
      el("div", { class: "ac-side-section" }, [
        el("div", { class: "ac-side-title" }, [
          el("span", { text: "工作区 · 2 目录" }),
          el("span", { text: "只读演示" }),
        ]),
        treeRootPathEl,
        fileTreeEl,
      ]),
    ]);

    // Quota hover popover (positioned inside viewWorkspace to avoid clipping)
    const quotaPopover = el("div", { class: "ac-quota-popover", role: "tooltip", "aria-hidden": "true" });

    function showQuotaPopover(host, anchorBtn) {
      quotaPopover.textContent = "";
      const head = el("div", { class: "ac-qp-head" }, [
        el("strong", { text: host.account }),
        el("span", { class: "ac-pill is-accent", text: host.plan }),
      ]);
      const rows = [
        { label: "Claude 模型池 · 5h", pct: host.quota.claude5h, fill: "" },
        { label: "Gemini Pro · 5h", pct: host.quota.gemini5h, fill: "is-emerald" },
        { label: `周限额 (${host.quota.reset})`, pct: host.quota.weekly, fill: host.quota.weekly < 60 ? "is-amber" : "" },
      ];
      quotaPopover.appendChild(head);
      rows.forEach((r) => {
        quotaPopover.appendChild(el("div", { class: "ac-qp-row" }, [
          el("div", { class: "ac-qp-label" }, [
            el("span", { text: r.label }),
            el("strong", { text: `${r.pct}%` }),
          ]),
          el("div", { class: "ac-bar-track" }, [
            el("div", { class: `ac-bar-fill ${r.fill}`, style: `width: ${r.pct}%` }),
          ]),
        ]));
      });

      const wsRect = viewWorkspace.getBoundingClientRect();
      const btnRect = anchorBtn.getBoundingClientRect();
      const left = Math.min(Math.max(8, btnRect.right - wsRect.left + 8), Math.max(8, wsRect.width - 242));
      const top = Math.min(Math.max(42, btnRect.top - wsRect.top - 8), Math.max(42, wsRect.height - 165));
      quotaPopover.style.left = `${left}px`;
      quotaPopover.style.top = `${top}px`;
      quotaPopover.setAttribute("aria-hidden", "false");
      quotaPopover.classList.add("is-open");
    }

    function hideQuotaPopover() {
      quotaPopover.classList.remove("is-open");
      quotaPopover.setAttribute("aria-hidden", "true");
    }

    // Center workbench
    const centerTabBtns = {};
    const gitCountBadge = el("span", { class: "ac-tab-count", text: String(state.gitFiles.length) });
    const termTabDot = el("span", { class: "ac-dot is-emerald" });
    const breadcrumbEl = el("span", { class: "ac-breadcrumb" });

    const centerTabsDef = [
      { key: "code", label: "代码" },
      { key: "preview", label: "预览" },
      { key: "git", label: "Git", extra: gitCountBadge },
      { key: "terminal", label: "终端", extra: termTabDot },
    ];

    const centerTabsBar = el("div", { class: "ac-center-tabs", role: "tablist", "aria-label": "工作台签页" });
    centerTabsDef.forEach((t) => {
      const btn = el("button", {
        type: "button",
        class: "ac-center-tab",
        role: "tab",
        "aria-selected": "false",
        dataset: { centerTab: t.key },
        onClick: () => setCenterTab(t.key),
      }, [el("span", { text: t.label }), t.extra || null]);
      centerTabBtns[t.key] = btn;
      centerTabsBar.appendChild(btn);
    });

    const centerCodePanel = el("div", { class: "ac-center-panel", dataset: { centerPanel: "code" } });
    const centerPreviewPanel = el("div", { class: "ac-center-panel", dataset: { centerPanel: "preview" } });
    const centerGitPanel = el("div", { class: "ac-center-panel", dataset: { centerPanel: "git" } });
    const centerTermPanel = el("div", { class: "ac-center-panel", dataset: { centerPanel: "terminal" } });

    const centerPane = el("div", { class: "ac-center" }, [
      el("div", { class: "ac-center-bar" }, [centerTabsBar, breadcrumbEl]),
      centerCodePanel,
      centerPreviewPanel,
      centerGitPanel,
      centerTermPanel,
    ]);

    // Right Agent Chat pane
    const policySeg = el("div", { class: "ac-seg", role: "radiogroup", "aria-label": "单对话工具审批策略" });
    const policyBtns = {};
    const policyNoteEl = el("div", { class: "ac-policy-note", text: POLICY_META[state.policy].note });

    Object.entries(POLICY_META).forEach(([key, meta]) => {
      const b = el("button", {
        type: "button",
        class: "ac-seg-btn",
        role: "radio",
        "aria-checked": String(state.policy === key),
        dataset: { policy: key },
        text: meta.label,
        onClick: () => {
          state.policy = key;
          syncPolicyUi();
        },
      });
      policyBtns[key] = b;
      policySeg.appendChild(b);
    });

    const chatFeedEl = el("div", { class: "ac-chat-feed ac-scroll" });
    const chatInputEl = el("input", {
      type: "text",
      class: "ac-chat-input",
      placeholder: "输入指令或点上方快捷命令…",
      "aria-label": "向 Agent 发送指令",
      onKeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          handleChatSubmit(chatInputEl.value);
        }
      },
    });

    const chatSendBtn = el("button", {
      type: "button",
      class: "ac-btn is-primary",
      text: "发送",
      onClick: () => handleChatSubmit(chatInputEl.value),
    });

    const quickRow = el("div", { class: "ac-quick-row" }, [
      el("button", {
        type: "button",
        class: "ac-quick-chip",
        text: "跑一下单测",
        onClick: () => handleChatSubmit("跑一下单测"),
      }),
      el("button", {
        type: "button",
        class: "ac-quick-chip",
        text: "查看 SSH 指纹隔离",
        onClick: () => handleChatSubmit("查看 SSH 指纹隔离"),
      }),
    ]);

    const chatPane = el("aside", { class: "ac-chat", "aria-label": "Agent 对话" }, [
      el("div", { class: "ac-chat-head" }, [
        el("div", { class: "ac-chat-head-row" }, [
          el("span", { class: "ac-chat-title" }, [
            el("span", { text: "Agent 对话" }),
            el("span", { class: "ac-pill is-accent", text: "Claude" }),
          ]),
          policySeg,
        ]),
        policyNoteEl,
      ]),
      chatFeedEl,
      el("div", { class: "ac-chat-composer" }, [
        quickRow,
        el("div", { class: "ac-input-row" }, [chatInputEl, chatSendBtn]),
      ]),
    ]);

    const ideBody = el("div", { class: "ac-ide-body" }, [sidebar, centerPane, chatPane]);
    viewWorkspace.appendChild(topbar);
    viewWorkspace.appendChild(ideBody);
    viewWorkspace.appendChild(quotaPopover);

    /* ---- Workspace Renderers ---- */

    function syncEnvDropdown() {
      const env = currentEnv();
      envTrigger.setAttribute("aria-expanded", String(state.envMenuOpen));
      envTrigger.classList.toggle("is-remote", env.id === "remote");
      envDot.className = `ac-dot ${env.id === "remote" ? "is-accent" : "is-emerald"}`;
      envLabelEl.textContent = env.label;
      envStatusEl.textContent = env.statusBadge;

      envPopover.classList.toggle("is-open", state.envMenuOpen);
      envPopover.textContent = "";
      envPopover.appendChild(el("div", { class: "ac-env-popover-head", text: "切换本地或已配对远程电脑" }));

      Object.values(ENVIRONMENTS).forEach((item) => {
        const selected = item.id === state.envId;
        const opt = el("button", {
          type: "button",
          class: `ac-env-opt${selected ? " is-selected" : ""}`,
          role: "menuitemradio",
          "aria-checked": String(selected),
          onClick: () => {
            state.envId = item.id;
            state.envMenuOpen = false;
            syncEnvDropdown();
            renderTreeAndBreadcrumbs();
            renderTerminal();
            emitTitle();
          },
        }, [
          el("div", null, [
            el("div", { class: "ac-env-opt-title" }, [
              el("span", { class: `ac-dot ${item.id === "remote" ? "is-accent" : "is-emerald"}` }),
              el("span", { text: item.label }),
            ]),
            el("div", { class: "ac-env-opt-sub", text: item.sub }),
          ]),
          selected ? el("span", { class: "ac-env-check", text: "✓" }) : null,
        ]);
        envPopover.appendChild(opt);
      });
    }

    function syncTaskPill() {
      taskPillBtn.classList.toggle("is-stopped", !state.taskRunning);
      taskDot.className = state.taskRunning ? "ac-dot is-emerald is-pulse" : "ac-dot";
      termTabDot.className = state.taskRunning ? "ac-dot is-emerald" : "ac-dot";
      taskStateEl.textContent = state.taskRunning
        ? `运行中 · ${state.taskElapsedSec}s`
        : "已停止 (130)";
    }

    function renderHosts() {
      hostListEl.textContent = "";
      HOSTS.forEach((h) => {
        const active = h.id === state.hostId;
        const avatarBtn = el("button", {
          type: "button",
          class: "ac-avatar-btn",
          text: h.avatar,
          "aria-label": `查看 ${h.name} 账号套餐额度`,
          onMouseenter: (e) => showQuotaPopover(h, e.currentTarget),
          onMouseleave: () => hideQuotaPopover(),
          onFocus: (e) => showQuotaPopover(h, e.currentTarget),
          onBlur: () => hideQuotaPopover(),
        });

        const row = el("div", { class: `ac-host-row${active ? " is-active" : ""}` }, [
          el("button", {
            type: "button",
            class: "ac-host-select",
            "aria-pressed": String(active),
            onClick: () => {
              state.hostId = h.id;
              renderHosts();
              renderTreeAndBreadcrumbs();
              renderCode();
              renderPreview();
              renderGit();
              renderTerminal();
              emitTitle();
            },
          }, [
            el("span", { class: "ac-host-name-line" }, [
              el("span", { class: "ac-dot is-emerald" }),
              el("span", { text: h.name }),
            ]),
            el("span", { class: "ac-host-meta" }, [
              el("span", { class: "ac-host-tag", text: h.tag }),
              el("span", { text: h.sub }),
            ]),
          ]),
          avatarBtn,
        ]);
        hostListEl.appendChild(row);
      });
    }

    function renderTreeAndBreadcrumbs() {
      const host = currentHost();
      const env = currentEnv();
      const envPrefix = env.id === "remote" ? "[家里 Mac] " : "";
      treeRootPathEl.textContent = `${envPrefix}${host.workspacePath}`;
      treeRootPathEl.title = `${envPrefix}${host.workspacePath}`;
      breadcrumbEl.textContent = `${envPrefix}${host.name} / ${state.fileId}`;

      fileTreeEl.textContent = "";
      const groups = [
        { dir: "src-tauri/src", files: WORKSPACE_FILES.filter((f) => f.dir === "src-tauri/src") },
        { dir: "docs & bench", files: WORKSPACE_FILES.filter((f) => f.dir !== "src-tauri/src") },
      ];
      groups.forEach((g) => {
        fileTreeEl.appendChild(el("div", { class: "ac-tree-dir" }, [iconFolder(), el("span", { text: g.dir })]));
        g.files.forEach((f) => {
          const active = f.id === state.fileId;
          fileTreeEl.appendChild(el("button", {
            type: "button",
            class: `ac-file-item${active ? " is-active" : ""}`,
            "aria-current": active ? "true" : "false",
            onClick: () => {
              state.fileId = f.id;
              renderTreeAndBreadcrumbs();
              renderCode();
              renderPreview();
              if (state.centerTab !== "code" && state.centerTab !== "preview") {
                setCenterTab("code");
              }
            },
          }, [
            el("span", { class: "ac-file-name" }, [
              el("span", { class: "ac-file-ext", text: f.ext }),
              el("span", { text: f.name }),
            ]),
            f.git ? el("span", { class: `ac-git-badge ${f.git === "M" ? "is-m" : "is-a"}`, text: f.git }) : null,
          ]));
        });
      });
    }

    function renderCode() {
      const host = currentHost();
      const fileMeta = WORKSPACE_FILES.find((f) => f.id === state.fileId) || WORKSPACE_FILES[0];
      const raw = getFileContent(fileMeta.id, host);
      const lines = raw.split("\n");

      centerCodePanel.textContent = "";
      const copyBtn = el("button", {
        type: "button",
        class: "ac-btn ac-btn-sm",
        text: "复制代码",
        onClick: () => {
          copyText(raw).then(() => {
            copyBtn.textContent = "已复制";
            addTimeout(() => { copyBtn.textContent = "复制代码"; }, 1400);
          });
        },
      });

      const head = el("div", { class: "ac-code-head" }, [
        el("span", { class: "ac-mono", text: `${fileMeta.id} · ${fileMeta.meta}` }),
        copyBtn,
      ]);

      const body = el("div", { class: "ac-code-body ac-scroll-xy" });
      lines.forEach((line, idx) => {
        body.appendChild(el("div", { class: "ac-code-line" }, [
          el("span", { class: "ac-line-no", text: String(idx + 1) }),
          renderCodeLine(line, fileMeta.lang),
        ]));
      });

      centerCodePanel.appendChild(head);
      centerCodePanel.appendChild(body);
    }

    function renderPreview() {
      const host = currentHost();
      centerPreviewPanel.textContent = "";

      const quickPick = el("div", { class: "ac-seg", role: "group", "aria-label": "快速切换预览文件" }, [
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.fileId === "bench/latency.csv" ? " is-active" : ""}`,
          text: "latency.csv",
          onClick: () => { state.fileId = "bench/latency.csv"; renderTreeAndBreadcrumbs(); renderCode(); renderPreview(); },
        }),
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.fileId === "docs/release-notes.md" ? " is-active" : ""}`,
          text: "release-notes.md",
          onClick: () => { state.fileId = "docs/release-notes.md"; renderTreeAndBreadcrumbs(); renderCode(); renderPreview(); },
        }),
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.fileId === "src-tauri/src/ssh.rs" ? " is-active" : ""}`,
          text: "ssh.rs",
          onClick: () => { state.fileId = "src-tauri/src/ssh.rs"; renderTreeAndBreadcrumbs(); renderCode(); renderPreview(); },
        }),
      ]);

      const toolbarRight = el("div", { style: "display:flex;align-items:center;gap:8px;" });
      const content = el("div", { class: "ac-preview-content ac-scroll" });

      if (state.fileId === "bench/latency.csv") {
        const q = state.csvSearch.trim().toLowerCase();
        let rows = CSV_ROWS.filter((r) => !q || r.env.toLowerCase().includes(q) || r.proto.toLowerCase().includes(q));
        if (state.csvSortKey && state.csvSortDir) {
          const k = state.csvSortKey;
          const mul = state.csvSortDir === "asc" ? 1 : -1;
          rows = rows.slice().sort((a, b) => {
            if (typeof a[k] === "number") return (a[k] - b[k]) * mul;
            return String(a[k]).localeCompare(String(b[k]), "zh-CN") * mul;
          });
        }

        const filterInput = el("input", {
          type: "search",
          class: "ac-search-input",
          placeholder: "筛选环境或协议…",
          value: state.csvSearch,
          "aria-label": "筛选表格行",
          onInput: (e) => {
            state.csvSearch = e.target.value;
            renderPreviewTable(tableHost);
          },
        });
        toolbarRight.appendChild(el("span", { class: "ac-card-sub ac-mono", text: `${rows.length} 行 × 5 列` }));
        toolbarRight.appendChild(filterInput);

        const tableHost = el("div", { class: "ac-table-wrap ac-scroll-xy" });
        function renderPreviewTable(target) {
          const qq = state.csvSearch.trim().toLowerCase();
          let filtered = CSV_ROWS.filter((r) => !qq || r.env.toLowerCase().includes(qq) || r.proto.toLowerCase().includes(qq));
          if (state.csvSortKey && state.csvSortDir) {
            const k = state.csvSortKey;
            const mul = state.csvSortDir === "asc" ? 1 : -1;
            filtered = filtered.slice().sort((a, b) => {
              if (typeof a[k] === "number") return (a[k] - b[k]) * mul;
              return String(a[k]).localeCompare(String(b[k]), "zh-CN") * mul;
            });
          }
          target.textContent = "";
          const theadRow = el("tr");
          CSV_COLUMNS.forEach((col) => {
            const arrow = state.csvSortKey === col.key
              ? (state.csvSortDir === "asc" ? " ↑" : state.csvSortDir === "desc" ? " ↓" : "")
              : "";
            const th = el("th", { class: col.numeric ? "is-num" : "" }, [
              el("button", {
                type: "button",
                text: `${col.label}${arrow}`,
                title: "点击排序（升序 / 降序 / 原序）",
                onClick: () => {
                  if (state.csvSortKey !== col.key) {
                    state.csvSortKey = col.key;
                    state.csvSortDir = "asc";
                  } else if (state.csvSortDir === "asc") {
                    state.csvSortDir = "desc";
                  } else {
                    state.csvSortKey = null;
                    state.csvSortDir = null;
                  }
                  renderPreviewTable(target);
                },
              }),
            ]);
            theadRow.appendChild(th);
          });
          const tbody = el("tbody");
          if (filtered.length === 0) {
            tbody.appendChild(el("tr", null, [
              el("td", { colspan: String(CSV_COLUMNS.length), text: "没有匹配的基准记录", style: "color:var(--muted);text-align:center;" }),
            ]));
          } else {
            filtered.forEach((r) => {
              tbody.appendChild(el("tr", null, [
                el("td", { text: r.env }),
                el("td", { class: "ac-mono", text: r.proto }),
                el("td", { class: "is-num", text: String(r.boot) }),
                el("td", { class: "is-num", text: String(r.mem) }),
                el("td", { class: "is-num", text: r.rtt.toFixed(1) }),
              ]));
            });
          }
          target.appendChild(el("table", { class: "ac-table", "aria-label": "连接延迟与内存数据表" }, [
            el("thead", null, [theadRow]),
            tbody,
          ]));
        }
        renderPreviewTable(tableHost);
        content.appendChild(tableHost);
      } else if (state.fileId === "docs/release-notes.md") {
        toolbarRight.appendChild(el("span", { class: "ac-pill is-emerald", text: "Markdown + Mermaid" }));
        const doc = el("div", { class: "ac-md-doc" }, [
          el("h3", { text: `AntiCode v0.4.2 说明（${host.name}）` }),
          el("h4", { text: "重点更新" }),
          el("ul", null, [
            el("li", null, ["内置推荐官方 ", el("code", { text: "language_server" }), " 升级至 ", el("code", { text: "v2.43.0" }), "，支持共享官方与隔离双开目录切换。"]),
            el("li", null, ["远程电脑接管采用 TLS 1.3（端口 ", el("code", { text: "47600" }), "）与证书 SHA-256 指纹固定，源码留在本地电脑。"]),
            el("li", null, ["手机互联 BaoCode Link v2 走原生 Iroh P2P（QUIC），支持局域网直连、打洞与加密中继。"]),
          ]),
          el("div", { class: "ac-mermaid-box" }, [
            el("div", { class: "ac-mermaid-head" }, [
              el("span", { text: "Mermaid 图表 · 跨端连接路径" }),
              el("span", { class: "ac-mono", text: "flowchart LR" }),
            ]),
            buildMermaidDiagram(),
          ]),
        ]);
        content.appendChild(doc);
      } else {
        toolbarRight.appendChild(el("span", { class: "ac-pill", text: "Rust 源码" }));
        content.appendChild(el("div", { class: "ac-preview-empty" }, [
          el("h4", { text: `${state.fileId} 属于纯文本源码文件` }),
          el("p", { text: "预览标签页支持 CSV/TSV 表格排序筛选、Markdown（Mermaid/KaTeX）、HTML、Notebook、SVG 与 20 MB 内媒体文件；源码文件请在代码视图中编辑（上限 2 MiB UTF-8）。" }),
          el("div", { class: "ac-preview-empty-actions" }, [
            el("button", { type: "button", class: "ac-btn is-primary", text: "回到代码视图", onClick: () => setCenterTab("code") }),
            el("button", {
              type: "button",
              class: "ac-btn",
              text: "预览 latency.csv 表格",
              onClick: () => { state.fileId = "bench/latency.csv"; renderTreeAndBreadcrumbs(); renderCode(); renderPreview(); },
            }),
            el("button", {
              type: "button",
              class: "ac-btn",
              text: "预览 release-notes.md",
              onClick: () => { state.fileId = "docs/release-notes.md"; renderTreeAndBreadcrumbs(); renderCode(); renderPreview(); },
            }),
          ]),
        ]));
      }

      centerPreviewPanel.appendChild(el("div", { class: "ac-preview-toolbar" }, [quickPick, toolbarRight]));
      centerPreviewPanel.appendChild(content);
    }

    function renderGit() {
      const host = currentHost();
      const stagedCount = state.gitFiles.filter((f) => f.staged).length;
      const unstagedCount = state.gitFiles.length - stagedCount;
      gitCountBadge.textContent = String(state.gitFiles.length);

      centerGitPanel.textContent = "";

      const allStaged = stagedCount === state.gitFiles.length;
      const head = el("div", { class: "ac-git-head" }, [
        el("div", { style: "display:flex;align-items:center;gap:7px;flex-wrap:wrap;" }, [
          el("span", { class: "ac-pill is-accent ac-mono", text: host.branch }),
          el("span", { class: "ac-card-sub", text: `已暂存 ${stagedCount} · 未暂存 ${unstagedCount}` }),
        ]),
        el("button", {
          type: "button",
          class: "ac-btn ac-btn-sm",
          text: allStaged ? "全部取消暂存" : "暂存全部更改",
          onClick: () => {
            state.gitFiles.forEach((f) => { f.staged = !allStaged; });
            renderGit();
          },
        }),
      ]);

      const fileList = el("div", { class: "ac-git-files ac-scroll" });
      state.gitFiles.forEach((f) => {
        const active = f.path === state.activeGitPath;
        fileList.appendChild(el("div", { class: `ac-git-file-row${active ? " is-active" : ""}` }, [
          el("button", {
            type: "button",
            class: "ac-git-file-pick",
            onClick: () => {
              state.activeGitPath = f.path;
              renderGit();
            },
          }, [
            el("span", { class: `ac-git-badge ${f.status === "M" ? "is-m" : "is-a"}`, text: f.status }),
            el("span", { class: "ac-git-file-path", text: f.path }),
            el("span", { class: "ac-pill", text: f.staged ? "已暂存" : "未暂存" }),
          ]),
          el("span", { class: "ac-git-stat" }, [
            el("span", { class: "is-add", text: `+${f.add}` }),
            el("span", { class: "is-del", text: `-${f.del}` }),
          ]),
          el("button", {
            type: "button",
            class: `ac-btn ac-btn-sm${f.staged ? "" : " is-primary"}`,
            text: f.staged ? "取消暂存" : "暂存",
            onClick: () => {
              f.staged = !f.staged;
              renderGit();
            },
          }),
        ]));
      });

      const selectedFile = state.gitFiles.find((f) => f.path === state.activeGitPath) || state.gitFiles[0];
      const diffView = el("div", { class: "ac-diff-view ac-scroll-xy" }, [
        el("div", { class: "ac-diff-hunk", text: `${selectedFile.path}  ${selectedFile.hunk}` }),
      ]);
      selectedFile.lines.forEach((ln) => {
        const cls = ln.type === "add" ? "is-add" : ln.type === "del" ? "is-del" : "";
        const sign = ln.type === "add" ? "+" : ln.type === "del" ? "-" : " ";
        diffView.appendChild(el("div", { class: `ac-diff-line ${cls}` }, [
          el("span", { class: "ac-diff-ln", text: String(ln.o) }),
          el("span", { class: "ac-diff-ln", text: String(ln.n) }),
          el("span", { class: "ac-diff-sign", text: sign }),
          el("span", { class: "ac-diff-text", text: ln.text }),
        ]));
      });

      centerGitPanel.appendChild(head);
      centerGitPanel.appendChild(fileList);
      centerGitPanel.appendChild(diffView);
    }

    function renderTerminal() {
      const host = currentHost();
      const env = currentEnv();
      const prefix = env.id === "remote" ? "[家里 Mac] " : "";

      centerTermPanel.textContent = "";
      const actionBtn = state.taskRunning
        ? el("button", {
            type: "button",
            class: "ac-btn ac-btn-sm is-danger",
            text: "停止",
            onClick: stopBgTask,
          })
        : el("button", {
            type: "button",
            class: "ac-btn ac-btn-sm is-primary",
            text: "重新运行",
            onClick: restartBgTask,
          });

      const head = el("div", { class: "ac-term-head" }, [
        el("div", { class: "ac-term-meta" }, [
          el("span", {
            class: `ac-pill ${state.taskRunning ? "is-emerald" : ""}`,
            text: state.taskRunning ? "运行中" : "已停止",
          }),
          el("span", { class: "ac-term-prompt", text: `${prefix}${host.prompt}` }),
        ]),
        actionBtn,
      ]);

      const body = el("div", { class: "ac-term-body ac-scroll" });
      state.termLogs.forEach((line) => {
        body.appendChild(el("div", { class: `ac-term-line ${line.cls}`, text: line.text }));
      });
      body.scrollTop = body.scrollHeight;

      centerTermPanel.appendChild(head);
      centerTermPanel.appendChild(body);
    }

    function stopBgTask() {
      if (!state.taskRunning) return;
      state.taskRunning = false;
      state.termLogs.push({ cls: "is-warn", text: "^C" });
      state.termLogs.push({ cls: "is-err", text: "process terminated by user (SIGTERM, exit code 130)" });
      syncTaskPill();
      renderTerminal();
    }

    function restartBgTask() {
      const host = currentHost();
      state.taskRunning = true;
      state.taskElapsedSec = 1;
      state.termExtraIdx = 0;
      state.termLogs = [
        { cls: "is-cmd", text: `$ ${host.termCmd}` },
        { cls: "is-muted", text: `   Running in ${host.workspacePath} (${host.name})` },
        { cls: "is-ok", text: "test ssh::tests::isolated_known_hosts ... ok" },
        { cls: "is-ok", text: "test remote_workspace::tls::pin_sha256_cert ... ok" },
      ];
      syncTaskPill();
      renderTerminal();
    }

    function setCenterTab(key) {
      state.centerTab = key;
      Object.entries(centerTabBtns).forEach(([k, btn]) => {
        const active = k === key;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-selected", String(active));
      });
      [centerCodePanel, centerPreviewPanel, centerGitPanel, centerTermPanel].forEach((panel) => {
        panel.classList.toggle("is-active", panel.dataset.centerPanel === key);
      });
    }

    /* ---- Chat & Approval Card ---- */

    function syncPolicyUi() {
      Object.entries(policyBtns).forEach(([k, b]) => {
        const active = k === state.policy;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-checked", String(active));
      });
      policyNoteEl.textContent = POLICY_META[state.policy].note;
    }

    function streamAgentReply(replyText, toolSummary) {
      if (streamTimer) {
        window.clearInterval(streamTimer);
        streamTimer = null;
      }
      const msg = {
        id: `m-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        role: "agent",
        text: "",
        streaming: true,
        toolSummary: null,
      };
      state.chatMessages.push(msg);
      renderChat();

      let idx = 0;
      const step = 3;
      streamTimer = window.setInterval(() => {
        idx = Math.min(replyText.length, idx + step);
        msg.text = replyText.slice(0, idx);
        if (idx >= replyText.length) {
          window.clearInterval(streamTimer);
          streamTimer = null;
          msg.streaming = false;
          if (toolSummary) msg.toolSummary = toolSummary;
        }
        renderChat();
      }, 24);
    }

    function handleApprovalAction(approved) {
      if (state.approvalState !== "pending") return;
      state.approvalState = approved ? "approved" : "denied";
      const chosenLabel = state.approvalOption === 0
        ? "阻断连接并弹窗核对"
        : "仅记录告警并等待手动放行";
      renderChat();

      if (approved) {
        streamAgentReply(
          `已按「${chosenLabel}」记录策略并完成 ssh::tests 验证：6 项单测全部通过，确认未读取 ~/.ssh 目录。`,
          { ok: true, cmd: "cargo test -p anticode-core ssh::tests", meta: "0.8s · exit 0 · 6 passed" },
        );
      } else {
        streamAgentReply(
          "已取消执行该终端命令。你可以随时切换审批策略或在底部发送新指令。",
          { ok: false, cmd: "cargo test -p anticode-core ssh::tests", meta: "已由用户拒绝" },
        );
      }
    }

    function handleChatSubmit(rawText) {
      const text = String(rawText || "").trim();
      if (!text) return;
      chatInputEl.value = "";
      state.chatMessages.push({
        id: `u-${Date.now()}`,
        role: "user",
        text,
      });
      renderChat();

      const host = currentHost();
      if (/单测|test/i.test(text)) {
        streamAgentReply(
          `已在 ${host.name}（${host.workspacePath}）执行核心单测，全部通过；可在左侧「终端」签页查看完整输出。`,
          { ok: true, cmd: "cargo test --workspace", meta: "1.4s · exit 0 · 18 passed" },
        );
      } else if (/ssh|指纹|known_hosts/i.test(text)) {
        state.fileId = "src-tauri/src/ssh.rs";
        renderTreeAndBreadcrumbs();
        renderCode();
        setCenterTab("code");
        streamAgentReply(
          "已定位到 src-tauri/src/ssh.rs：内置 russh 使用应用私有目录存储 Ed25519 密钥和 known_hosts.json，主机指纹变动时默认阻断连接。",
          { ok: true, cmd: "read_file src-tauri/src/ssh.rs", meta: "27 lines · 隔离校验正常" },
        );
      } else {
        streamAgentReply(
          `已收到「${text}」。当前工作环境为 ${currentEnv().label} / ${host.name}，审批策略为「${POLICY_META[state.policy].label}」。`,
          null,
        );
      }
    }

    function buildApprovalCard() {
      const resolved = state.approvalState !== "pending";
      const badgeText = state.approvalState === "approved"
        ? "已允许"
        : state.approvalState === "denied"
          ? "已拒绝"
          : "等待审批";
      const badgeCls = state.approvalState === "approved"
        ? "ac-pill is-emerald"
        : state.approvalState === "denied"
          ? "ac-pill is-rose"
          : "ac-pill is-amber";

      const opts = [
        "阻断连接并弹窗核对（推荐）",
        "仅记录告警并等待手动放行",
      ];

      const radioList = el("div", { class: "ac-radio-list", role: "radiogroup", "aria-label": "ask_question 选项" });
      opts.forEach((label, idx) => {
        const selected = state.approvalOption === idx;
        radioList.appendChild(el("button", {
          type: "button",
          class: `ac-radio-opt${selected ? " is-selected" : ""}`,
          role: "radio",
          "aria-checked": String(selected),
          disabled: resolved,
          onClick: () => {
            if (resolved) return;
            state.approvalOption = idx;
            renderChat();
          },
        }, [
          el("span", { class: "ac-radio-dot", "aria-hidden": "true" }),
          el("span", { text: label }),
        ]));
      });

      const actions = resolved
        ? null
        : el("div", { class: "ac-approval-actions" }, [
            el("button", {
              type: "button",
              class: "ac-btn ac-btn-sm is-primary",
              text: "允许运行",
              onClick: () => handleApprovalAction(true),
            }),
            el("button", {
              type: "button",
              class: "ac-btn ac-btn-sm",
              text: "拒绝",
              onClick: () => handleApprovalAction(false),
            }),
          ]);

      return el("div", { class: `ac-approval-card${resolved ? " is-resolved" : ""}` }, [
        el("div", { class: "ac-approval-head" }, [
          el("span", { text: "ask_question · 工具执行确认" }),
          el("span", { class: badgeCls, text: badgeText }),
        ]),
        el("div", { class: "ac-approval-q", text: "指纹不匹配时的默认处理策略？" }),
        radioList,
        el("div", { class: "ac-approval-cmd", text: "$ cargo test -p anticode-core ssh::tests" }),
        actions,
      ]);
    }

    function renderChat() {
      chatFeedEl.textContent = "";
      state.chatMessages.forEach((m, idx) => {
        const bubble = el("div", { class: "ac-msg-bubble" });
        bubble.appendChild(document.createTextNode(m.text));
        if (m.streaming) bubble.appendChild(el("span", { class: "ac-caret", "aria-hidden": "true" }));

        const msgWrap = el("div", { class: `ac-msg ${m.role === "user" ? "is-user" : "is-agent"}` }, [
          el("span", { class: "ac-msg-role", text: m.role === "user" ? "你" : "Agent" }),
          bubble,
        ]);

        if (m.toolSummary) {
          msgWrap.appendChild(el("div", { class: `ac-tool-done${m.toolSummary.ok ? "" : " is-denied"}` }, [
            el("span", null, [
              document.createTextNode(m.toolSummary.ok ? "✓ " : "✕ "),
              el("code", { text: m.toolSummary.cmd }),
            ]),
            el("span", { class: "ac-mono", text: m.toolSummary.meta }),
          ]));
        }

        chatFeedEl.appendChild(msgWrap);
        if (idx === 1) {
          chatFeedEl.appendChild(buildApprovalCard());
        }
      });
      chatFeedEl.scrollTop = chatFeedEl.scrollHeight;
    }

    /* ========================================================
       VIEW 2: 3D SWARM (LAZY LOAD + REAL BYTE PROGRESS BAR)
       ======================================================== */
    const swarmFrameHost = el("div", { class: "ac-swarm-frame-host" });
    const swarmStageEl = el("div", { class: "ac-loader-stage", text: "下载演示资源…" });
    const swarmPctEl = el("span", { class: "ac-progress-pct", text: "0%" });
    const swarmBytesEl = el("span", { class: "ac-progress-bytes", text: "等待加载…" });
    const swarmBarEl = el("div", { class: "ac-progress-bar" });
    const swarmTrackEl = el("div", {
      class: "ac-progress-track",
      role: "progressbar",
      "aria-label": "3D 蜂巢引擎加载进度",
      "aria-valuemin": "0",
      "aria-valuemax": "100",
      "aria-valuenow": "0",
    }, [swarmBarEl]);

    const swarmErrorEl = el("div", { class: "ac-loader-error" });
    const swarmRetryBtn = el("button", {
      type: "button",
      class: "ac-btn is-primary",
      text: "重试加载",
      onClick: () => {
        state.swarmStatus = "idle";
        startSwarmLazyLoad();
      },
    });
    const swarmFallbackBtn = el("button", {
      type: "button",
      class: "ac-btn",
      text: "查看实拍截图",
      onClick: () => {
        if (typeof options.onFallbackToScreenshot === "function") {
          options.onFallbackToScreenshot();
        }
      },
    });
    const swarmActionsEl = el("div", { class: "ac-loader-actions" }, [swarmRetryBtn, swarmFallbackBtn]);

    const swarmLoader = el("div", { class: "ac-swarm-loader" }, [
      el("div", { class: "ac-loader-card" }, [
        el("div", { class: "ac-loader-top" }, [
          el("div", { class: "ac-loader-hex" }, [iconHex()]),
          el("div", null, [
            el("div", { class: "ac-loader-title", text: "正在加载 3D 蜂巢引擎" }),
            swarmStageEl,
          ]),
        ]),
        el("div", { class: "ac-progress-meta" }, [swarmPctEl, swarmBytesEl]),
        swarmTrackEl,
        swarmErrorEl,
        swarmActionsEl,
      ]),
    ]);

    viewSwarm.appendChild(swarmFrameHost);
    viewSwarm.appendChild(swarmLoader);

    function setSwarmProgress(pct, stageText, bytesText) {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      swarmPctEl.textContent = `${clamped}%`;
      swarmBarEl.style.width = `${clamped}%`;
      swarmTrackEl.setAttribute("aria-valuenow", String(clamped));
      if (stageText !== undefined) swarmStageEl.textContent = stageText;
      if (bytesText !== undefined) swarmBytesEl.textContent = bytesText;
    }

    function postToSwarm(payload) {
      if (!state.swarmIframe || !state.swarmIframe.contentWindow) return;
      try {
        state.swarmIframe.contentWindow.postMessage(payload, "*");
      } catch {
        // Ignore cross-frame timing errors before frame initialization
      }
    }

    function finishSwarmReady() {
      if (state.swarmStatus === "ready" || state.swarmStatus === "error") return;
      if (state.swarmFallbackTimer) {
        window.clearTimeout(state.swarmFallbackTimer);
        state.swarmFallbackTimer = null;
      }
      state.swarmStatus = "ready";
      setSwarmProgress(100, "准备就绪");
      postToSwarm({ type: "anticode-theme", theme: state.theme });
      const shouldPause = !(state.isActive && state.activeTab === "swarm");
      postToSwarm({ type: "anticode-swarm-pause", paused: shouldPause });

      state.swarmFadeTimer = addTimeout(() => {
        swarmLoader.classList.add("is-hidden");
        addTimeout(() => {
          if (state.swarmStatus === "ready") {
            swarmLoader.hidden = true;
          }
        }, 300);
      }, 200);
    }

    function failSwarmLoad(reason) {
      if (state.swarmFallbackTimer) {
        window.clearTimeout(state.swarmFallbackTimer);
        state.swarmFallbackTimer = null;
      }
      state.swarmStatus = "error";
      swarmStageEl.textContent = "加载中断";
      swarmErrorEl.textContent = `无法加载 3D 蜂巢演示资源（${reason}）。可重试加载，或切回静态实拍截图浏览。`;
      swarmErrorEl.classList.add("is-visible");
      swarmActionsEl.classList.add("is-visible");
      swarmLoader.hidden = false;
      swarmLoader.classList.remove("is-hidden");
    }

    function injectEmbedConfig(htmlSource, themeMode) {
      const safeTheme = themeMode === "dark" ? "dark" : "light";
      const scriptTag = `<script>window.__ANTICODE_EMBED__={embed:true,theme:${JSON.stringify(safeTheme)}};</script>`;
      const headMatch = htmlSource.match(/<head\b[^>]*>/i);
      if (headMatch) {
        const idx = headMatch.index + headMatch[0].length;
        return htmlSource.slice(0, idx) + scriptTag + htmlSource.slice(idx);
      }
      return scriptTag + htmlSource;
    }

    async function startSwarmLazyLoad() {
      if (state.swarmStatus !== "idle") return;
      state.swarmStatus = "downloading";
      swarmLoader.hidden = false;
      swarmLoader.classList.remove("is-hidden");
      swarmErrorEl.classList.remove("is-visible");
      swarmActionsEl.classList.remove("is-visible");
      setSwarmProgress(2, "下载演示资源…", "正在连接…");

      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      state.swarmAbort = controller;

      try {
        const res = await fetch(swarmUrl, { signal: controller ? controller.signal : undefined });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const clRaw = res.headers.get("content-length");
        const totalBytes = clRaw && /^\d+$/.test(clRaw.trim()) ? Number(clRaw.trim()) : 0;
        let htmlText = "";
        let loadedBytes = 0;

        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader();
          const chunks = [];
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
              chunks.push(value);
              loadedBytes += value.byteLength;
              const pct = totalBytes > 0
                ? Math.min(85, Math.round((loadedBytes / totalBytes) * 85))
                : Math.min(85, Math.round(85 * (1 - Math.exp(-loadedBytes / 450000))));
              const bytesLabel = totalBytes > 0
                ? `${formatKB(loadedBytes)} / ${formatKB(totalBytes)}`
                : `已接收 ${formatKB(loadedBytes)}`;
              setSwarmProgress(pct, "下载演示资源…", bytesLabel);
            }
          }
          const merged = new Uint8Array(loadedBytes);
          let offset = 0;
          for (const c of chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          htmlText = new TextDecoder("utf-8").decode(merged);
        } else {
          htmlText = await res.text();
          loadedBytes = new Blob([htmlText]).size;
          const bytesLabel = totalBytes > 0
            ? `${formatKB(loadedBytes)} / ${formatKB(totalBytes)}`
            : `已接收 ${formatKB(loadedBytes)}`;
          setSwarmProgress(85, "下载演示资源…", bytesLabel);
        }

        if (state.swarmStatus !== "downloading") return;
        state.swarmStatus = "initializing";
        const finalBytesLabel = totalBytes > 0
          ? `${formatKB(loadedBytes)} / ${formatKB(totalBytes)}`
          : `已接收 ${formatKB(loadedBytes)}`;
        setSwarmProgress(92, "初始化 WebGL 场景…", finalBytesLabel);

        const injectedHtml = injectEmbedConfig(htmlText, state.theme);
        swarmFrameHost.textContent = "";
        const iframe = el("iframe", {
          class: "ac-swarm-iframe",
          title: "AntiCode 3D Swarm 协作蜂群交互演示",
          sandbox: "allow-scripts allow-same-origin",
        });

        iframe.addEventListener("load", () => {
          postToSwarm({ type: "anticode-theme", theme: state.theme });
          if (state.swarmStatus === "initializing") {
            state.swarmFallbackTimer = window.setTimeout(() => {
              finishSwarmReady();
            }, 1800);
          }
        });

        state.swarmIframe = iframe;
        iframe.srcdoc = injectedHtml;
        swarmFrameHost.appendChild(iframe);
      } catch (err) {
        if (err && err.name === "AbortError") return;
        failSwarmLoad(err && err.message ? err.message : "网络错误");
      } finally {
        state.swarmAbort = null;
      }
    }

    function onWindowMessage(event) {
      if (!state.swarmIframe || event.source !== state.swarmIframe.contentWindow) return;
      const data = event.data;
      if (data && typeof data === "object" && data.type === "anticode-swarm-ready") {
        finishSwarmReady();
      }
    }

    window.addEventListener("message", onWindowMessage);

    /* ========================================================
       VIEW 3: USAGE & QUOTA
       ======================================================== */

    function renderUsage() {
      const prof = USAGE_PROFILES[state.usageProfile] || USAGE_PROFILES.personal;
      const cur = state.currency;
      const hitRate = state.keepAlive ? 94.8 : 68.2;
      const estUsd = state.keepAlive ? prof.costUsdKeepAlive : prof.costUsdNoKeepAlive;

      const capMap = { "256K": 256, "512K": 512, "1M": 1024 };
      const capK = capMap[state.compaction] || 512;
      const usedK = prof.usedContextK;
      const remainK = Math.max(0, capK - usedK);
      const ratioPct = Math.min(100, Math.round((usedK / capK) * 100));
      const headroomFill = ratioPct >= 70 ? "is-amber" : ratioPct <= 25 ? "is-emerald" : "";

      viewUsage.textContent = "";
      const page = el("div", { class: "ac-pane-page ac-scroll" });

      // Header bar
      const accountSeg = el("div", { class: "ac-seg", role: "group", "aria-label": "切换演示账号" }, [
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.usageProfile === "personal" ? " is-active" : ""}`,
          text: "Pro · 个人账号",
          onClick: () => { state.usageProfile = "personal"; renderUsage(); },
        }),
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.usageProfile === "team" ? " is-active" : ""}`,
          text: "Team · GPU 节点",
          onClick: () => { state.usageProfile = "team"; renderUsage(); },
        }),
      ]);

      const curSeg = el("div", { class: "ac-seg", role: "radiogroup", "aria-label": "切换计价货币" }, [
        el("button", {
          type: "button",
          class: `ac-seg-btn${cur === "USD" ? " is-active" : ""}`,
          role: "radio",
          "aria-checked": String(cur === "USD"),
          text: "USD $",
          onClick: () => { state.currency = "USD"; renderUsage(); },
        }),
        el("button", {
          type: "button",
          class: `ac-seg-btn${cur === "CNY" ? " is-active" : ""}`,
          role: "radio",
          "aria-checked": String(cur === "CNY"),
          text: "CNY ¥",
          onClick: () => { state.currency = "CNY"; renderUsage(); },
        }),
      ]);

      const refreshBtn = el("button", {
        type: "button",
        class: "ac-btn ac-btn-sm",
        text: "刷新额度",
        onClick: () => {
          state.usageSyncText = "刚刚已同步 · 汇率 7.25";
          renderUsage();
        },
      });

      page.appendChild(el("div", { class: "ac-page-head" }, [
        el("div", { class: "ac-page-head-left" }, [
          el("h3", { text: "用量概览" }),
          accountSeg,
          el("span", { class: "ac-pill is-emerald" }, [
            el("span", { class: "ac-dot is-emerald" }),
            el("span", { text: `${prof.label} · ${state.usageSyncText}` }),
          ]),
        ]),
        el("div", { class: "ac-page-head-right" }, [curSeg, refreshBtn]),
      ]));

      // Model pools 3 cards
      const poolGrid = el("div", { class: "ac-quota-grid" });
      prof.pools.forEach((p) => {
        const fillCls = p.tone === "emerald" ? "is-emerald" : p.tone === "amber" ? "is-amber" : "";
        poolGrid.appendChild(el("div", { class: "ac-card" }, [
          el("div", { class: "ac-card-head" }, [
            el("span", { class: "ac-card-title", text: p.name }),
            el("span", { class: "ac-card-sub", text: p.models }),
          ]),
          el("div", { class: "ac-dual-bars" }, [
            el("div", null, [
              el("div", { class: "ac-metric-line" }, [el("span", { text: "5 小时限额" }), el("strong", { text: `${p.h5}%` })]),
              el("div", { class: "ac-bar-track" }, [el("div", { class: `ac-bar-fill ${fillCls}`, style: `width: ${p.h5}%` })]),
              el("div", { class: "ac-card-sub", style: "margin-top:4px;", text: p.h5Reset }),
            ]),
            el("div", null, [
              el("div", { class: "ac-metric-line" }, [el("span", { text: "周限额" }), el("strong", { text: `${p.week}%` })]),
              el("div", { class: "ac-bar-track" }, [el("div", { class: `ac-bar-fill ${fillCls}`, style: `width: ${p.week}%` })]),
              el("div", { class: "ac-card-sub", style: "margin-top:4px;", text: p.weekReset }),
            ]),
          ]),
          el("div", { class: "ac-card-foot" }, [
            el("span", { text: "周额度估算" }),
            el("strong", { text: `剩 ${formatMoney(p.remUsd, cur)} / 满 ${formatMoney(p.capUsd, cur)}` }),
          ]),
        ]));
      });
      page.appendChild(poolGrid);

      // Keep-alive switch + compaction threshold + live headroom bar
      const switchBtn = el("button", {
        type: "button",
        class: "ac-switch",
        role: "switch",
        "aria-checked": String(state.keepAlive),
        "aria-label": "切换 Prompt 缓存保活",
        onClick: () => {
          state.keepAlive = !state.keepAlive;
          renderUsage();
        },
      }, [el("span", { class: "ac-switch-knob" })]);

      const compSeg = el("div", { class: "ac-seg", role: "radiogroup", "aria-label": "自动压缩阈值" });
      ["256K", "512K", "1M"].forEach((t) => {
        compSeg.appendChild(el("button", {
          type: "button",
          class: `ac-seg-btn${state.compaction === t ? " is-active" : ""}`,
          role: "radio",
          "aria-checked": String(state.compaction === t),
          text: t,
          onClick: () => {
            state.compaction = t;
            renderUsage();
          },
        }));
      });

      const cacheNote = state.keepAlive
        ? `缓存保活已开启 · 预计命中 ${hitRate}%`
        : `缓存保活已关闭 · 5m 冷却后命中降至 ${hitRate}%`;

      page.appendChild(el("div", { class: "ac-control-bar" }, [
        el("div", { class: "ac-switch-wrap" }, [switchBtn, el("span", { text: "Prompt 缓存保活" })]),
        el("div", { class: "ac-threshold-group" }, [el("span", { text: "自动压缩阈值" }), compSeg]),
        el("div", { class: "ac-headroom" }, [
          el("div", { class: "ac-headroom-top" }, [
            el("span", { text: `上下文余量：已用 ${usedK}K / ${state.compaction}（距压缩剩 ${remainK}K）` }),
            el("strong", { text: `${ratioPct}%` }),
          ]),
          el("div", { class: "ac-bar-track" }, [
            el("div", { class: `ac-bar-fill ${headroomFill}`, style: `width: ${ratioPct}%` }),
          ]),
          el("div", { class: "ac-card-sub", text: cacheNote }),
        ]),
      ]));

      // Bottom: KPI stack + 3-layer dynamic pricing table
      const kpiStack = el("div", { class: "ac-kpi-stack" }, [
        el("div", { class: "ac-kpi-card" }, [
          el("span", { class: "ac-kpi-label", text: "本轮请求次数" }),
          el("span", { class: "ac-kpi-val", text: String(prof.requests) }),
          el("span", { class: "ac-kpi-sub", text: `成功 ${prof.requests} · 错误 0` }),
        ]),
        el("div", { class: "ac-kpi-card" }, [
          el("span", { class: "ac-kpi-label", text: "累计 Token / 缓存命中" }),
          el("span", { class: "ac-kpi-val", text: `${prof.tokensM.toFixed(2)}M` }),
          el("span", { class: "ac-kpi-sub", text: `缓存读取命中率 ${hitRate}%` }),
        ]),
        el("div", { class: "ac-kpi-card" }, [
          el("span", { class: "ac-kpi-label", text: `预估费用（${cur}，汇率 ${USD_TO_CNY}）` }),
          el("span", { class: "ac-kpi-val", text: formatMoney(estUsd, cur) }),
          el("span", { class: "ac-kpi-sub", text: `均次 ${formatMoney(estUsd / prof.requests, cur)}` }),
        ]),
      ]);

      const pricingTbody = el("tbody");
      PRICING_ROWS.forEach((row) => {
        pricingTbody.appendChild(el("tr", null, [
          el("td", { class: "ac-mono", text: row.model }),
          el("td", null, [el("span", { class: `ac-pill ${row.tierTone}`, text: row.tier })]),
          el("td", { class: "is-num", text: formatRate(row.input, cur) }),
          el("td", { class: "is-num", text: formatRate(row.cache, cur) }),
          el("td", { class: "is-num", text: formatRate(row.output, cur) }),
        ]));
      });

      const pricingCard = el("div", { class: "ac-card ac-pricing-card" }, [
        el("div", { class: "ac-card-head" }, [
          el("span", { class: "ac-card-title", text: `三层动态模型定价（每 1M Token · ${cur}）` }),
          el("div", { class: "ac-pricing-tiers" }, [
            el("span", { class: "ac-pill is-amber", text: "1. 自定义" }),
            el("span", { class: "ac-pill is-accent", text: "2. 远端 pricing.json" }),
            el("span", { class: "ac-pill", text: "3. 内置默认" }),
          ]),
        ]),
        el("div", { class: "ac-table-wrap ac-scroll-xy" }, [
          el("table", { class: "ac-table", "aria-label": "三层动态模型定价明细" }, [
            el("thead", null, [
              el("tr", null, [
                el("th", { text: "模型" }),
                el("th", { text: "定价来源" }),
                el("th", { class: "is-num", text: "输入 / 1M" }),
                el("th", { class: "is-num", text: "缓存读 / 1M" }),
                el("th", { class: "is-num", text: "输出 / 1M" }),
              ]),
            ]),
            pricingTbody,
          ]),
        ]),
      ]);

      page.appendChild(el("div", { class: "ac-usage-bottom" }, [kpiStack, pricingCard]));
      viewUsage.appendChild(page);
    }

    /* ========================================================
       VIEW 4: SETTINGS (CLIENTS / LS / CROSS-DEVICE)
       ======================================================== */

    let pairTimerTextEl = null;

    function triggerLsSwitch(client, nextVer) {
      if (client.lsVersion === nextVer || client.lsStatus !== "running") return;
      client.lsStatus = "checking";
      renderSettings();
      addTimeout(() => {
        client.lsStatus = "restarting";
        renderSettings();
        addTimeout(() => {
          client.lsVersion = nextVer;
          client.lsStatus = "running";
          renderSettings();
        }, 520);
      }, 380);
    }

    function triggerClientReconnect(client) {
      if (client.reconnecting) return;
      client.reconnecting = true;
      renderSettings();
      addTimeout(() => {
        client.activeDataMode = client.selectedDataMode;
        client.reconnecting = false;
        renderSettings();
      }, 450);
    }

    function renderSettings() {
      viewSettings.textContent = "";
      pairTimerTextEl = null;

      const page = el("div", { class: "ac-pane-page ac-scroll" });
      page.appendChild(el("div", { class: "ac-page-head" }, [
        el("div", { class: "ac-page-head-left" }, [
          el("h3", { text: "客户端与语言服务器 · 跨端协同" }),
          el("span", { class: "ac-pill is-emerald", text: "推荐内核 LS v2.43.0" }),
        ]),
        el("span", { class: "ac-card-sub", text: "数据目录与 LS 版本均按宿主独立生效" }),
      ]));

      // Left column: 3 client cards
      const leftCol = el("div", { class: "ac-settings-col" });
      state.clients.forEach((c) => {
        const dirtyMode = c.activeDataMode !== c.selectedDataMode;
        const lsPillText = c.lsStatus === "checking"
          ? "健康检查中…"
          : c.lsStatus === "restarting"
            ? "平滑重启中…"
            : `运行中 · ${c.lsVersion}`;
        const lsPillCls = c.lsStatus === "running" ? "ac-pill is-emerald" : "ac-pill is-amber";

        const dirSeg = el("div", { class: "ac-seg", role: "radiogroup", "aria-label": `${c.name} 数据目录模式` }, [
          el("button", {
            type: "button",
            class: `ac-seg-btn${c.selectedDataMode === "shared" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(c.selectedDataMode === "shared"),
            text: "共享官方目录",
            onClick: () => { c.selectedDataMode = "shared"; renderSettings(); },
          }),
          el("button", {
            type: "button",
            class: `ac-seg-btn${c.selectedDataMode === "isolated" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(c.selectedDataMode === "isolated"),
            text: "隔离双开目录",
            onClick: () => { c.selectedDataMode = "isolated"; renderSettings(); },
          }),
        ]);

        const lsSeg = el("div", { class: "ac-seg", role: "radiogroup", "aria-label": `${c.name} LS 版本` }, [
          el("button", {
            type: "button",
            class: `ac-seg-btn${c.lsVersion === "v2.43.0" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(c.lsVersion === "v2.43.0"),
            disabled: c.lsStatus !== "running",
            text: "LS v2.43.0",
            onClick: () => triggerLsSwitch(c, "v2.43.0"),
          }),
          el("button", {
            type: "button",
            class: `ac-seg-btn${c.lsVersion === "v2.42.0" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(c.lsVersion === "v2.42.0"),
            disabled: c.lsStatus !== "running",
            text: "v2.42.0",
            onClick: () => triggerLsSwitch(c, "v2.42.0"),
          }),
        ]);

        const reconnectBar = dirtyMode
          ? el("div", { class: "ac-reconnect-bar" }, [
              el("span", { text: c.reconnecting ? "正在平滑重连语言服务器…" : "数据目录模式已变更，需重连生效" }),
              el("button", {
                type: "button",
                class: "ac-btn ac-btn-sm is-primary",
                disabled: c.reconnecting,
                text: c.reconnecting ? "重连中…" : "立即重连",
                onClick: () => triggerClientReconnect(c),
              }),
            ])
          : null;

        leftCol.appendChild(el("div", { class: "ac-client-card" }, [
          el("div", { class: "ac-client-top" }, [
            el("div", { class: "ac-client-name" }, [
              el("span", { text: c.name }),
              el("span", { class: "ac-host-tag", text: c.tag }),
            ]),
            el("span", { class: lsPillCls }, [
              el("span", { class: `ac-dot ${c.lsStatus === "running" ? "is-emerald" : "is-amber"}` }),
              el("span", { text: lsPillText }),
            ]),
          ]),
          el("div", { class: "ac-client-row" }, [
            el("span", { text: "数据目录" }),
            dirSeg,
          ]),
          el("div", { class: "ac-client-row" }, [
            el("span", { class: "ac-mono", text: c.detail }),
            lsSeg,
          ]),
          reconnectBar,
        ]));
      });

      // Right column: Cross-device collaboration dual-tab card
      const xdevSeg = el("div", { class: "ac-seg", role: "tablist", "aria-label": "跨端协同方式" }, [
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.xdevTab === "remote" ? " is-active" : ""}`,
          role: "tab",
          "aria-selected": String(state.xdevTab === "remote"),
          text: "远程电脑接管",
          onClick: () => { state.xdevTab = "remote"; renderSettings(); },
        }),
        el("button", {
          type: "button",
          class: `ac-seg-btn${state.xdevTab === "mobile" ? " is-active" : ""}`,
          role: "tab",
          "aria-selected": String(state.xdevTab === "mobile"),
          text: "手机互联 (Link v2)",
          onClick: () => { state.xdevTab = "mobile"; renderSettings(); },
        }),
      ]);

      const xdevBody = el("div", { class: "ac-xdev-body" });

      if (state.xdevTab === "remote") {
        pairTimerTextEl = el("span", { class: "ac-mono", text: `有效期 ${formatCountdown(state.pairSeconds)}` });

        xdevBody.appendChild(el("div", { class: "ac-kv-box" }, [
          el("div", { class: "ac-kv-row" }, [
            el("span", { text: "网关监听地址" }),
            el("strong", { text: "192.168.1.24:47600" }),
          ]),
          el("div", { class: "ac-kv-row" }, [
            el("span", { text: "加密与校验" }),
            el("strong", { text: "TLS 1.3 · 证书指纹固定" }),
          ]),
          el("div", { class: "ac-kv-row" }, [
            el("span", { text: "SHA-256 指纹" }),
            el("strong", { text: "9f:4a:18:7d:…:c2:0e" }),
          ]),
        ]));

        xdevBody.appendChild(el("div", { class: "ac-pair-box" }, [
          el("div", { class: "ac-pair-head" }, [
            el("span", { text: "8 位一次性配对码" }),
            pairTimerTextEl,
          ]),
          el("div", { class: "ac-pair-code", text: formatPairCode(state.pairCode) }),
          el("div", { class: "ac-pair-actions" }, [
            el("button", {
              type: "button",
              class: "ac-btn ac-btn-sm",
              text: "重新生成",
              onClick: () => {
                let next = randomDigits(8);
                if (next === state.pairCode) next = randomDigits(8);
                state.pairCode = next;
                state.pairSeconds = 600;
                state.pairCopied = false;
                renderSettings();
              },
            }),
            el("button", {
              type: "button",
              class: "ac-btn ac-btn-sm is-primary",
              text: state.pairCopied ? "已复制连接码 ✓" : "复制连接码",
              onClick: () => {
                const uri = `anticode://connect?d=192.168.1.24:47600&code=${state.pairCode}`;
                copyText(uri).then(() => {
                  state.pairCopied = true;
                  renderSettings();
                  addTimeout(() => {
                    state.pairCopied = false;
                    if (state.activeTab === "settings" && state.xdevTab === "remote") renderSettings();
                  }, 1800);
                });
              },
            }),
          ]),
        ]));

        xdevBody.appendChild(el("p", {
          class: "ac-hint-note",
          text: "在另一台电脑输入 8 位配对码或打开 anticode://connect 链接即可接管本机工作区；源码与已挂载的 WSL2 / SSH 主机均留在本地电脑。",
        }));
      } else {
        const modeSeg = el("div", { class: "ac-seg", role: "radiogroup", "aria-label": "手机互联连接模式" }, [
          el("button", {
            type: "button",
            class: `ac-seg-btn${state.mobileMode === "auto" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(state.mobileMode === "auto"),
            text: "自动（直连优先 + 中继兜底）",
            onClick: () => { state.mobileMode = "auto"; renderSettings(); },
          }),
          el("button", {
            type: "button",
            class: `ac-seg-btn${state.mobileMode === "direct" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(state.mobileMode === "direct"),
            text: "仅直连",
            onClick: () => { state.mobileMode = "direct"; renderSettings(); },
          }),
          el("button", {
            type: "button",
            class: `ac-seg-btn${state.mobileMode === "custom" ? " is-active" : ""}`,
            role: "radio",
            "aria-checked": String(state.mobileMode === "custom"),
            text: "自定义中继",
            onClick: () => { state.mobileMode = "custom"; renderSettings(); },
          }),
        ]);

        const statusMap = {
          auto: { dot: "is-emerald", text: "UDP 47500 已就绪 · 局域网直连 / P2P 打洞，受限走加密中继" },
          direct: { dot: "is-accent", text: "UDP 47500 仅局域网直连 · 已停用外部中继节点" },
          custom: { dot: "is-amber", text: `UDP 47500 + 自建中继 ${state.customRelay}（端到端加密）` },
        };
        const st = statusMap[state.mobileMode] || statusMap.auto;

        xdevBody.appendChild(el("div", { class: "ac-qr-layout" }, [
          el("div", { class: "ac-qr-box" }, [buildQrSvg(state.mobileSecCode)]),
          el("div", { class: "ac-qr-info" }, [
            el("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:6px;" }, [
              el("span", { class: "ac-pill is-accent", text: "Iroh P2P · QUIC" }),
              el("button", {
                type: "button",
                class: "ac-btn ac-btn-sm",
                text: "刷新码",
                onClick: () => {
                  state.mobileSecCode = randomDigits(12);
                  renderSettings();
                },
              }),
            ]),
            el("span", { class: "ac-card-sub", text: "12 位安全校验码（手机扫码后核对）" }),
            el("div", { class: "ac-sec-code", text: formatSecurityCode(state.mobileSecCode) }),
          ]),
        ]));

        xdevBody.appendChild(el("div", { class: "ac-baocode-bar" }, [
          el("span", {
            class: "ac-baocode-note",
            text: "复用开源项目 BaoCode 手机端（Android APK / iOS TestFlight）",
          }),
          el("div", { class: "ac-baocode-actions" }, [
            el("a", {
              class: "ac-baocode-pill is-primary",
              href: "https://baocode.dev",
              target: "_blank",
              rel: "noopener noreferrer",
              text: "下载 BaoCode App ↗",
            }),
            el("a", {
              class: "ac-baocode-pill",
              href: "https://github.com/baocode-dev/baocode",
              target: "_blank",
              rel: "noopener noreferrer",
              text: "GitHub ↗",
            }),
          ]),
        ]));

        const relayStatusTextEl = el("span", { text: st.text });
        const relayWrap = el("div", { class: "ac-relay-box" }, [
          el("span", { class: "ac-card-sub", text: "网络穿透与中继策略" }),
          modeSeg,
          el("div", { class: "ac-relay-status" }, [
            el("span", { class: `ac-dot ${st.dot}` }),
            relayStatusTextEl,
          ]),
        ]);

        if (state.mobileMode === "custom") {
          relayWrap.appendChild(el("input", {
            type: "text",
            class: "ac-relay-input",
            value: state.customRelay,
            "aria-label": "自定义中继服务器地址",
            onInput: (e) => {
              state.customRelay = e.target.value;
              const addr = state.customRelay.trim() || "未填写节点地址";
              relayStatusTextEl.textContent = `UDP 47500 + 自建中继 ${addr}（端到端加密）`;
            },
          }));
        }

        xdevBody.appendChild(relayWrap);
        xdevBody.appendChild(el("p", {
          class: "ac-hint-note",
          text: "BaoCode 手机端可查看多主机对话、审批工具与 ask_question、撤销 Diff 与查看 Swarm，中继节点无法读取明文。",
        }));
      }

      const rightCol = el("div", { class: "ac-settings-col" }, [
        el("div", { class: "ac-xdev-card" }, [
          el("div", { class: "ac-card-head" }, [
            el("span", { class: "ac-card-title", text: "跨端协同" }),
            xdevSeg,
          ]),
          xdevBody,
        ]),
      ]);

      page.appendChild(el("div", { class: "ac-settings-grid" }, [leftCol, rightCol]));
      viewSettings.appendChild(page);
    }

    /* ========================================================
       Global Background Ticks & Click-Outside Handler
       ======================================================== */

    function onDocumentClick(e) {
      if (state.envMenuOpen && !envTrigger.contains(e.target) && !envPopover.contains(e.target)) {
        state.envMenuOpen = false;
        syncEnvDropdown();
      }
    }

    function onDocumentKeydown(e) {
      if (e.key === "Escape" && state.envMenuOpen) {
        state.envMenuOpen = false;
        syncEnvDropdown();
      }
    }

    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", onDocumentKeydown);

    // 1-second timer for task elapsed counter & remote pairing countdown
    addInterval(() => {
      if (!state.isActive) return;

      if (state.taskRunning) {
        state.taskElapsedSec += 1;
        syncTaskPill();
        if (state.taskElapsedSec % 5 === 0 && state.termExtraIdx < STREAM_TASK_LINES.length) {
          state.termLogs.push(STREAM_TASK_LINES[state.termExtraIdx]);
          state.termExtraIdx += 1;
          if (state.activeTab === "workspace" && state.centerTab === "terminal") {
            renderTerminal();
          }
        }
      }

      if (state.pairSeconds > 0) {
        state.pairSeconds -= 1;
        if (pairTimerTextEl) {
          pairTimerTextEl.textContent = `有效期 ${formatCountdown(state.pairSeconds)}`;
        }
      }
    }, 1000);

    /* ========================================================
       Public API Methods
       ======================================================== */

    function syncViews() {
      [viewWorkspace, viewSwarm, viewUsage, viewSettings].forEach((v) => {
        v.classList.toggle("is-active", v.dataset.view === state.activeTab);
      });
    }

    function selectTab(key) {
      if (!VALID_TABS.has(key)) return;
      const prevTab = state.activeTab;
      state.activeTab = key;
      syncViews();

      if (prevTab === "swarm" && key !== "swarm") {
        postToSwarm({ type: "anticode-swarm-pause", paused: true });
      }

      if (key === "swarm") {
        if (state.isActive) {
          if (state.swarmStatus === "idle") {
            startSwarmLazyLoad();
          } else if (state.swarmStatus === "ready") {
            postToSwarm({ type: "anticode-theme", theme: state.theme });
            postToSwarm({ type: "anticode-swarm-pause", paused: false });
          }
        }
      } else if (key === "usage") {
        renderUsage();
      } else if (key === "settings") {
        renderSettings();
      }

      emitTitle();
    }

    function setTheme(mode) {
      const normalized = mode === "dark" ? "dark" : "light";
      state.theme = normalized;
      root.dataset.acTheme = normalized;
      postToSwarm({ type: "anticode-theme", theme: normalized });
    }

    function setActive(isInteractive) {
      const next = Boolean(isInteractive);
      state.isActive = next;
      if (!next) {
        postToSwarm({ type: "anticode-swarm-pause", paused: true });
        return;
      }
      if (state.activeTab === "swarm") {
        if (state.swarmStatus === "idle") {
          startSwarmLazyLoad();
        } else if (state.swarmStatus === "ready") {
          postToSwarm({ type: "anticode-theme", theme: state.theme });
          postToSwarm({ type: "anticode-swarm-pause", paused: false });
        }
      }
    }

    function destroy() {
      document.removeEventListener("click", onDocumentClick);
      document.removeEventListener("keydown", onDocumentKeydown);
      window.removeEventListener("message", onWindowMessage);
      if (streamTimer) window.clearInterval(streamTimer);
      if (state.swarmFallbackTimer) window.clearTimeout(state.swarmFallbackTimer);
      if (state.swarmAbort) {
        try { state.swarmAbort.abort(); } catch { /* ignore */ }
      }
      timers.forEach((id) => window.clearTimeout(id));
      intervals.forEach((id) => window.clearInterval(id));
      timers.clear();
      intervals.clear();
    }

    // Initial render (strictly NO preload of swarmUrl on mount!)
    syncViews();
    syncEnvDropdown();
    syncTaskPill();
    renderHosts();
    renderTreeAndBreadcrumbs();
    renderCode();
    renderPreview();
    renderGit();
    renderTerminal();
    setCenterTab("code");
    syncPolicyUi();
    renderChat();
    renderUsage();
    renderSettings();

    return { selectTab, setTheme, setActive, destroy };
  }

  window.AntiCodeShowcase = {
    mount(containerEl, opts) {
      if (!containerEl) return;
      if (activeInstance) {
        activeInstance.destroy();
        activeInstance = null;
      }
      activeInstance = createShowcaseInstance(containerEl, opts);
    },
    selectTab(key) {
      if (activeInstance) activeInstance.selectTab(key);
    },
    setTheme(mode) {
      if (activeInstance) activeInstance.setTheme(mode);
    },
    setActive(isInteractive) {
      if (activeInstance) activeInstance.setActive(isInteractive);
    },
  };
})();
