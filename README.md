<p align="center"><img src="website/assets/icon.svg" width="72" height="72" alt="AntiCode 标志"></p>
<h1 align="center">AntiCode</h1>
<p align="center"><strong>卸下重型外壳，直连 Antigravity 官方内核。</strong></p>
<p align="center">轻量 Tauri 2 + Rust 开源客户端，在同一工作区打通本机、Windows WSL2 与独立 SSH 服务器，支持多目录工作区、全平台 LS 管理与原生 3D Swarm 协作。</p>
<p align="center">非官方开源客户端 · macOS / Windows / Linux 全 5 平台 · GPL-3.0</p>
<p align="center">
  <a href="https://zhuandiliba.github.io/anticode/">项目官网</a> ·
  <a href="https://github.com/ZhuAndiliba/anticode/releases/latest">下载客户端</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://github.com/ZhuAndiliba/anticode/issues">反馈问题</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/workspace-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/workspace-light.webp">
    <img src="website/assets/shots/workspace-light.webp" alt="AntiCode 真实运行界面：左侧多宿主项目树、中间多目录 Monaco 代码编辑器、右侧 Agent 对话与工具执行">
  </picture>
</p>

<p align="center"><sub>真实客户端前端渲染截图（演示数据已脱敏，自动适配 GitHub 浅色 / 暗色模式）。</sub></p>

<details>
<summary>查看更多实拍画面（3D Swarm 蜂群 · 用量与配额 · 多宿主配置中心）</summary>
<br>

**原生 3D Swarm 多智能体蜂群**
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/swarm-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/swarm-light.webp">
  <img src="website/assets/shots/swarm-light.webp" alt="AntiCode 原生 3D Swarm 蜂群界面">
</picture>

**用量概览与实时模型池配额**
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/usage-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/usage-light.webp">
  <img src="website/assets/shots/usage-light.webp" alt="AntiCode 用量概览与配额守护界面">
</picture>

**多宿主客户端与语言服务器配置中心**
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/settings-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/settings-light.webp">
  <img src="website/assets/shots/settings-light.webp" alt="AntiCode 客户端与语言服务器管理界面">
</picture>

</details>

## 为什么要拆解 Antigravity 前后端？

官方 Antigravity 桌面端由「**重型 Electron IDE 外壳**」与「**核心 `language_server` 后端**」两部分组成。AntiCode 直接剥离重型外壳，用轻量 **Tauri 2 + Rust + SolidJS** 客户端接管官方 `language_server` 的本地或远端 loopback HTTPS 私有 RPC：

- **无需安装完整官方桌面，也不用折腾反代或残缺 CLI**：直接与官方 `language_server` 通信（而非 `agy` CLI、ACP 封装或第三方代理），完整保留流式思维链、模型切换、实时 5 小时 / 周配额池、服务端会话历史与原生 Swarm。
- **本机、WSL2 与独立 SSH 三合一**：内置默认「本机」工作区；Windows 端经 `wsl.exe` 自动发现并零 SSH 直连 WSL2 发行版（无需配置 `sshd`）；内置纯 Rust SSH（`russh`），完全不读写 `~/.ssh/config` 或系统 `known_hosts`，支持软件专属 Ed25519 密钥、密码与自定义私钥及指纹变更告警。
- **全 5 平台在线提取 LS & 多版本回滚**：macOS Apple Silicon / Intel 采用 HTTP Range 仅下载约 82 MB 压缩段（相比 226 MB 完整包省约 60% 流量），Windows 解析内嵌 7z，Linux x86-64 / ARM64 直连下载，全部校验 SHA-256；同时也支持一键免下载导入已有官方安装、原子切换与失败自动回滚。
- **复用目标环境现场**：Agent、文件读写、Git 与交互式终端直接运行在目标环境中，天然沿用远端或本机的依赖、Docker、GPU 与工具链，无需同步仓库。

客户端免费开源；模型服务仍需有效的 Antigravity 账号和可用额度。

## 它能做什么

| 功能 | 当前实现 |
| --- | --- |
| 多环境客户端 | 内置默认「本机」工作区；Windows 经 `wsl.exe` 零 SSH 直连 WSL2；应用内纯 Rust 独立 SSH 主机管理 |
| 全平台 LS 多版本管理 | 覆盖 macOS（arm64/x64 Range 按需提取）、Windows x64（内嵌 7z 提取）与 Linux（x64/arm64 直连）；支持免下载导入、SHA-256 校验、健康切换与回滚 |
| 多目录工作区与独立对话 | 原生多根目录 Workspace（主目录切换、统一文件候选与多根 Diff），支持无项目状态下新建和发送独立对话 |
| 项目对话与审批策略 | 模型与推理力度选择、流式回复、`/btw` 旁路追问、斜杠命令标签、单对话级工具审批策略（每次询问 / 仅高危询问 / 全自动）与草稿持久化 |
| 代码工作台与 Git | Monaco 编辑器（自定义代码字体与连字）、多根 Diff 审查、Git 面板、快速打开（`⌘P`/`Ctrl+P`）、工作区全文搜索替换与 `⌘W` 关闭当前标签页 |
| 独立交互式终端 | 本机 PTY / WSL PTY / 独立 SSH 会话（与 LS 控制通道完全隔离），支持多终端、Nerd Font 排版与智能快捷键避让 |
| 原生 3D Swarm 协作 | 直连官方 Swarm 协议，由协调员编排并行成员；内置 Three.js 3D 体素蜂巢空间、成员对话与看板消息追踪 |
| 用量与实时配额守护 | 实时同步各模型池 5 小时 / 周限额、低配额预警、Prompt 缓存保活与 `256K / 512K / 1M` 自动压缩阈值 |
| 桌面插件与外观体系 | Plugin Host v1 插件系统（本地挂载与 `.agplugin` 导入），附带 `Optics` 5 套明暗双模主题与壁纸插件 |

## 下载

从 [最新发布页](https://github.com/ZhuAndiliba/anticode/releases/latest) 选择安装包。全部 5 个平台由 GitHub Actions 自动构建，均内置纯 Rust SSH 实现，**无需额外安装 OpenSSH 客户端**。

| 桌面系统 | 已发布安装包 | 备注 |
| --- | --- | --- |
| macOS | Apple Silicon（`aarch64`）与 Intel（`x86_64`）的 `.dmg` | 首次打开未签名包时需在「系统设置 → 隐私与安全性」放行，或执行 `xattr -cr /Applications/AntiCode.app` |
| Windows | x64 的 `-setup.exe`、`.msi` | 需要 WebView2；启用 WSL2 后可自动发现并零 SSH 直连本机 Linux 发行版 |
| Linux | x86-64 与 ARM64（`aarch64`）的 `.deb`、`.rpm`、`.AppImage` | 需要 GTK 3、WebKitGTK 4.1；AppImage 需要 FUSE 或自行解包 |

Linux 安装 `.deb` 示例：

```sh
sudo apt install ./anticode_*_amd64.deb
```

独立官方 LS 在线获取已覆盖全部 5 个桌面目标与远程 Linux x86-64 / ARM64 主机，各平台同时支持免下载导入已有官方安装或配置自定义 LS 路径。

## 快速开始

### 1. 选择或添加客户端（本机 / WSL2 / SSH）

- **默认本机与自动连接**：应用内置默认「**本机**」工作区，默认开启**启动时自动连接**。可在「设置 → 对话与工作流」中切换默认客户端或关闭自动连接。
- **本机直连（macOS / Windows / Linux）**：原生运行并直连本机 `language_server`（loopback HTTPS），无需 SSH。
- **Windows WSL2 直连（零 SSH）**：在 Windows 上会自动通过 `wsl.exe` 发现已安装的 WSL2 发行版（如 `WSL · Ubuntu-24.04`），也可在「设置 → 客户端与语言服务器」点击「扫描本机 / WSL」刷新。无需在 WSL 内配置 `sshd`。
- **应用内独立添加 SSH 主机**：无需编辑 `~/.ssh/config`，也不依赖系统 `ssh` / `ssh-keygen`。点击侧边栏 `+` 或进入「**设置 → 客户端与语言服务器 → 添加 SSH 主机**」，选择以下任一认证方式：
  - **软件专属密钥**（推荐）：应用在私有配置目录自动生成 Ed25519 密钥；在弹窗或「设置 → SSH 密钥与指纹」一键复制公钥追加到远端 `~/.ssh/authorized_keys` 即可。
  - **密码登录**：直接在应用内配置 SSH 密码（仅存放在应用私有配置目录，不以明文回传前端）。
  - **自定义私钥**：通过系统原生文件选择器指定私钥路径，支持带口令的加密私钥。
- **主机指纹信任与变更告警**：客户端在应用私有目录维护独立的 `known_hosts.json`。首次连接未知主机或服务端密钥变更时，弹窗展示 SHA-256 指纹并由用户确认。**暂不支持 SSH 主机证书、ProxyJump 与 ProxyCommand**。

**目标环境要求**：

- **Linux x86-64 / ARM64 环境（远程 SSH 主机、本机 Linux、Windows WSL2）**：需要可访问的项目目录、`curl`、`sha256sum`、`openssl`、`timeout` 和 Python 3.8+，且需能访问官方下载地址与 Antigravity 服务；远程 SSH 主机需允许到远端 loopback 的 TCP 转发。
- **macOS / Windows 原生本机**：支持在线从官方安装包按需提取并校验 `language_server`（macOS Apple Silicon / Intel、Windows x64），也支持免下载导入已有官方安装或指定自定义路径。

### 2. 管理语言服务器（LS）版本

点击侧边栏底部的「**设置**」进入「**客户端与语言服务器**」，可按客户端独立管理 LS 多版本：

- **在线下载 / 按需提取与校验**：内置已实测稳定版（如 `v2.42.0`、`v2.40.1`、`v2.40.0`，全平台内置 SHA-256 校验），也可点击「拉取官方版本列表」安装最新尝鲜版或历史回退版，界面实时展示下载、提取与校验进度。
- **探测并免下载导入已有官方 LS**：自动扫描本机或远端已安装的官方语言服务器（macOS 扫描 `/Applications/Antigravity.app/...` 与 `~/Applications/Antigravity.app/...`；Windows 扫描 `%LOCALAPPDATA%\Programs\Antigravity\...` 与 `C:\Program Files\Antigravity\...`；Linux / WSL / SSH 扫描 `~/.antigravity-hub-server`、`~/.antigravity-ide-server`、`~/.antigravity-server`），一键复制到托管目录，不改动官方原文件。
- **安全切换与失败回滚**：同一客户端可保留多个 LS 版本；切换启用版本时先做启动健康检查再原子切换，若新版本不可用会自动回滚至原版本。

### 3. 添加工作区、登录并开始开发

在侧边栏选择目标客户端，添加单个项目目录或**多目录工作区**（也可不选项目直接新建独立对话），确认状态已连接即可开始使用。

首次登录可在工作区或用量概览面板点击登录完成 Google 授权（支持应用内切换账号与登出）；令牌仅保存在对应目标环境的语言服务器内。**切勿分享或截图授权码与回调链接。**

右侧工作台提供文件树与 Monaco 编辑器（支持不超过 **2 MiB** 的 UTF-8 文本、`⌘S`/`Ctrl+S` 保存、`⌘W`/`Ctrl+W` 关闭当前标签页）、全文检索替换、Git 面板、变更 Diff、独立交互式终端、用量概览与 3D Swarm 协作看板。

## 连接与安全架构

```text
AntiCode 桌面客户端（Tauri 2 · SolidJS · Monaco · 3D Swarm）
    │ Tauri IPC（CSRF 与凭据永不暴露给 WebView）
Rust 独立传输引擎
    ├── 本机直连（Local：macOS / Windows / Linux）
    │       ├── 本地 PTY 终端 / 项目文件
    │       └── 本机 language_server（loopback HTTPS + 独立证书信任）→ Antigravity 服务
    ├── WSL2 直连（Windows，经 wsl.exe，零 SSH）
    │       ├── WSL PTY 终端 / 项目文件
    │       └── WSL2 内 language_server（loopback HTTPS）→ Antigravity 服务
    └── 独立自建 SSH（纯 Rust russh，校验应用私有 known_hosts.json）
            ├── LS 控制通道：Direct TCP Forwarding → 远端 loopback HTTPS
            ├── 独立终端通道：每个远程终端单独建立专属 russh 会话（与控制面隔离）
            └── 远程 Linux x86-64 / ARM64 language_server → Antigravity 服务
```

- **环境与配置隔离**：语言服务器、项目文件和账号令牌留在对应目标环境内；应用配置与独立 SSH 凭据（`ssh_hosts.json`、`ssh/id_ed25519`、`ssh/known_hosts.json`，Unix 权限 `0600`）仅保存在应用私有配置目录，完全不读写 `~/.ssh`。
- **终端与控制通道解耦**：远程 SSH 终端始终独立建立专属 `russh` 会话，不复用语言服务器控制隧道；本机与 WSL 终端通过 `portable-pty` 独立运行。
- **非离线运行**：无论本机、WSL2 还是远程运行，对话与项目上下文仍会由语言服务器发送到上游模型服务，使用时请遵守相应条款。

## 当前边界

这是早期开源客户端，不是官方应用的完整替代品：

- **非主流架构**：独立官方 LS 在线获取已覆盖 macOS（arm64/x64）、Windows x64 与 Linux（x64/arm64）；Windows ARM64 与非 Linux 远程 SSH 主机暂不支持在线拉取，可使用免下载导入或自定义路径。
- **SSH 协议特性**：应用内独立 SSH 支持软件专属 Ed25519 密钥、密码认证与自定义私钥，暂不支持 SSH 主机证书、`ProxyJump` 与 `ProxyCommand`。
- **私有接口**：依赖版本相关的私有 RPC，上游变更或选用「官方新版（尚未实测）」LS 可能导致不兼容，见 [RPC 清单](docs/antigravity-ls-rpc.md)。
- **代码差异**：部分版本 LS 的 `AcknowledgeCascadeCodeEdit` 与 `DiscardFileChanges` 存在服务端行为限制，重要改动请使用 Git 保存检查点。
- **文件操作**：仅编辑不超过 2 MiB 的 UTF-8 文本，不浏览符号链接；Linux / WSL / SSH 下的重命名依赖目标环境 GNU `mv`。

## 本地开发

需要 Node.js **22.12+**、npm，以及支持 Rust 2024 edition 的 stable Rust。桌面系统前置依赖见 [Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)。

Debian / Ubuntu 示例：

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
git clone https://github.com/ZhuAndiliba/anticode.git
cd anticode
npm ci
npm run tauri -- dev
```

macOS 需要 Xcode Command Line Tools；Windows 需要 Microsoft C++ Build Tools 与 WebView2（不再依赖系统 OpenSSH）。

| 命令 | 用途 |
| --- | --- |
| `npm run tauri -- dev` | 启动原生桌面开发环境 |
| `npm run dev` | 仅启动前端（普通浏览器无 Tauri IPC，不能真实连接本机/WSL/SSH） |
| `npm run build` | TypeScript 检查与前端生产构建 |
| `npm test` | 前端单元测试 |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Rust 后端单元测试 |
| `npm run tauri -- build` | 构建当前 Linux 平台安装包（`.deb` / `.AppImage`） |
| `npm run tauri -- build --bundles app,dmg --no-sign --config '{"bundle":{"createUpdaterArtifacts":false}}'` | 在 macOS 上构建本地未签名 `.app` / `.dmg` |
| `npm run tauri -- build --config src-tauri/tauri.windows.conf.json` | 在 Windows 上构建 NSIS 安装包 |

产物位于 `src-tauri/target/release/`，安装包在其 `bundle/` 目录。

```text
src/                    SolidJS 工作台、多目录文件与 Monaco 编辑器、终端、用量概览与 3D Swarm
src/locales/            中文界面文案
src-tauri/src/          Rust 独立 SSH、本机/WSL/远程传输、全平台 LS 提取管理、RPC、插件宿主与更新器
packages/plugin-api/    桌面插件 API 4 类型定义
plugins/optics-theme/   官方「主题与壁纸」插件（4 套高定明暗双模主题与智能吸色壁纸引擎）
docs/                   language server RPC 清单、桌面 UX 规划与 3D Swarm 说明
website/                独立静态官网（零构建依赖，自动部署至 GitHub Pages）
.github/workflows/      全 5 平台自动构建发布（release.yml）与官网部署（pages.yml）
```

### 桌面插件开发（主题与壁纸示例）

仓库内置 [主题与壁纸插件](plugins/optics-theme/README.md)（`com.antigravity.optics`），可直接在「设置 → 桌面插件 → 本地开发挂载」填入 `plugins/optics-theme` 路径，或打包为 `.agplugin` 导入：

```sh
node plugins/optics-theme/scripts/pack.mjs
```

### 官网本地预览与部署

官网是零外部依赖的静态 HTML / CSS / JS，与桌面前端独立。仓库根目录运行：

```sh
python3 -m http.server 4173 --directory website
```

打开 `http://localhost:4173` 即可预览（支持页面右上角切换浅色 / 暗色模式）。修改 `website/` 并推送到 `main` 后，GitHub Actions 会自动发布至 <https://zhuandiliba.github.io/anticode/>。

## 参与贡献

欢迎提交 Issue 和代码改进。报告问题时请附上桌面系统、应用版本、目标环境（本机 / WSL2 / 远程系统）、复现步骤与脱敏错误信息；**切勿附上 SSH 私钥、密码、账号令牌或完整登录回调**。提交前请运行 `npm test`、`npm run build` 与 `cargo test --manifest-path src-tauri/Cargo.toml`。

## 协议与声明

本项目以 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）发布。官方二进制、服务及商标不属于本项目，使用遵循其各自条款；本仓库不分发官方语言服务器二进制，而是在用户的目标环境中从官方来源下载或提取，或由用户导入已有官方安装。

这是非官方独立开源项目，与 Google 或 Antigravity 官方团队无隶属、合作或背书关系。Antigravity 名称及相关商标属于其各自所有者。
