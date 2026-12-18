<p align="center"><img src="website/assets/icon.svg" width="72" height="72" alt="AntiCode 标志"></p>
<h1 align="center">AntiCode</h1>
<p align="center"><strong>在本机、WSL2 与远程服务器上使用 Antigravity。</strong></p>
<p align="center">无需安装完整官方桌面应用，轻量客户端直连本机与 WSL2，内置独立 SSH、LS 多版本管理与原生 Swarm。</p>
<p align="center">非官方开源客户端 · macOS / Windows / Linux · GPL-3.0</p>
<p align="center">
  <a href="https://zhuandiliba.github.io/anticode/">项目官网</a> ·
  <a href="https://github.com/ZhuAndiliba/anticode/releases/latest">下载客户端</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://github.com/ZhuAndiliba/anticode/issues">反馈问题</a>
</p>

![工作区界面示意：本机 / WSL / SSH 项目、Antigravity 对话、代码和终端](website/assets/workspace.svg)

<p align="center"><sub>界面示意，非运行截图。项目处于早期开发阶段，以下功能以 main 分支为准，发行版可能滞后。</sub></p>

## 为什么用它

- **默认本机与 WSL2 直连**：内置默认「本机」工作区并支持启动时自动连接；Linux 端原生直连本机，Windows 端通过 `wsl.exe` 自动发现并直连本机 WSL2 发行版（零 SSH、无需在 WSL 内配置 `sshd`）。
- **独立自建 SSH，不复用系统配置**：内置纯 Rust SSH（`russh`），不再依赖 `~/.ssh/config`、`~/.ssh/known_hosts` 或系统 OpenSSH（`ssh` / `ssh-keygen`）；在应用内直接管理 SSH 主机、自动生成独立 Ed25519 密钥、支持密码与私钥认证，并在应用内确认主机指纹与变更告警。
- **客户端与 LS 多版本统一管理**：在配置页统一管理本机 / WSL / SSH 客户端，每个环境独立管理官方语言服务器（`language_server`）——支持探测并免下载导入已有官方 LS、带实时进度下载校验、安全切换与失败回滚、卸载清理、检查官方新版本及自定义 LS 路径。
- **复用现有开发环境与官方能力**：Agent、项目文件和终端直接运行在对应目标环境中，沿用既有工具链与依赖；直接接入官方 `language_server`（而非 `agy` CLI、ACP 或远程控制包装），支持模型选择、流式对话、服务端历史与原生 Swarm 协作。

客户端免费开源；模型服务仍需有效的 Antigravity 账号和可用额度。独立官方 LS 在线下载与校验现已覆盖 Linux x86-64 / ARM64（远程 SSH 主机、本机 Linux 与 Windows WSL2）、Windows x64 本机（自动从官方安装包提取）与 macOS Apple Silicon / Intel 本机（按需从官方安装包提取），同时也支持免下载导入已有官方安装或配置自定义 LS 路径。客户端尚未覆盖官方应用的全部功能，详见[当前边界](#当前边界)。

## 它能做什么

| 功能           | 当前实现                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| 多环境客户端   | 内置默认「本机」工作区（启动自动连接）；Windows 自动发现并直连 WSL2（`wsl.exe`）；应用内管理多台 SSH 主机 |
| LS 多版本管理  | 按客户端独立管理：免下载导入官方 LS、实时进度下载校验、安全切换与回滚、卸载清理、检查官方新版、自定义路径 |
| 独立自建 SSH   | 纯 Rust 实现，不读写 `~/.ssh/*`；支持软件专属 Ed25519 密钥、密码与自定义私钥、应用内主机指纹确认与变更告警 |
| 项目对话       | 选择可用模型、流式回复、停止执行，读取并恢复对应目标环境的会话历史                                        |
| 项目文件       | 浏览目标环境目录；使用 Monaco 编辑 UTF-8 文本；新建、保存、重命名和删除文件/目录                          |
| 差异与交互     | 查看文件差异，处理命令等审批请求；差异操作有服务端限制，见下文                                            |
| 独立交互式终端 | 在项目目录打开本机终端、WSL 终端或专属 SSH 终端（与 LS 控制通道隔离），支持多终端与尺寸调整               |
| 原生 Swarm     | 启动协作、请求添加成员、查看成员状态/对话及运行记录中的看板消息                                           |
| 中文界面       | 默认中文，文案与界面代码分离                                                                              |

## 下载

从 [最新发布页](https://github.com/ZhuAndiliba/anticode/releases/latest) 选择安装包。客户端内置纯 Rust SSH 实现，**无需额外安装 OpenSSH 客户端**。

| 桌面系统 | 已发布安装包                                          | 备注                                                        |
| -------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| macOS    | Apple Silicon（`aarch64`）与 Intel（`x86_64`）的 `.dmg` | 首次打开未签名包时需在「系统设置 → 隐私与安全性」放行        |
| Windows  | x64 的 `-setup.exe`、`.msi`                           | 需要 WebView2；启用 WSL2 后可自动发现并直连本机 Linux 发行版 |
| Linux    | x86-64 与 ARM64（`aarch64`）的 `.deb`、`.rpm`、`.AppImage` | 需要 GTK 3、WebKitGTK 4.1；AppImage 需要 FUSE 或自行解包    |

Linux 安装 `.deb` 示例：

```sh
sudo apt install ./anticode_*_amd64.deb
```

独立官方 LS 在线获取当前覆盖 **Linux x86-64 / ARM64**（远程 SSH 主机、本机 Linux 与 Windows WSL2）、**Windows x64 本机**与 **macOS Apple Silicon / Intel 本机**（Windows / macOS 本机自动从官方安装包按需提取并校验 SHA-256），各平台亦支持免下载导入已有官方安装或配置自定义 LS 路径。

## 快速开始

### 1. 选择或添加客户端（本机 / WSL2 / SSH）

- **默认本机与自动连接**：应用内置默认「**本机**」工作区，默认开启**启动时自动连接**。可在「设置 → 通用设置」中切换默认客户端或关闭自动连接。
- **Linux 本机直连**：在 Linux x86-64 桌面上，选择「本机」即可原生运行语言服务器并直连本地 loopback，无需 SSH。
- **Windows WSL2 直连（零 SSH）**：在 Windows 上会自动通过 `wsl.exe` 发现已安装的 WSL2 发行版（如 `WSL · Ubuntu-24.04`），也可在「设置 → 客户端管理」点击「扫描本机 / WSL」刷新。直连 WSL2 时经 `wsl.exe` 通信，无需在 WSL 内配置 SSH 服务。如需在 Windows 原生本机运行，可在配置页导入本机已安装的官方 LS 或设置自定义 LS 路径。
- **应用内独立添加 SSH 主机**：无需编辑 `~/.ssh/config`，也不依赖系统 `ssh` / `ssh-keygen`。点击侧边栏 `+` 或进入「**设置 → 客户端管理 → 添加 SSH 主机**」，填写别名、主机地址、端口与用户名，并选择以下任一认证方式：
  - **软件专属密钥**（推荐）：应用在独立配置目录自动生成一对 Ed25519 密钥；在弹窗或「设置 → SSH 密钥与指纹」中一键复制公钥，追加到远端 `~/.ssh/authorized_keys` 即可。
  - **密码登录**：直接在应用内配置 SSH 密码（仅存放在应用私有配置目录，不会以明文回传前端）。
  - **自定义私钥**：指定本地私钥文件路径，支持带口令的加密私钥。
- **主机指纹首次信任与变更告警**：客户端在应用私有目录维护独立的 `known_hosts.json`。首次连接未知主机或服务端密钥发生变更时，会弹出指纹确认 / 变更告警对话框，展示主机、端口、算法与 SHA-256 指纹（变更时同时提示旧指纹），经确认后才继续连接。**暂不支持 SSH 主机证书、ProxyJump 与 ProxyCommand**。

**目标环境要求**：

- **Linux x86-64 环境（远程 SSH 主机、本机 Linux、Windows WSL2）**：需要可访问的项目目录、`curl`、`sha256sum`、`openssl`、`timeout` 和 Python 3.8+，且需能访问官方下载地址及 Antigravity / Google 相关服务；远程 SSH 主机还需允许到远端 loopback 的 TCP 转发。
- **Windows / macOS 原生本机**：支持在线从官方安装包自动提取并校验 `language_server`，也支持探测并导入本机已有官方 Antigravity 安装或配置自定义 LS 路径（Windows 用户还可直接选用内置 WSL2 客户端运行 Linux LS）。
- 模型使用仍需有效的 Antigravity 账号和可用额度。

### 2. 管理语言服务器（LS）版本

首次连接 Linux x86-64 环境（远程 SSH、本机 Linux 或 Windows WSL2）时，客户端会自动在目标环境的 `~/.antigravity-desktop/versions/<版本>/` 下安装受支持的官方语言服务器并校验 SHA-256；已有受支持的安装会继续沿用。

点击侧边栏底部的「**设置**」进入「**客户端管理**」，可按客户端独立管理 LS 多版本：

- **探测并免下载导入已有官方 LS**：自动扫描目标环境中已安装的官方语言服务器（Linux / WSL / SSH 扫描 `~/.antigravity-hub-server`、`~/.antigravity-ide-server`、`~/.antigravity-server`；Windows 本机扫描 `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe` 与 `C:\Program Files\Antigravity\resources\bin\language_server.exe`；macOS 本机扫描 `/Applications/Antigravity.app/...` 与 `~/Applications/Antigravity.app/...`），支持一键复制到应用私有托管目录（不改动官方原目录），免去重复下载。
- **带实时进度下载与校验**：内置「已验证稳定版」（如 `2.40.1`、`2.40.0`，下载后校验 SHA-256），也可点击「检查官方 LS 版本」获取官方发布列表安装「官方新版（实验）」，界面实时展示当前阶段、已下载大小与进度百分比。
- **安全切换与失败回滚**：同一客户端可保留多个 LS 版本；连接状态下切换启用版本时会先执行启动健康检查再原子切换，若新版本不可用会自动回滚至原版本。
- **卸载清理与自定义路径**：支持卸载未启用的历史版本（当前运行中的版本受保护，禁止删除）；高级选项支持为单个客户端配置或清除自定义 LS 可执行文件路径。

> 独立官方 LS 在线下载与校验现已覆盖 **Linux x86-64 / ARM64**（远程 SSH 主机、本机 Linux 与 Windows WSL2）、**Windows x64 本机**及 **macOS Apple Silicon / Intel 本机**（Windows / macOS 自动从官方安装包提取，无需手动安装官方客户端）。

### 3. 添加项目、登录并开始对话

在侧边栏选择目标客户端（本机、WSL2 或 SSH 主机），添加**对应环境内的项目绝对路径**（例如 `/home/developer/projects/demo`），确认已连接即可进入工作区。

如果提示登录，点击「打开 Google 登录」。完成登录后，复制 Antigravity 页面显示的授权码。如果浏览器跳转到 localhost，请改为复制地址栏中**完整的** `http://localhost:…/auth/callback?code=…&state=…` 回调链接，即使页面无法打开也可以复制。

将授权码或链接粘贴到**同一客户端**的「授权码或回调链接」，点击「完成登录」。令牌由语言服务器保存在对应目标环境中。**不要分享、截图或保存授权码和回调链接。**

选择可用模型并发送消息。对话按客户端和项目组织；历史来自对应环境的语言服务器，不是桌面前端本地备份。右侧面板可以浏览文件、编辑代码、查看更改、使用独立终端（本机终端 / WSL 终端 / SSH 终端）或进入「协作看板」。

文件编辑支持不超过 **2 MiB** 的 UTF-8 文本，保存可使用 `Ctrl+S`。文件树只筛选已加载的条目，不浏览符号链接。删除需要确认；Linux / WSL / SSH 下的重命名通过 GNU `mv` 执行，拒绝覆盖同名条目。

## 连接与安全

```text
桌面客户端（Tauri / SolidJS）
    │ Tauri IPC
Rust 后端
    ├── 本机直连（Local）
    │       ├── 本地 PTY 终端 / 项目文件
    │       └── 本机 language_server（loopback HTTPS）→ Antigravity 服务
    ├── WSL2 直连（Windows，经 wsl.exe，零 SSH）
    │       ├── WSL PTY 终端 / 项目文件
    │       └── WSL2 内 language_server（loopback HTTPS）→ Antigravity 服务
    └── 独立自建 SSH（纯 Rust russh，校验应用私有 known_hosts.json）
            ├── LS 控制与文件通道：direct TCP forwarding → 远端 loopback HTTPS
            ├── 独立终端通道：每个远程终端单独建立专属 russh 会话（与 LS 通道隔离）
            └── 远程 Linux x86-64 主机 language_server → Antigravity 服务
```

- **环境与配置隔离**：语言服务器、项目文件和账号令牌保留在对应目标环境内；应用配置（`settings.json`、`projects.json`、`ls_config.json`）与独立 SSH 凭据（`ssh_hosts.json`、`ssh/id_ed25519`、`ssh/known_hosts.json`，Unix 权限 `0600`）仅保存在桌面应用私有配置目录，完全不读写 `~/.ssh/config`、`~/.ssh/known_hosts` 或系统密钥。
- **凭据与主机指纹保护**：SSH 密码与私钥口令仅由 Rust 后端使用，不会以明文序列化回传给前端；主机公钥指纹对照应用私有 `known_hosts.json` 严格校验，未知或变更指纹必须经应用内弹窗确认。
- **终端与控制通道解耦**：远程 SSH 终端始终独立建立专属 `russh` 连接，不复用语言服务器的控制隧道；本机与 WSL 终端通过本地 PTY（`portable-pty`）独立运行。
- **HTTPS 与令牌隔离**：本机与 WSL2 直连本地 loopback HTTPS，远程 SSH 通过 `russh` direct TCP forwarding 连接远端 loopback HTTPS，并仅信任对应会话读取的 TLS 证书；语言服务器的 CSRF 令牌不暴露给 WebView，登录回调通过语言服务器 stdin 传入。
- **非离线运行**：无论本机、WSL2 还是远程运行，对话和项目上下文仍可能由语言服务器发送到模型服务，使用时需遵守相应条款。

## 当前边界

这是早期客户端，不是官方应用的完整替代品：

- **LS 平台覆盖**：独立官方 LS 在线获取已覆盖 Linux x86-64 / ARM64（远程 SSH 主机、本机 Linux、Windows WSL2）、Windows x64 本机与 macOS Apple Silicon / Intel 本机；其他架构（如 Windows ARM64 或非 Linux 远程 SSH 主机）暂不支持在线拉取，可使用免下载导入或自定义路径。
- **SSH 协议特性**：应用内独立 SSH 支持软件专属 Ed25519 密钥、密码认证与自定义私钥，暂不支持 SSH 主机证书、`ProxyJump` 与 `ProxyCommand`。
- **私有接口**：依赖版本相关的私有 RPC，上游变更或选用「官方新版（实验）」LS 可能导致不兼容。见 [RPC 清单](docs/antigravity-ls-rpc.md)。
- **Swarm 视图**：仅覆盖当前项目会话内可观察的协作记录，不是完整官方 sidecar 看板。「空闲」不代表完成，取消执行不会移除成员。
- **代码差异**：LS 2.40.0 的 `AcknowledgeCascadeCodeEdit` 是废弃接口，不能把接受/拒绝视为可靠的逐次编辑确认；`DiscardFileChanges` 可能回退到工作区基线，而非仅撤回最近修改。重要工作请用 Git 保存检查点。
- **文件操作**：仅编辑 UTF-8 文本，不浏览符号链接；Linux / WSL / SSH 下的重命名依赖目标环境 GNU `mv`。尚未覆盖完整 IDE 能力。
- **扩展能力**：目前没有用户插件系统，不承诺与官方应用功能完全一致。

## 本地开发

需要 Node.js **22.12+**（或满足 Vite 7 要求的版本）、npm，以及支持 Rust 2024 edition 的 stable Rust。桌面系统依赖见 [Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)。

Debian / Ubuntu 示例：

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
git clone https://github.com/ZhuAndiliba/anticode.git
cd anticode
npm ci
npm run tauri -- dev
```

macOS 需要 Xcode Command Line Tools；Windows 需要 Microsoft C++ Build Tools 与 WebView2（不再依赖系统 OpenSSH）。先完成平台前置安装，再运行 `npm ci` 与 `npm run tauri -- dev`。

| 命令                                                                | 用途                                                          |
| ------------------------------------------------------------------- | ------------------------------------------------------------- |
| `npm run tauri -- dev`                                              | 原生桌面开发环境                                              |
| `npm run dev`                                                       | 仅启动前端；普通浏览器没有 Tauri IPC，无法真实连接本机/WSL/SSH |
| `npm run build`                                                     | TypeScript 检查与前端生产构建                                 |
| `cargo test --manifest-path src-tauri/Cargo.toml`                   | Rust 单元测试                                                 |
| `npm run tauri -- build`                                            | 构建当前平台原生应用和安装包                                  |
| `npm run tauri -- build --config src-tauri/tauri.windows.conf.json` | 在 Windows 上构建 NSIS 安装包                                 |

产物位于 `src-tauri/target/release/`，安装包在其 `bundle/` 目录。普通浏览器预览不能代替原生客户端联调。

```text
src/                    SolidJS 界面、客户端与 LS 设置、Monaco 编辑器、终端和协作看板
src/locales/            界面中文文案
src/i18n/               界面语言工具与其他文案
src-tauri/src/          Rust 独立 SSH、本机/WSL/远程传输、LS 版本管理、RPC、文件与终端
docs/                   language server RPC 清单
website/                独立静态官网（无需 Node 构建）
.github/workflows/      GitHub Pages 自动部署
```

### 官网开发与部署

官网是无第三方运行时依赖的静态 HTML/CSS，与桌面前端独立。仓库根目录运行：

```sh
python3 -m http.server 4173 --directory website
```

打开 `http://localhost:4173`。修改 `website/` 并提交 `main` 后，Pages 工作流会自动发布该目录，也可以从 Actions 手动触发。首次发布需在 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。官网地址为 <https://zhuandiliba.github.io/anticode/>。

## 参与贡献

欢迎提交 Issue 和代码改进。报告问题时附上桌面系统、应用版本、目标环境（本机 / WSL2 / 远程系统）、复现步骤与脱敏错误信息；不要附上 SSH 私钥、密码、账号令牌或完整登录回调。提交前运行相关的前端构建和 Rust 测试；涉及连接的变更请说明原生客户端验证情况。

## 协议与声明

本项目以 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）发布。官方二进制、服务及商标不属于本项目，使用遵循其各自条款；本仓库不分发官方语言服务器二进制，而是在用户的目标环境（本机 Linux / WSL2 / 远程 SSH 主机）中从官方来源下载，或由用户导入本机已有的官方安装。

这是非官方独立项目，与 Google 或 Antigravity 官方团队无隶属、合作或背书关系。Antigravity 名称及相关商标属于其各自所有者。
