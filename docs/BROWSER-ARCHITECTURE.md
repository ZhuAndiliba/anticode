# AntiCode 工作台内置浏览器与 AI 调试能力架构设计

> **文档状态**：已定稿并结合 Phase 0 实测结论更新（覆盖 Phase 0 → Phase 4 全量设计）  
> **适用技术栈**：Tauri 2.13 + SolidJS 1.9 + Rust 2024  
> **设计原则**：KISS 极简、安全默认收口（Fail-Closed）、本地/远程同构、零常驻开销、严守 [`plugin-first`](../.agents/skills/plugin-first/SKILL.md) 与 [`ui-standards`](../.agents/skills/ui-standards/SKILL.md)

---

## 一、背景、核心决策与架构总览

### 1.1 背景与产品目标

在 AntiCode 中，开发者既需要调试当前项目的本地开发服务（`localhost:PORT`，含本机、WSL2 与远程 SSH 开发机），也需要排查任意外部网站（登录态页面、三方 OAuth 回调、文档/管理后台），并且希望在「公司连家里（`remote_workspace`）」模式下同样能无感查看与操控宿主机浏览器，同时让 Antigravity AI 具备稳定、可控的 DOM / Console / Network / 截图 / 交互调试能力。

核心架构决策如下：

1. **独立工作台 Tab**：在右侧工作台顶栏新增第 7 个标签页「浏览器」（紧邻「预览」），同时兼容 Agent 模式、IDE 模式与「宽屏展开 / 独立大窗」，默认收起且懒加载，未启用时对现有功能零退化。
2. **双引擎架构（默认 Tauri 2 原生子 WebView + 按需 Chrome for Testing 兜底），0 MB 打进安装包**：
   - **默认「原生浏览器」引擎（[`native_webview.rs`](../src-tauri/src/browser/native_webview.rs)）**：基于 Tauri 2 官方 `Window::add_child(WebviewBuilder)` 挂载操作系统真浏览器视图（macOS WKWebView / Windows WebView2 / Linux WebKitGTK），**0 MB 安装包增量、免下载内核开箱即用**，提供 120Hz 原生滚动、原生字体、原生中文输入法与独立持久化 Profile（`~/.antigravity-desktop/browser/profiles/native`）。宿主 ACL 收紧至 `"webviews": ["main"]` 并配合 `on_navigation` 双重阻断外部网页访问任何宿主 IPC 或 L3 危险目标；通过纯 JS 调试探针（零 Tauri IPC）接入既有 13 个 MCP 工具与底部 Console / Network 抽屉，同时支持一键弹出原生 Web Inspector / DevTools，并在主界面出现遮挡弹窗或重叠菜单时自动临时隐藏避让。远程工作区 / SSH 下输入 `localhost:<PORT>` 会自动复用端口转发并在本地原生视图真渲染。
   - **可选「Chrome 引擎」（按需下载官方完整版 Chrome for Testing）**：保留既有 `--headless=new` + CDP 二进制推帧与多源断点续传能力，用于公司远程访问家里电脑外网登录态、全量 CDP 网络抓包与像素级截图场景，可在浏览器顶栏一键切换。
3. **懒启动 + 闲置休眠 + 隔离持久化 Profile**：默认 `Stopped` 零进程零内存；闲置 10 分钟优雅调用 `Browser.close` 刷盘退出；Profile 独立存放在 `~/.antigravity-desktop/browser/profiles/default`，保留外部站登录态且与用户日常 Chrome 物理隔离。
4. **本地与远程零差异的二进制媒体流**：复用既有 9 字节 `BinaryPacket`（`MediaFrame = 1` / `MediaInput = 2` / `BinaryBlob = 3`），结合 Tauri 2 `Channel<InvokeResponseBody>` 的 `InvokeResponseBody::Raw` 零 Base64 直通与 `LatestFrameSlot` 单槽覆盖器，彻底杜绝延迟雪球与控制面阻塞。
5. **宿主机内置轻量 Streamable HTTP MCP**：基于 Antigravity LS 2.43.0 实测验证的 Streamable HTTP MCP（纯 `http://127.0.0.1:<port>/mcp` + 256-bit Bearer Token），提供 **13 个读写彻底分离**的高内聚工具，并通过 Local / WSL2 NAT 零防火墙桥 / `russh 0.66.1` 双向端口转发统一打通三类开发环境。
6. **安全前置止血与人工绝对优先**：同步修复既有 **6 项 Desktop/Mobile 审批静默放行漏洞（V1–V6）**，建立 Rust 单一可信审批策略源（[`approval_policy.rs`](../src-tauri/src/approval_policy.rs)）、四级权限模型、SSRF/端口黑名单及毫秒级人工接管抢占锁（`ERR_HUMAN_TAKEOVER`）。

### 1.2 Phase 0 实测硬结论与关键事实纠偏

| 核查维度 | 实测结论与硬约束 |
| --- | --- |
| **LS 2.43.0 `mcp_config.json` 实际路径（重大纠偏）** | 隔离实测证明 LS 2.43.0 **不读取** `~/.gemini/<app_data_dir>/mcp_config.json`，而是读取 **`~/.gemini/<config_dir>/mcp_config.json`**（默认 **`~/.gemini/config/mcp_config.json`**，原生支持 `--config_dir`）。注册与清理以 `~/.gemini/config/mcp_config.json` 为主路径（兼容旧版回退），并依赖按 Token 精准匹配撤回 + `supervise.py` 退出清理保护 Shared 模式下的官方 IDE |
| **LS 2.43.0 HTTP MCP 传输与握手** | 1. 原生接受纯 HTTP `http://127.0.0.1:<port>/mcp`（无需 HTTPS 即可达 `MCP_SERVER_STATUS_READY`），`url`（推荐）与 `serverUrl`（兼容）均支持；<br>2. **仅支持 Streamable HTTP（2025-11-25 / 2025-03-26）**，不支持 Legacy HTTP+SSE（2024-11-05）；<br>3. 握手顺序：`POST /mcp`（试探 `server/discover` → 回退）→ `POST /mcp`（`initialize`）→ `GET /mcp`（SSE 可选，`405` 优雅继续）→ `POST /mcp`（`notifications/initialized` → `202`）→ `POST /mcp`（`tools/list`）；<br>4. 请求无 `Origin` 头（`null`）、`Host: 127.0.0.1:<port>`、`Content-Type: application/json`，与四道安全门禁 100% 兼容 |
| **LS 2.43.0 `headers` 与 `${env:...}` 实测** | `headers`（含 `Authorization: Bearer <token>`）**100% 原样透传**；**`${env:VAR}` 与 `${VAR}` 均不展开**（收到原样字面量）。故采用每会话随机 256-bit Bearer Token + Unix `0600` 文件权限 + 启动轮换 + 退出按 Token 精准撤回 |
| **`RefreshMcpServers` 热重载** | 修改 `mcp_config.json` 后调用 `RefreshMcpServers`（`200 {}`），1.5s 内无重启切换至新 MCP 端点达 `READY` |
| **Chrome for Testing 平台覆盖** | 实测 Google CfT（`159.0.8154.112`）与 `cdn.npmmirror.com` 均已原生覆盖 **5 大主力平台**（`mac-arm64` / `mac-x64` / `win64` / `linux64` / `linux-arm64`，201–218 MB）；仅 `win-arm64`、离线内网机与受限 Linux 需走设置页「自定义内核路径」兜底 |
| **Tauri 2 零 Base64 路径** | `Channel<InvokeResponseBody>::send(Raw)` 对 `>= 1024 B` 帧走原生 fetch `ArrayBuffer` 零 Base64；[`remote_dispatch.rs`](../src-tauri/src/remote_dispatch.rs) 的 `stream_channel` 会将 `Raw` 转 Base64，因此媒体流严格独立走二进制通道 |
| **CDP 编码支持区分** | CDP `Page.startScreencast` 仅原生支持 `jpeg \| png`（常规帧默认 `JPEG` 零转码直通）；`Page.captureScreenshot` 原生支持 `webp \| jpeg \| png`（静止高清补帧与 MCP 截图可选 WebP） |

### 1.3 系统架构总览

```mermaid
flowchart LR
    subgraph Client["前端界面层 (SolidJS 1.9 / 本机或公司远程客户端)"]
        UI["BrowserPanel + Toolbar + DevTools 抽屉 + SlotHost(browser.panel)"]
        Canvas["Retina Canvas + SVG AI 高亮 + 隐藏 IME 代理"]
        Backend["src/lib/backend.ts (统一 invoke / openBinaryStream / sendBinaryPacket)"]
        Composer["ChatComposer (既有 PastedTextCapsule 零侵入引用)"]
        UI --> Canvas
        UI --> Composer
        Canvas --> Backend
        UI --> Backend
    end

    subgraph Transport["统一传输桥"]
        LocalIPC["本机 Tauri 2 IPC (InvokeResponseBody::Raw / InvokeBody::Raw)"]
        RemoteWS["Remote Workspace TLS 1.3 WSS (control > BinaryBlob > LatestFrameSlot MediaFrame)"]
        MobileQUIC["Mobile Link iroh QUIC (open_uni 无压缩 MediaFrame 流)"]
        Backend --> LocalIPC
        Backend --> RemoteWS
    end

    subgraph Host["Rust 宿主机可信控制面 (src-tauri/src/browser/ + approval_policy.rs)"]
        Guard["安全与审批守卫 (approval_policy.rs / SSRF 黑名单 / 人工接管锁)"]
        Hub["BrowserScreencastHub + DevTools 环形缓冲"]
        Proc["ChromeProcessManager 状态机 + CdpTransport"]
        Runtime["CfT 国内多源下载器 + 校验 + 原子解压"]
        McpSrv["内置 Streamable HTTP MCP Server (127.0.0.1:0 + 256-bit Bearer Token)"]
        Tunnel["TunnelManager (Local / WSL2 NAT 复用桥 / russh 双向转发)"]
        LocalIPC --> Hub
        LocalIPC --> Guard
        RemoteWS --> Hub
        RemoteWS --> Guard
        MobileQUIC --> Hub
        Guard --> Proc
        Hub --> Proc
        McpSrv --> Guard
        Runtime -.->|"按需安装"| Proc
    end

    subgraph RuntimeEnv["浏览器与开发环境"]
        Chrome["Chrome for Testing (--headless=new + 独立持久化 Profile)"]
        LS["Antigravity LS (Local / WSL2 / 远程 SSH)"]
        DevSrv["目标开发服务 (localhost:PORT) 与外部公网站点"]
        Proc -->|"Unix Pipe / Win Loopback WS"| Chrome
        LS -->|"Streamable HTTP MCP"| Tunnel
        Tunnel --> McpSrv
        Chrome -->|"本机直连或 russh 正向转发"| DevSrv
    end
```

---

## 二、国内内核下载加速与生命周期管理

### 2.1 国内下载加速策略与镜像实测清单

| 镜像 / 清单源 | 实测结论 | 技术证据与定位 |
| --- | --- | --- |
| `https://cdn.npmmirror.com/binaries/chrome-for-testing/{ver}/{plat}/chrome-{plat}.zip` | **可用（国内主力源）** | 5 平台全量同步、HTTP/2 `206 Partial Content`、`Accept-Ranges: bytes`、4 路并发 Range TTFB `83~85ms` 零限流；5 包 `content-md5` 与官方 `x-goog-hash: md5` 及大小 100% 一致 |
| `https://registry.npmmirror.com/-/binary/chrome-for-testing/{ver}/{plat}/chrome-{plat}.zip` | **可用（国内备用 302 入口）** | 302 调度至阿里云 CDN（注意不镜像 `last-known-good-versions-with-downloads.json`） |
| `https://storage.googleapis.com/chrome-for-testing-public/{ver}/{plat}/chrome-{plat}.zip` | **可用（官方直连/代理源）** | 海外网络或代理环境直达 |
| `https://cdn.jsdelivr.net/gh/GoogleChromeLabs/chrome-for-testing@main/data/last-known-good-versions-with-downloads.json` | **可用（国内清单镜像）** | HTTP 206 可达，与 `googlechromelabs.github.io` 零秒差同步 |
| `mirrors.huaweicloud.com/chrome-for-testing/...` | **严禁列入（假 200 陷阱）** | 返回 HTTP 200 Angular SPA HTML |
| 腾讯 / 阿里 / 清华 / 中科大 / 北外源 | **严禁列入（不可用）** | 实测返回 404 / 403 |

核心下载链路（[`src-tauri/src/browser/runtime.rs`](../src-tauri/src/browser/runtime.rs) 与 [`scripts/sync-cft-manifest.mjs`](../scripts/sync-cft-manifest.mjs)）：

1. **Happy Eyeballs 竞速探活 + 假 200 门禁**：并发向自定义镜像前缀 → `cdn.npmmirror.com` → `registry.npmmirror.com` → `storage.googleapis.com` 发起 `Range: bytes=0-0`（超时 `3s`），严格校验 `status ∈ {200, 206}`、`Content-Type` 非 `text/html`、总大小 `> 50 MiB`；下载中连续超时或持续 15s 低于 `64 KB/s` 自动切换候选源续传。
2. **4 路并发 8 MiB 分块断点续传**：写入 `~/.antigravity-desktop/browser/downloads/<ver>-<plat>.zip.part` + `.meta.json`，支持取消、断网、重启续传与 120ms 节流进度事件。
3. **双轨校验**：已内置官方 SHA-256 的平台强制 SHA-256 核验；动态更新轨道按官方 `x-goog-hash: md5` + ZIP 全条目 CRC32 + 可执行文件魔数（Mach-O / PE / ELF）+ macOS `codesign --verify` 核验。
4. **代理与自定义镜像**：下载器默认继承系统代理，可选 `browserDownloadProxy` 与 `browserCustomMirrorBase`；本地 CDP / MCP 始终显式 `.no_proxy()`。

### 2.2 防污染原子解压与懒启动生命周期

目录统一落在 `~/.antigravity-desktop/browser/`（`downloads/`、`staging/`、`runtimes/<ver>/<plat>/`、`current.json`、`profiles/default/`）。关键防线：
- **防 ZIP Slip 与 macOS Symlink 还原**：校验 `entry.enclosed_name()`，对 `.app` 内相对 symlink 校验不逃逸 `staging` 后还原并恢复 `0o755` 权限；macOS 激活后清理 `com.apple.quarantine`；Linux 启动前执行 `ldd` 预检并严禁默认 `--no-sandbox`；Windows 复用 [`src-tauri/src/process_job.rs`](../src-tauri/src/process_job.rs) `windows_job` 托管整个 Chrome 进程树。
- **状态机与休眠**：`Stopped → Starting (15s) → Running → Idle → Sleeping (闲置 10 分钟调 Browser.close 刷盘退出)`；[`main.rs`](../src-tauri/src/main.rs) `RunEvent::Exit` 并发关闭浏览器。
- **跨平台 `CdpTransport`**：macOS/Linux 使用 `--remote-debugging-pipe`（零监听端口）；Windows 使用 `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`（不传 `--remote-allow-origins=*`）。
- **反风控与多 Tab 治理**：`--headless=new`、`--disable-blink-features=AutomationControlled`、同步一致的 `User-Agent` 与 `Sec-CH-UA` Client Hints、单进程最多 8 个 Tab、仅当前聚焦 1 个 Tab 推流、启动前自动清理过期 `SingletonLock`、提供 `browser_profile_clear("cache" | "all")`。

---

## 三、统一媒体帧流与输入协议

### 3.1 `BinaryChannelKind` 二进制线格式（全 Big-Endian）

复用 [`src-tauri/src/remote_workspace/protocol.rs`](../src-tauri/src/remote_workspace/protocol.rs) 既有的 9 字节外头（`PROTOCOL_VERSION = 1` 向后兼容）：`[0] u8 kind` ｜ `[1..5] u32 stream_id` ｜ `[5..9] u32 seq` ｜ `[9..] payload`。

#### A. 下行视频帧：`BinaryChannelKind::MediaFrame = 1`（内层 24B 定长头 + 图像字节）

| 偏移 | 类型 | 字段 | 语义 |
| --- | --- | --- | --- |
| `0` | `u8` | `ver_flags` | 高 4 位 `0x1`；`bit0=FULL_FRAME`，`bit1=AI_CONTROLLING`，`bit2=DEGRADED`，`bit3=PREEMPTED` |
| `1` | `u8` | `codec` | `1 = JPEG`（默认直通），`2 = WebP`，`3 = PNG` |
| `2..4` | `u16` | `dpr_x100` | `round(dpr * 100)` |
| `4..6` | `u16` | `css_width` | 逻辑视口宽（CSS px） |
| `6..8` | `u16` | `css_height` | 逻辑视口高（CSS px） |
| `8..10` | `u16` | `pixel_width` | 实际编码宽 |
| `10..12` | `u16` | `pixel_height` | 实际编码高 |
| `12..16` | `u32` | `cdp_session_id` | CDP `Page.screencastFrame.sessionId` |
| `16..24` | `u64` | `capture_ts_ms` | 宿主机采集时间戳（epoch ms） |
| `24..` | `[u8]` | `image_bytes` | 图像荷载（硬上限 `4 MiB`） |

#### B. 上行高频确认与输入：`BinaryChannelKind::MediaInput = 2`

| 操作码 | 长度 | Big-Endian 布局 | 说明 |
| --- | --- | --- | --- |
| `0x01` (`FRAME_ACK`) | `13 B` | `[u8 1][u32 ack_frame_seq][u32 cdp_session_id][u16 client_decode_ms][u16 queued_ms]` | 驱动 CDP 背压与 RTT/AIMD 估算 |
| `0x02` (`POINTER_MOVE`) | `12 B` | `[u8 2][u8 buttons][u8 modifiers][u8 0][f32 x][f32 y]` | 前端 rAF 合帧下发 |
| `0x03` (`WHEEL`) | `20 B` | `[u8 3][u8 modifiers][u16 0][f32 x][f32 y][f32 delta_x][f32 delta_y]` | 前端 16–33ms 累加 delta 合帧 |

#### C. Phase 4 跨 WSS 回环 TCP 隧道：`BinaryChannelKind::BinaryBlob = 3`

`stream_id = conn_id`，`seq = chunk_seq`，内层子帧 `TcpTunnelFrame`：
- `0x01` `Open { target_port: u16 }`（3B，宿主机严格限连 `127.0.0.1:<target_port>` 且经 `BlockedPortChecker` 拦阻控制面端口）
- `0x02` `OpenOk`（1B）
- `0x03` `Data(Vec<u8>)`（单块 `<= 64 KiB`）
- `0x04` `Close { reason: String }`

### 3.2 三级背压、丢旧保新与零 Base64 直通

1. **源头背压（CDP 层，[`browser/screencast.rs`](../src-tauri/src/browser/screencast.rs)）**：`BrowserScreencastHub` 维护每 Tab 单条 CDP 订阅与 `MAX_IN_FLIGHT = 2` 滑动窗口；最快活跃订阅者 `FRAME_ACK` 立即触发 `Page.screencastFrameAck`，全员超时 `350ms` 触发兜底 ACK 防假死；慢端独立覆盖丢旧帧。
2. **传输层单槽覆盖器（[`remote_workspace/protocol.rs`](../src-tauri/src/remote_workspace/protocol.rs) & [`mod.rs`](../src-tauri/src/remote_workspace/mod.rs)）**：`LatestFrameSlot` / `LatestRawFrameSlot` 拥塞时原子覆盖旧帧（Drop-Oldest）；服务端写循环维持四级 `tokio::select! { biased; close -> control -> binary_tunnel -> media_frame }`，聊天/文件/终端控制帧绝对优先。
3. **WebView 零 Base64 直通**：本机走 Tauri 2 `Channel<InvokeResponseBody>::send(Raw)`；远程由公司端 Rust 收到 `WsMessage::Binary` 后通过 `LatestRawFrameSlot` 零解码原样透传给前端 `Channel<ArrayBuffer>`；上行经 `InvokeBody::Raw` 零 JSON 发送。

### 3.3 权威 Tauri 命令与路由归属

在 [`src/lib/backend.ts`](../src/lib/backend.ts) 中新增 `openBinaryStream` 与 `sendBinaryPacket`，业务组件零 `isRemoteWorkspaceConnected()` 分支：

| 分类 | 命令名 | 路由归属 |
| --- | --- | --- |
| **二进制桥接 & 转发 & 外部打开** | `remote_workspace_proxy_binary_stream`、`remote_workspace_send_binary`、`remote_workspace_tcp_forward_open`、`remote_workspace_tcp_forward_stop`、`open_external_url` | **`LOCAL_ONLY_COMMANDS`** |
| **内核与数据** | `browser_runtime_status`、`browser_runtime_install`、`browser_runtime_cancel_install`、`browser_runtime_set_custom_path`、`browser_profile_clear` | 本机 / 远程代理 |
| **标签与导航** | `browser_tab_list`、`browser_tab_create`、`browser_tab_close`、`browser_tab_activate`、`browser_tab_navigate`、`browser_tab_resize` | 本机 / 远程代理 |
| **媒体流与高频输入** | `browser_stream_subscribe`、`browser_stream_unsubscribe`、`browser_binary_input` | 专用二进制通道 |
| **低频可靠输入** | `browser_input_mouse`、`browser_input_key`、`browser_input_ime_insert`、`browser_input_clipboard` | 本机 / 远程代理 |
| **调试与接管** | `browser_devtools_subscribe`、`browser_network_body`、`browser_control_takeover`、`browser_control_release`、`browser_control_status` | 本机 / 远程代理 |
| **SSH 端口转发** | `browser_ssh_forward_open`、`browser_ssh_forward_stop` | 本机 / 远程代理 |

### 3.4 三场景带宽策略与手机端（`mobile_link`）复用

- **静止阅读**（停滚 `>= 300ms`）：高清关键帧（JPEG q=88 / WebP q=85，最大长边 1600px）后 `0 fps` 待机，**0–20 KB/s**。
- **正常滚动**（`RTT < 60ms` 无丢帧）：JPEG q=68，1x 逻辑分辨率，15–20 fps，**0.55–1.3 MB/s**。
- **弱网/公网**（`RTT > 120ms` 或 2s 内丢帧 `>= 3`）：AIMD 降级至 JPEG q=52、0.75x（960×600）、6–10 fps 并置 `DEGRADED`，稳态 3s（`RTT < 80ms`）渐进恢复，**100–250 KB/s**。
- **手机端复用（[`mobile_link/bridge.rs`](../src-tauri/src/mobile_link/bridge.rs) & [`frame.rs`](../src-tauri/src/mobile_link/frame.rs) & [`peer.rs`](../src-tauri/src/mobile_link/peer.rs)）**：激活 `screenStatus` / `screenStream` RPC，在 `iroh` 连接上开辟独立单向流 `open_uni()`，通过 `write_raw_frame`（`flags = 0` 跳过 deflate 压缩）直传同一 `BinaryPacket(MediaFrame)`；按 `480px` 宽、q=55、5–8 fps 仅需 **70–150 KB/s**。

---

## 四、内置 Streamable HTTP MCP 服务与多环境隧道

### 4.1 协议实现与端口四道硬门禁

基于 `httparse` + `tokio::net::TcpListener` 实现轻量 HTTP/1.1 Streamable HTTP MCP 服务端：
1. **严格回环随机端口**：`TcpListener::bind("127.0.0.1:0")`，每次启动轮换端口与密钥。
2. **256-bit 每会话随机 Bearer Token**：`getrandom` 生成 32 字节 Base64URL 令牌，校验使用常量时间比对 `constant_time_eq_str`；严禁出现在 URL query 或日志中。
3. **防 DNS Rebinding 与 CSRF**：`Host` 必须精确匹配 `127.0.0.1:<port>` 或 `localhost:<port>`；**拒绝任意非空 `Origin` 请求头（`403 Forbidden`）** 且不返回 CORS 头；`POST` 强制校验 `Content-Type: application/json`，请求体上限 `1 MiB`，全响应附 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。
4. **兼容 MCP 探活**：无鉴权 `HEAD /mcp` 返回 `401`，同时为 [`diagnostics.rs`](../src-tauri/src/diagnostics.rs) 探测回环地址补 `.no_proxy()`。

### 4.2 13 个读写彻底分离的 MCP 工具契约

| # | 工具名 | 风险层 | 职责与护栏 |
| --- | --- | --- | --- |
| 1 | `browser_state` | **L0 只读** | 当前页 URL/标题/视口/焦点/转发提示，**聚合返回 `activeTabId` 与全部 `tabs`** |
| 2 | `browser_snapshot` | **L0 只读** | AXTree 紧凑快照 + 稳定短引用 `ref: "e1".."eN"`，密码框值强制脱敏 |
| 3 | `browser_dom_query` | **L0 只读** | 选择器查询（`text \| outerHTML \| attributes \| box`），密码值脱敏 |
| 4 | `browser_wait` | **L0 只读** | 等待选择器/文本/URL/网络空闲（上限 30s） |
| 5 | `browser_screenshot` | **L0 只读** | CDP `Page.captureScreenshot`（支持 WebP/JPEG/PNG）返回原生 `image` block |
| 6 | `browser_console` | **L0 只读** | 纯只读（不含 `clear`），返回缓冲日志与堆栈前 5 帧 |
| 7 | `browser_network` | **L0 只读** | `list` 元数据 / `detail` 按需截断 `32 KiB` 并脱敏敏感 Header |
| 8 | `browser_tabs` | **L1 交互** | 仅负责 `new \| select \| close`（受 8 Tab 上限约束） |
| 9 | `browser_navigate` | **L1 交互** | `goto \| reload \| back \| forward`，必经 L3 SSRF 守卫 |
| 10 | `browser_click` | **L1 交互** | 按 `ref`/选择器/坐标点击，同步广播前端 AI 高亮环 |
| 11 | `browser_type` | **L1 交互** | 文本走 `Input.insertText`（原生支持中文），按键走 `dispatchKeyEvent` |
| 12 | `browser_scroll` | **L1 交互** | 页面或指定容器滚动 |
| 13 | `browser_eval` | **L2 高危** | 独立拆分供高危预览审批，返回值截断 `16 KiB` |

### 4.3 零污染自动注册、三层清理与多环境隧道

- **托管路径与热重载**：未启用/未装内核零写入；启用后以 `0600` 权限向 `~/.gemini/config/mcp_config.json`（兼容旧版回退路径）写入 `mcpServers["anticode-browser"]`（`url` + `headers.Authorization`），调用 `RefreshMcpServers` 1.5s 内免重启生效。
- **三层防污染清理**：① 按当前会话 Bearer Token 精准匹配撤回；② `supervise.py` 退出 `finally` 按 `ANTICODE_CLEANUP_MCP_TOKEN` 自清；③ 宿主机 `managed_mcp_leases.json` 崩溃自愈。
- **四类网络环境**：
  - **Local**：回环直连；
  - **Windows WSL2**：优先探测 `mirrored` 直连，NAT 模式零防火墙拉起 `wsl.exe ... python3` stdio 复用桥；
  - **远程 SSH**：扩展 [`ssh.rs`](../src-tauri/src/ssh.rs) `VerifyHost` 重写 `server_channel_open_forwarded_tcpip` 实现 `russh` 反向 MCP 转发，抽象 [`remote.rs`](../src-tauri/src/remote.rs) `channel_open_direct_tcpip` 为 `SshForwardManager` 实现正向开发端口转发（保留持久化 Profile 登录态）；
  - **远程工作区（公司连家里）**：MCP 仅驻留家里宿主机回环；公司端既可在画布/独立大窗直接调试，也可通过 Phase 4 `BinaryBlob` 跨 WSS 端口转发（`remote_workspace_tcp_forward_open`）在公司本机系统浏览器打开家里 `localhost`。

---

## 五、安全模型、审批漏洞修复与 `plugin-first` 架构归属

### 5.1 既有 6 项审批漏洞（V1–V6）与统一修复

已通过 Rust 单一可信策略源 [`src-tauri/src/approval_policy.rs`](../src-tauri/src/approval_policy.rs) 与同构前端 [`src/lib/conversationApproval.ts`](../src/lib/conversationApproval.ts) 根治全部 6 项漏洞：
- **V1**：删除 `auto_safe` 下非 `permission` 变体的 fail-open `return true` 兜底，改为显式白名单（`filePermission`、`readUrlContent`）。
- **V2**：移除 `AUTO_SAFE_PERMISSION_ACTIONS` 中的无条件 `"mcp"`；仅当 `mcp_server == "anticode-browser"` 且工具命中 7 个 L0 纯只读白名单时自动放行，严防第三方 MCP 同名伪造。
- **V3**：[`mobile_link/bridge.rs`](../src-tauri/src/mobile_link/bridge.rs) 统一接入 `approval_policy`，确保 `askQuestion`、`deploy`、`elicitation` 在所有模式（含 `auto_all` / `bypassPermissions`）永不自动批准。
- **V4 & V5**：Mobile `acceptEdits`（`auto_safe`）彻底对齐 Desktop，阻断 `executeBrowserJavascript`、`sendCommandInput`、`runExtensionCode`、全部浏览器写变体、未知 MCP 及 Permissions V2 Shell 命令（`action="command"` 或非空 `shell_name`）。
- **V6**：[`chat.rs`](../src-tauri/src/chat.rs) `PendingApproval` 新增 `mcp_server` / `mcp_tool` / `target_url` 提取，同步补全手机端浏览器审批中文标题与目标 URL 预览。

### 5.2 四级权限、已拍板决策与 L3/接管硬守卫

- **决策一（人工接管同步冻结 L0）**：[`src-tauri/src/browser/security.rs`](../src-tauri/src/browser/security.rs) 的 `BrowserControlLock` 在用户点击「暂停接管」或画布主动操作后 `<= 10ms` 切换至 `HumanTakeover`，触发在途 AI `watch` 取消令牌并返回 **`ERR_HUMAN_TAKEOVER`**；接管期间硬拒绝全部 **L0 + L1 + L2** MCP 调用，**仅允许用户显式点击「交还 AI」恢复**。
- **决策二（`auto_safe` 本会话浏览器全自动放行）**：审批弹窗支持勾选「本会话浏览器全自动放行」（`browserSessionAutoAllow: true`），勾选后本会话内覆盖 `localhost` 与外部公网站点的 **L1 交互 + L2 `browser_eval`** 连续放行；`ask` 模式、非浏览器高危动作、第三方 MCP、L3 硬锁与人工接管锁始终不可绕过。
- **L3 协议与 SSRF 硬拦截（[`browser/security.rs`](../src-tauri/src/browser/security.rs)）**：硬拒 `file://`、`chrome://`、`devtools://`、`javascript:`、`data:`；阻断云元数据（`169.254/16`、`fe80::/10`、`metadata.google.internal`、`100.100.100.200`、`0.0.0.0/8`）；还原 IPv4-mapped IPv6（`::ffff:...`）与异步全记录 DNS 解析防 DNS Rebinding；动态黑名单 `BlockedLocalPorts` 保护宿主机 `remote_workspace`（47600）、LS、HTTP MCP 与 CDP 端口；私有网段默认拦截，支持单会话按主机加白。

### 5.3 `plugin-first` 归属与 Plugin API 4.x 只读扩展钩子

| 模块 | 归属层级 | 说明与拔除影响 |
| --- | --- | --- |
| 二进制通道（`MediaFrame`/`MediaInput`/`BinaryBlob`、`LatestFrameSlot`、`backend.ts`） | **宿主保底机制** | 按能力命名的多方共享传输底座，零反向依赖 `browser` |
| `approval_policy.rs`、L3 SSRF/端口黑名单、`BrowserControlLock` | **宿主安全红线** | Rust 可信端兜底，覆盖内置与第三方工具 |
| `src-tauri/src/browser/` + 工作台基础「浏览器」视口 | **宿主独立可选子系统（惰性启停）** | 未装或关闭时 0 进程、0 端口、0 缓冲、核心零退化 |
| 13 个 AI 浏览器工具 | **Antigravity LS 扩展层（托管 MCP）** | 带归属前缀 `anticode-browser` 动态注册与按 Token 撤回 |
| 浏览器专项工作流 / Prompt | **独立 LS Skills / Workflows** | 宿主零硬编码 |
| 第三方只读浏览器扩展面板 | **Plugin API 4.x 可选桌面插件** | 仅开放最窄 `browser.panel` 插槽 + 受 `PermissionGuard` 保护的 `browser.observe` 只读脱敏能力（[`packages/plugin-api/index.d.ts`](../packages/plugin-api/index.d.ts)、[`capabilities.rs`](../src-tauri/src/plugins/capabilities.rs)），严禁暴露 CDP WS URL、MCP Token、Cookie 或页面 DOM，未启浏览器时优雅返回 `{ available: false, tabs: [] }` |

---

## 六、工作台「浏览器」标签页 UI/UX 规范摘要

严格遵循 [`ui-standards`](../.agents/skills/ui-standards/SKILL.md)（SolidJS 1.9 原生信号与控制流、`src/components/ui` 复用、零 `lint:ui` 违规、零修改 [`ChatComposer.tsx`](../src/components/ChatComposer.tsx) 内核）：

1. **7 Tab 与三档 `@container inspector` 折叠**：第 2 位注册「浏览器」（`Globe` `ICON_SIZE.sm`、`lazy()` 按需加载）；`> 640px` 全显、`400–640px` 仅选中显文案、`<= 400px` 图标+指示点；Agent 独立宽度键 `ag-browser-inspector-width`（默认 `640px`），支持「宽屏展开」与复用单窗 `Portal` + `ModalShell` 的「独立大窗」且切态零断流。
2. **双行紧凑顶栏与视口**：子标签条（`32px`）+ 地址与控制栏（`38px`），AI 控制徽章与「暂停接管 / 交还 AI」按钮永不折叠；支持 `fit` / `desktop (1280×800)` / `mobile (390×844)` 视口预设与 SSH / 远程工作区一键「在系统浏览器打开」。
3. **Retina Canvas + 隐藏中文 IME 代理**：统一坐标反算、白名单光标、原生 `{ passive: false }` 滚轮合帧、SVG AI 点击高亮层；透明 `<textarea>` 贴合焦点 `caretRect` 处理 `compositionstart/update/end`（35ms 幽灵回车消抖），跨 OS 语义剪贴板与 `hotkeys.ts` `inBrowser` 全局快捷键隔离。
4. **可折叠 DevTools 抽屉与 `ChatComposer` 联动**：Console（500 条）与 Network（300 条，响应体按需限 `64 KiB`），一键脱敏敏感 Header 并以既有 `PastedTextCapsule` 引用进聊天框。
5. **内核一键安装卡片与极简设置**：空态卡片提供国内镜像优选/切换、折叠代理与镜像前缀、断点续传进度条；设置页仅在 `desktop_update` 内嵌一行「自定义内核路径」与缓存/数据清理；`AppSettings` 仅增 4 个向后兼容扁平字段（`browserCustomExecutablePath`、`browserMirrorMode`、`browserCustomMirrorBase`、`browserDownloadProxy`）。

---

## 七、验收门禁

```sh
# 1. Rust 全量编译、审批安全单测、远程二进制/转发集成测试与插件脱敏/换名扫描
cd src-tauri && cargo test

# 2. UI Token 防反弹门禁（新增文件 0 违规）
npm run lint:ui

# 3. 插件 API 与打包契约验收
npm run test:plugins

# 4. 前端纯逻辑、审批、快捷键、IME、协议与插件宿主单测
npm test

# 5. TypeScript 全量检查与生产构建
npm run build
```
