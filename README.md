<p align="center"><img src="website/assets/icon.svg" width="72" height="72" alt="Antigravity Desktop 标志"></p>
<h1 align="center">Antigravity Desktop</h1>
<p align="center"><strong>让 Antigravity 在你的服务器上开发。</strong></p>
<p align="center">无需安装完整官方桌面应用，通过 SSH 使用远端的官方语言服务器与原生 Swarm。</p>
<p align="center">非官方开源客户端 · macOS / Windows / Linux · GPL-3.0</p>
<p align="center">
  <a href="https://zhuandiliba.github.io/antigravity-desktop/">项目官网</a> ·
  <a href="https://github.com/ZhuAndiliba/antigravity-desktop/releases/latest">下载客户端</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://github.com/ZhuAndiliba/antigravity-desktop/issues">反馈问题</a>
</p>

![工作区界面示意：SSH 项目、Antigravity 对话、代码和终端](website/assets/workspace.svg)

<p align="center"><sub>界面示意，非运行截图。项目处于早期开发阶段，以下功能以 main 分支为准，发行版可能滞后。</sub></p>

## 为什么用它

- **复用现有服务器与开发环境**：Agent、项目文件和终端都在远端，沿用已有依赖、路径与工具链，无需把仓库同步到本地再配置一遍。
- **无需完整官方桌面应用**：本地使用 Tauri 桌面客户端；远端独立运行官方语言服务器，无需桌面环境，首次连接自动下载并校验支持版本。
- **一个客户端管理多台主机**：复用已有 SSH 配置，按主机组织多个项目，集中访问各项目的对话、文件与终端。
- **直接使用官方能力**：接入官方 Antigravity `language_server`，而非 `agy` CLI、ACP 或官方远程控制包装；支持模型选择、流式对话、服务端历史与原生 Swarm 协作。

客户端免费开源；模型服务仍需有效的 Antigravity 账号和可用额度。远程主机目前仅支持 Linux x86-64，客户端尚未覆盖官方应用的全部功能，详见[当前边界](#当前边界)。

## 它能做什么

| 功能         | 当前实现                                                                 |
| ------------ | ------------------------------------------------------------------------ |
| SSH 项目管理 | 读取 `~/.ssh/config` 中的具名主机，按主机管理多个远程项目目录            |
| 项目对话     | 选择可用模型、流式回复、停止执行，读取并恢复服务端会话历史               |
| 远程文件     | 浏览目录；使用 Monaco 编辑 UTF-8 文本；新建、保存、重命名和删除文件/目录 |
| 差异与交互   | 查看文件差异，处理命令等审批请求；差异操作有服务端限制，见下文           |
| SSH 终端     | 在项目目录打开交互式终端，支持多个终端与尺寸调整                         |
| 原生 Swarm   | 启动协作、请求添加成员、查看成员状态/对话及运行记录中的看板消息          |
| 中文界面     | 默认中文，文案与界面代码分离                                             |

## 下载

从 [最新发布页](https://github.com/ZhuAndiliba/antigravity-desktop/releases/latest) 选择安装包。**远程主机目前必须是 Linux x86-64**，与桌面系统无关。

| 桌面系统 | 已发布安装包                        | 备注                                                     |
| -------- | ----------------------------------- | -------------------------------------------------------- |
| macOS    | Apple Silicon / `aarch64` 的 `.dmg` | 当前未提供 Intel Mac 安装包                              |
| Windows  | x64 的 `-setup.exe`                 | 需要 WebView2 与 OpenSSH 客户端                          |
| Linux    | x86-64 的 `.deb`、`.AppImage`       | 需要 GTK 3、WebKitGTK 4.1；AppImage 需要 FUSE 或自行解包 |

Linux 安装 `.deb` 示例：

```sh
sudo apt install ./antigravity-desktop_*_amd64.deb
```

## 快速开始

### 1. 准备 SSH 主机

桌面上需要 OpenSSH（`ssh`、`ssh-keygen` 在 PATH 中）。在 `~/.ssh/config` 添加明确的 `Host` 别名：

```sshconfig
Host dev-box
    HostName 192.0.2.10
    User developer
    Port 22
    IdentityFile ~/.ssh/id_ed25519
```

`192.0.2.10` 是示例地址，请替换成你的服务器。Windows 配置文件通常位于 `%USERPROFILE%\.ssh\config`，私钥路径按实际位置填写。

先向管理员核实主机密钥指纹，再执行一次 `ssh dev-box`，将已验证的密钥写入 `known_hosts`。客户端拒绝未知或变更的主机密钥，不会自动信任。

当前支持密钥认证。使用未加密的专用私钥，或在支持的 Unix 桌面上先将私钥解锁到 `ssh-agent`。**暂不支持密码认证、SSH 主机证书、ProxyJump、ProxyCommand**。主机列表只枚举顶层配置文件中明确的 `Host` 别名，连接参数交由 OpenSSH 解析。

远端需要 Linux x86-64、可访问的项目目录，以及 `curl`、`sha256sum`、`openssl`、`timeout` 和 Python 3.8+。它必须能访问官方下载地址和 Antigravity/Google 相关服务；SSH 需允许到远端 loopback 的 TCP 转发。模型使用需要有效的 Antigravity 账号和可用额度。

### 2. 添加远程项目

打开客户端，在侧边栏选择主机，添加**远端绝对路径**（例如 `/home/developer/projects/demo`），然后连接。

首次连接会在 SSH 主机的 `~/.antigravity-desktop/` 下安装应用支持的官方语言服务器，验证内置清单中的 SHA-256 后启动；已有受支持的安装会继续使用。下载和运行都发生在远端，无需在桌面安装完整官方应用。

### 3. 登录并开始对话

如果提示登录，点击「打开 Google 登录」。完成登录后，复制浏览器地址栏中**完整的** `http://localhost:…/auth/callback?code=…&state=…` 回调链接，即使页面无法打开也可以复制。

将链接粘贴到**同一 SSH 主机**的「回调链接」，点击「完成登录」。令牌由语言服务器保存在远程主机。**不要分享、截图或保存回调链接。**

选择可用模型并发送消息。对话按主机和项目组织；历史来自远端语言服务器，不是桌面本地备份。右侧面板可以浏览文件、编辑代码、查看更改、使用终端或进入「协作看板」。

文件编辑支持不超过 **2 MiB** 的 UTF-8 文本，保存可使用 `Ctrl+S`。文件树只筛选已加载的条目，不浏览符号链接。删除需要确认；重命名通过 SSH 上的 GNU `mv` 执行，拒绝覆盖同名条目。

## 连接与安全

```text
桌面客户端（Tauri / SolidJS）
    │ Tauri IPC
Rust 后端（russh）
    │ 校验 known_hosts 的 SSH 隧道
远程 Linux x86-64 主机
    ├── 项目文件 / 交互式终端
    └── Antigravity language_server → Antigravity 服务
```

- 语言服务器、项目文件和账号令牌留在远端；项目目录列表保存在桌面应用配置目录。
- Rust 后端通过 `russh` direct TCP forwarding 连接远端 loopback HTTPS，并信任通过已验证 SSH 会话读取的证书。
- 语言服务器的 CSRF 令牌不暴露给 WebView；登录回调通过语言服务器 stdin 传入。
- 远程运行**不是离线运行**：对话和项目上下文仍可能由语言服务器发送到模型服务，使用时需遵守相应条款。

## 当前边界

这是早期客户端，不是官方应用的完整替代品：

- **私有接口**：依赖版本相关的私有 RPC，上游变更可能导致不兼容。见 [RPC 清单](docs/antigravity-ls-rpc.md)。
- **Swarm 视图**：仅覆盖当前项目会话内可观察的协作记录，不是完整官方 sidecar 看板。「空闲」不代表完成，取消执行不会移除成员。
- **代码差异**：LS 2.40.0 的 `AcknowledgeCascadeCodeEdit` 是废弃接口，不能把接受/拒绝视为可靠的逐次编辑确认；`DiscardFileChanges` 可能回退到工作区基线，而非仅撤回最近修改。重要工作请用 Git 保存检查点。
- **文件操作**：仅编辑 UTF-8 文本，不浏览符号链接；重命名依赖远端 GNU `mv`。尚未覆盖完整 IDE 能力。
- **扩展能力**：目前没有用户插件系统，不承诺与官方应用功能完全一致。

## 本地开发

需要 Node.js **22.12+**（或满足 Vite 7 要求的版本）、npm，以及支持 Rust 2024 edition 的 stable Rust。桌面系统依赖见 [Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)。

Debian / Ubuntu 示例：

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
git clone https://github.com/ZhuAndiliba/antigravity-desktop.git
cd antigravity-desktop
npm ci
npm run tauri -- dev
```

macOS 需要 Xcode Command Line Tools；Windows 需要 Microsoft C++ Build Tools、WebView2 与 OpenSSH。先完成平台前置安装，再运行 `npm ci` 与 `npm run tauri -- dev`。

| 命令                                                                | 用途                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------ |
| `npm run tauri -- dev`                                              | 原生桌面开发环境                                       |
| `npm run dev`                                                       | 仅启动前端；普通浏览器没有 Tauri IPC，无法真实连接 SSH |
| `npm run build`                                                     | TypeScript 检查与前端生产构建                          |
| `cargo test --manifest-path src-tauri/Cargo.toml`                   | Rust 单元测试                                          |
| `npm run tauri -- build`                                            | 构建当前平台原生应用和安装包                           |
| `npm run tauri -- build --config src-tauri/tauri.windows.conf.json` | 在 Windows 上构建 NSIS 安装包                          |

产物位于 `src-tauri/target/release/`，安装包在其 `bundle/` 目录。普通浏览器预览不能代替原生 SSH 联调。

```text
src/                    SolidJS 界面、Monaco 编辑器、终端和协作看板
src/locales/            界面中文文案
src/i18n/               界面语言工具与其他文案
src-tauri/src/          Rust SSH、远端进程、RPC、文件与终端
docs/                   language server RPC 清单
website/                独立静态官网（无需 Node 构建）
.github/workflows/      GitHub Pages 自动部署
```

### 官网开发与部署

官网是无第三方运行时依赖的静态 HTML/CSS，与桌面前端独立。仓库根目录运行：

```sh
python3 -m http.server 4173 --directory website
```

打开 `http://localhost:4173`。修改 `website/` 并提交 `main` 后，Pages 工作流会自动发布该目录，也可以从 Actions 手动触发。首次发布需在 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。官网地址为 <https://zhuandiliba.github.io/antigravity-desktop/>。

## 参与贡献

欢迎提交 Issue 和代码改进。报告问题时附上桌面系统、应用版本、远端系统、复现步骤与脱敏错误信息；不要附上 SSH 私钥、账号令牌或完整登录回调。提交前运行相关的前端构建和 Rust 测试；涉及连接的变更请说明原生客户端验证情况。

## 协议与声明

本项目以 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）发布。官方二进制、服务及商标不属于本项目，使用遵循其各自条款；本仓库不分发官方语言服务器二进制，而是在用户 SSH 主机上从官方来源下载。

这是非官方独立项目，与 Google 或 Antigravity 官方团队无隶属、合作或背书关系。Antigravity 名称及相关商标属于其各自所有者。
