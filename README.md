<p align="center"><img src="website/assets/icon.svg" width="72" height="72" alt="AntiCode 标志"></p>
<h1 align="center">AntiCode</h1>
<p align="center"><strong>轻量 Antigravity 桌面客户端，直接连接官方 <code>language_server</code>。</strong></p>
<p align="center">基于 Tauri 2 + Rust 构建。在一个窗口里管理本机、Windows WSL2 与远程 Linux 主机，也支持接管另一台电脑或用手机扫码审批和看进度。</p>
<p align="center">非官方开源客户端 · macOS / Windows / Linux 全 5 平台 · GPL-3.0</p>
<p align="center">
  <a href="https://zhuandiliba.github.io/anticode/">项目官网</a> ·
  <a href="https://zhuandiliba.github.io/anticode/guide.html">在线教程</a> ·
  <a href="https://github.com/ZhuAndiliba/anticode/releases/latest">下载客户端</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="https://github.com/ZhuAndiliba/anticode/issues">反馈问题</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/workspace-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/workspace-light.webp">
    <img src="website/assets/shots/workspace-light.webp" alt="AntiCode IDE 模式运行界面：左侧多宿主项目树、中间文件树与 Monaco 代码编辑器、右侧 Agent 对话">
  </picture>
</p>

<p align="center"><sub>客户端实际渲染截图（演示数据已脱敏，自动跟随 GitHub 浅色 / 暗色模式）。</sub></p>

<details>
<summary>查看更多界面截图（3D Swarm 蜂群 · 用量与模型池限额 · 客户端与语言服务器设置）</summary>
<br>

**原生 3D Swarm 蜂群**
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/swarm-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/swarm-light.webp">
  <img src="website/assets/shots/swarm-light.webp" alt="AntiCode 原生 3D Swarm 蜂群视图">
</picture>

**用量统计与模型池限额**
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/usage-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/usage-light.webp">
  <img src="website/assets/shots/usage-light.webp" alt="AntiCode 用量统计与实时模型池限额界面">
</picture>

**客户端与语言服务器设置**
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/assets/shots/settings-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="website/assets/shots/settings-light.webp">
  <img src="website/assets/shots/settings-light.webp" alt="AntiCode 客户端与语言服务器配置界面">
</picture>

</details>

## 为什么用 AntiCode

官方 Antigravity 桌面端的推理、工具调用、限额统计和 Swarm 都跑在独立的 `language_server` 进程里，占内存的主要是外层的 Electron IDE。AntiCode 保留官方后端，用 Tauri 2 + Rust + SolidJS 换掉前端，通过本地或远端 loopback HTTPS 直连 `language_server`——不经 CLI 封装或第三方反代，保留流式思维链、模型与推理力度切换、5 小时 / 周模型池限额、服务端会话历史和原生 Swarm。

日常开发可以直接连本机、Windows WSL2 或远程 Linux 服务器，出门时也能从另一台电脑接管工作区，或者用手机继续审批与查看进度。代码、终端、依赖、Docker 和 GPU 都留在目标机器本地执行，不用来回同步仓库；同时支持「共享官方数据目录」或「隔离数据目录（独立双开）」，和官方客户端并存不会互相冲突。

客户端开源免费，模型服务仍需有效的 Antigravity 账号和可用额度。

## 主要能力

| 模块 | 当前实现 |
| --- | --- |
| 多环境连接 | 本机直连、Windows WSL2 自动发现（免配 `sshd`）与内置纯 Rust SSH，不读写 `~/.ssh` |
| 官方 LS 管理 | 全 5 平台按需提取（验 SHA-256）或免下载导入；推荐 `v2.43.0`，支持共享/隔离双开与回滚 |
| 远程电脑接管 | 经 TLS 1.3 接入主力机，启动时或顶栏一键在本机与远程电脑间切换，界面本地原生渲染 |
| 手机互联 | 实现 `BaoCode Link v2`（Iroh P2P），手机端前往 [BaoCode 官网](https://baocode.dev) 下载；支持扫码看对话、审批、`ask_question`、撤 Diff 及看 Swarm |
| 工作台与预览 | 预览 / 文件（全文搜） / Git / 终端 / 用量 / Swarm 6 签页；支持 Monaco 及多格式/媒体预览 |
| 对话与后台任务 | 多目录工作区、长对话虚拟滚动、子智能体侧滑层、单对话审批策略、回复语言与可停止的后台任务胶囊 |
| 3D Swarm 与用量 | 原生 Swarm 协议与暗色适配 3D 蜂巢；实时 5 小时 / 周限额、三层动态定价、缓存保活与自动压缩阈值 |
| 插件与自动更新 | Plugin API 4「发现插件」页与 `minisign` 验签，自带 Optics 与圣诞皮肤；支持 `stable / dev` 自动更新 |

## 下载

从 [GitHub Releases](https://github.com/ZhuAndiliba/anticode/releases/latest) 获取对应平台安装包。全部 5 个平台由 GitHub Actions 构建，内置纯 Rust SSH，不需要系统安装 OpenSSH；安装后可在「设置 → 桌面与更新」通过 `stable`（正式版）或 `dev`（测试版）通道自动更新。

| 桌面系统 | 安装包 | 说明 |
| --- | --- | --- |
| macOS | Apple Silicon（`aarch64`）与 Intel（`x86_64`）的 `.dmg` | 未签名包首次打开需在「系统设置 → 隐私与安全性」放行，或执行 `xattr -cr /Applications/AntiCode.app` |
| Windows | x64 的 `-setup.exe`、`.msi` | 依赖系统 WebView2；启用 WSL2 后自动发现并直连本机 Linux 发行版 |
| Linux | x86-64 与 ARM64（`aarch64`）的 `.deb`、`.rpm`、`.AppImage` | 需要 GTK 3 与 WebKitGTK 4.1；AppImage 需要 FUSE 或自行解包 |

Debian / Ubuntu 安装 `.deb` 示例：

```sh
sudo apt install ./AntiCode_*_amd64.deb
```

## 快速开始

首次安装或配置遇到问题，可先查看 [在线图文教程（推荐）](https://zhuandiliba.github.io/anticode/guide.html) 或仓库内 [Markdown 版](docs/user-guide.md)（含 macOS 放行、与官方客户端双开、SSH 免密、异地组网接管与常见报错排查）。

### 1. 准备目标环境与语言服务器（LS）

首次打开会自动连接「本机」并弹出准备引导。默认客户端、自动连接以及数据目录模式都在「设置 → 客户端与语言服务器」调整；数据目录可在「共享官方数据目录（`antigravity`）」与「隔离数据目录（`antigravity-desktop`，独立双开）」之间选择，和官方客户端同时运行时选隔离模式即可避免锁目录冲突。

Windows 会自动扫描本机 WSL2 发行版（也可手动刷新）。远程 Linux 主机在侧边栏点 `+` 或进入「设置 → 客户端与语言服务器」添加，支持软件专属 Ed25519 密钥（公钥在「设置 → SSH 密钥与指纹」复制）、密码和自定义私钥，首次连接或主机密钥变化时会弹窗核对 SHA-256 指纹。

在同一设置页可按主机安装与切换 LS：内置已验证推荐版 `v2.43.0`，也支持切换其他内置历史版、拉取官方列表，或免下载导入本机/远端已有官方安装。在线获取时，macOS 经 HTTP Range 仅下载约 82 MB 压缩段（完整安装包约 226 MB），Windows 解析内嵌 7z，Linux 直连下载，全部校验 SHA-256；切换版本先做健康检查再平滑重启，失败自动回滚。Linux 目标环境（本机 / WSL2 / SSH）需要 `curl`、`sha256sum`、`openssl`、`timeout` 和 Python 3.8+，远程 SSH 需允许转发到远端 loopback。

### 2. 打开工作区并登录

在侧边栏选择目标客户端，添加单个目录或多目录工作区（也可不选项目直接新建独立对话）。首次使用点击登录完成 Google 授权，支持应用内切换账号和登出；令牌仅保存在目标环境的 LS 内，切勿分享或截图授权码与回调链接。

右侧工作台将变更审阅整合进 Git 签页；预览器支持 CSV/TSV 虚拟表格、Markdown 分屏（懒加载 Mermaid/KaTeX）、HTML、`.ipynb`、SVG 及 20 MB 内图片（含统一灯箱）/ 音视频 / PDF；侧栏头像与用量页显示实时限额与三层动态定价（自定义 / 远端 `pricing.json` / 内置）。

### 3. 远程电脑接管与手机互联

电脑接管电脑时，先在主力机「设置 → 远程电脑」开启服务，生成 8 位一次性配对码或 `anticode://connect?d=...` 邀请；再到另一台电脑的启动入口或顶栏切换器输入配对码接入，之后即可在本机和已配对远程电脑间切换。

手机连接电脑时，先前往 [BaoCode 官网](https://baocode.dev) 下载手机端 App（提供 Android APK 与 iOS TestFlight 指引），再在电脑端「设置 → 手机互联」开启服务，用手机扫 `baocode://pair?d=...` 二维码并核对 12 位安全码完成配对。链路优先局域网直连或 P2P 打洞，受限网络自动走默认或自建加密中继。

### 4. 安装主题与桌面插件

在「设置 → 桌面插件 → 发现插件」可直接安装官方签名插件；如需导入 `.agplugin` 包或挂载本地开发目录，在同一页面展开「本地安装与开发挂载」即可。仓库自带两款官方插件：

- `主题与壁纸`（`plugins/optics-theme`，v0.2.0）：提供 4 套深浅双模主题（`aurora`、`vesper`、`kanagawa`、`everforest`）+ 原生跟随 + 壁纸智能吸色，同时联动 Monaco 编辑器与内置终端配色。
- `蜂巢圣诞皮肤`（`plugins/swarm-christmas-skin`）：面向 3D Swarm 蜂群面板的热切换节日皮肤，也是 3D 蜂群皮肤扩展点的官方示例。

## 连接与安全架构

```text
多端入口
  ├── 本机界面（Tauri 2 · SolidJS · Monaco · 3D Swarm）
  ├── 远程电脑客户端 ── TLS 1.3 WebSocket（证书 SHA-256 指纹固定 · 默认 TCP 47600）
  └── 手机客户端 ───── Iroh P2P QUIC（直连默认 UDP 47500 / P2P 打洞 / 加密中继）
        │
        ▼
AntiCode Rust 后端（IPC 隔离凭据与 CSRF · 远程接管网关 · BaoCode Link v2 桥接）
  ├── 本机直连（macOS / Windows / Linux）
  │     ├── 本地 PTY 终端 / 项目文件
  │     └── 本机 language_server（loopback HTTPS）→ Antigravity 服务
  ├── WSL2 直连（Windows，经 wsl.exe，无需 sshd）
  │     ├── WSL PTY 终端 / 项目文件
  │     └── WSL2 内 language_server（loopback HTTPS）→ Antigravity 服务
  └── 内置独立 SSH（纯 Rust russh，校验应用私有 known_hosts.json）
        ├── LS 控制通道：Direct TCP Forwarding → 远端 loopback HTTPS
        ├── 独立终端通道：每个终端使用单独 russh 会话，与控制面隔离
        └── 远程 Linux x86-64 / ARM64 language_server → Antigravity 服务
```

项目代码、LS 进程和账号令牌始终留在目标环境。应用私有配置、SSH 凭据与指纹（`ssh_hosts.json`、`ssh/id_ed25519`、`ssh/known_hosts.json`）以及跨端配对状态均以 `0600` 权限保存在应用私有目录，不读写 `~/.ssh`，也不向 WebView 暴露 CSRF 或凭据。

远程电脑接管采用 TLS 1.3 WebSocket 与自签证书 SHA-256 指纹固定（默认监听 TCP `47600`），宿主机仅存已配对设备令牌的 SHA-256 摘要；手机互联基于 Iroh 端到端加密 QUIC（直连默认 UDP `47500`）与 12 位安全码核验，中继节点看不到明文。

远程 SSH 终端为每个标签页建立独立 `russh` 会话，本机与 WSL 终端经 `portable-pty` 独立运行，长构建输出不会阻塞对话通道。无论采用哪种连接方式，对话和上下文都会由 `language_server` 发往上游模型服务，并非离线运行，使用须遵守相应条款。

## 当前边界

这是早期阶段的开源客户端，以下限制需提前知晓：

- 在线提取 LS 覆盖 macOS（arm64/x64）、Windows x64 与 Linux（x64/arm64）；Windows ARM64 与非 Linux SSH 主机暂不支持在线拉取，可改用免下载导入或自定义路径。
- 内置 `russh` 支持软件专属 Ed25519 密钥、密码与自定义私钥，暂不支持 SSH 主机证书、`ProxyJump` 和 `ProxyCommand`。
- 客户端依赖官方版本相关的私有接口，上游变更或启用尚未实测的新版 LS 可能引发异常，接口记录见 [RPC 清单](docs/antigravity-ls-rpc.md)。
- 部分版本 LS 的 `AcknowledgeCascadeCodeEdit` 与 `DiscardFileChanges` 存在服务端行为限制，重要改动建议用 Git 留检查点。
- 内置文本编辑上限为 2 MiB UTF-8，二进制媒体预览上限为 20 MB，不浏览符号链接；Linux / WSL / SSH 下重命名依赖目标环境 GNU `mv`。

## 本地开发

需要 Node.js **22.12+**、npm、支持 Rust 2024 edition 的 stable Rust，系统前置依赖参考 [Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)。macOS 需安装 Xcode Command Line Tools，Windows 需安装 Microsoft C++ Build Tools 与 WebView2。

Debian / Ubuntu 启动示例：

```sh
sudo apt install build-essential pkg-config libwebkit2gtk-4.1-dev libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
git clone https://github.com/ZhuAndiliba/anticode.git
cd anticode
npm ci
npm run tauri -- dev
```

| 命令 | 用途 |
| --- | --- |
| `npm run tauri -- dev` | 启动原生桌面开发环境 |
| `npm run dev` | 仅启动前端（普通浏览器无 Tauri IPC，无法连接宿主） |
| `npm run build` | TypeScript 检查与前端生产构建 |
| `npm test` | 前端单元测试 |
| `npm run test:plugins` | 插件打包与官方 / 示例插件单元测试 |
| `npm run lint:ui` | UI 设计 Token 与样式基线检查 |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Rust 后端单元测试 |
| `npm run plugin:pack -- <插件目录>` | 将插件目录校验并打包为 `.agplugin` |
| `npm run plugin:registry` | 生成或校验插件注册表元数据 |
| `npm run demo:swarm` | 构建 3D Swarm 独立演示产物 |
| `npm run tauri -- build` | 构建当前平台安装包（产物在 `src-tauri/target/release/bundle/`） |

本地打包补充：macOS 构建未签名包可加 `--bundles app,dmg --no-sign --config '{"bundle":{"createUpdaterArtifacts":false}}'`；Windows 构建 NSIS 安装包可加 `--config src-tauri/tauri.windows.conf.json`。

```text
src/                           SolidJS 工作台、多格式预览器、Monaco 编辑器、终端、用量与 3D Swarm
src/locales/                   中文界面文案
src-tauri/src/                 Rust 后端：本机/WSL/SSH 传输、LS 管理、远程接管、手机互联、插件宿主与更新器
packages/plugin-api/           桌面插件 API 4 类型定义
plugins/optics-theme/          官方「主题与壁纸」插件（v0.2.0，4 套双模主题与壁纸智能吸色）
plugins/swarm-christmas-skin/  官方 3D 蜂群圣诞皮肤插件（Swarm 皮肤扩展点示例）
examples/hello-plugin/         最小桌面插件开发与故障隔离示例
scripts/                       插件打包与注册表、UI Token 校验、发布说明生成与 Swarm 演示脚本
docs/                          新手使用教程（user-guide.md）、LS RPC 清单、桌面 UX 规划、工作台升级与 3D Swarm 文档
website/                       零构建依赖静态官网与独立图文教程页（guide.html，部署至 GitHub Pages）
.github/                       中文 Issue / PR 模板与 Actions（release.yml / release-plugin.yml / pages.yml）
```

### 插件开发与官网预览

插件开发可参考 [主题与壁纸](plugins/optics-theme/README.md)、[蜂巢圣诞皮肤](plugins/swarm-christmas-skin/README.md) 或 [Hello Plugin](examples/hello-plugin/README.md)。在「设置 → 桌面插件」展开「本地安装与开发挂载」填入插件目录路径即可热测试，也可运行 `npm run plugin:pack -- plugins/optics-theme` 打包为 `.agplugin`。

`website/` 无需构建步骤，在仓库根目录运行 `python3 -m http.server 4173 --directory website` 后访问 `http://localhost:4173` 即可预览；推送到 `main` 后由 GitHub Actions 自动部署至 <https://zhuandiliba.github.io/anticode/>。

## 参与贡献

欢迎提交 Issue 和 PR，仓库已内置中文模板（[Issue 模板](.github/ISSUE_TEMPLATE/) 与 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)）。反馈问题请附上桌面系统、应用版本、目标环境（本机 / WSL2 / SSH / 远程电脑 / 手机）、复现步骤与脱敏错误信息，切勿附上 SSH 私钥、密码、账号令牌、配对码或登录回调。提交代码前请运行 `npm test`、`npm run test:plugins`、`npm run lint:ui`、`npm run build` 与 `cargo test --manifest-path src-tauri/Cargo.toml`。

## 致谢

- **[BaoCode](https://github.com/baocode-dev/baocode)**（官网：[baocode.dev](https://baocode.dev)）：AntiCode 的手机互联模块直接实现了 `BaoCode Link v2` 协议并复用 BaoCode 手机客户端，默认跨网中继同样依托 BaoCode 社区节点，部分桌面工作台的交互细节也受其启发。BaoCode 本身是一款基于 Flutter 与 Rust / Iroh P2P 构建的开源 AI 编程代理桌面控制面与手机客户端，支持 Claude Code、Antigravity 等开发工具。使用手机互联时请前往 [BaoCode 官网](https://baocode.dev) 获取 Android APK / iOS TestFlight 客户端，也欢迎体验原项目并在 [GitHub](https://github.com/baocode-dev/baocode) 给原作者点 Star 支持。
- **[LINUX DO](https://linux.do)**：感谢 LINUX DO 社区提供的优质技术交流环境，也感谢社区内各位佬友在日常试用、问题反馈、思路交流与分享上的热心支持——真诚、友善、团结、专业，共建你我引以为荣之社区。

## 协议与声明

本项目以 [GNU GPL v3.0](LICENSE)（`GPL-3.0-only`）发布。官方二进制、服务及商标不属于本项目，使用遵循其各自条款；本仓库不分发官方语言服务器二进制，而是在目标环境中从官方来源下载提取，或由用户导入已有官方安装。

这是非官方独立开源项目，与 Google 或 Antigravity 官方团队无隶属、合作或背书关系。Antigravity 名称及相关商标属于其各自所有者。
