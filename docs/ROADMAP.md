# Antigravity Desktop 产品与技术路线图（Phase 1–4）

> 本文档定义 **Antigravity Desktop** 从轻量直连客户端演进为高性能、可扩展原生工作台的四阶段架构规划、功能优先级与明确边界。

## 1. 核心定位与架构融合

**Antigravity Desktop** 是基于 **Tauri 2 + SolidJS + Rust** 构建的跨平台原生桌面客户端，直接通过 **Connect-gRPC** 协议连接官方 Antigravity `language_server`（覆盖本机 Linux / Windows / macOS、Windows WSL2 与远程 SSH 主机），无需依赖完整重型 IDE 或浏览器注入即可获得原生的 Agent 开发与协作体验。

整体架构遵循**核心精简内建、扩展插件解耦**的原则，融合三条成熟路线的核心优势：

| 来源基线 | 吸收与延续的核心优势 | 在本项目的落地方式 |
| --- | --- | --- |
| **`antigravity-desktop` 底层底座** | 零 CDP 注入、原生多宿主 LS 多版本管理、共享/隔离双模式数据目录冲突守护、Windows Job Object 进程树托管 | 作为 Rust 核心引擎与连接层基石，保证跨平台稳定性、配置隔离与安全退出 |
| **`baocode` 交互与工作台打磨** | 结构化侧边栏项目/会话管理、多模态输入与发送队列、轻量实用的 Monaco / Git / 工作区搜索 IDE、明暗双主题工艺 | 沉淀为 Phase 1–3 核心 SolidJS 前端体验与实用轻量工作台 |
| **`agy-max` 原生深度能力** | Antigravity 原生配额/上下文/缓存遥测、PowerSlider 推理强度、`/btw`、`/goal`、LS 内存守护、诊断中心、Plugin API 4 插件架构 | 深度集成至 Phase 2–3 核心遥测与诊断链路，并在 Phase 4 演进为 Plugin Host v1 |

```text
Antigravity Desktop (Tauri 2 + SolidJS + Rust)
├── Core Built-in (Phase 1–3)
│   ├── 连接与宿主层：Local / WSL2 (零 SSH) / 独立纯 Rust SSH (russh) / LS 多版本管理 / 共享与隔离数据目录守护 / Windows Job Object
│   ├── 工作区与对话层：侧边栏精细管理 / 全局与会话内搜索 / 多模态输入与发送队列 / PowerSlider / /goal / /btw / 流式活动动态
│   ├── 轻量 IDE 工作台：Monaco 代码与 Diff 编辑器 / Ctrl+P 快开 / Ctrl+Shift+F 搜索替换 / 无锁 Git 面板 / 独立多标签 PTY 终端
│   └── 遥测与诊断中心：双环配额 / 上下文拆解与缓存热度 / 中文错误诊断 / MCP 与自定义项管理 / 孤立会话找回 / LS 内存守护
└── Plugin Host v1 (Phase 4, Plugin API 4)
    ├── Batch 1 可选插件：53 周用量与实时消耗 / SSH 工具箱（Skill 同步与硬件监控）/ 文档压缩器
    └── Batch 2 可选插件：高质感主题与自定义壁纸 (optics) / 移动端互联 (Mobile Connection)
```

---

## 2. 当前基线（v0.3.0 既有底座）

以下能力已作为项目起点在 `main` 分支稳定运行，Phase 1–4 均在其上平滑演进并保持配置向后兼容：

- **统一多环境连接**：本机直连、Windows WSL2 零 SSH 自动发现直连（`wsl.exe`）、应用内置纯 Rust SSH（`russh`，独立维护 `ssh_hosts.json`、`known_hosts.json` 与 Ed25519 密钥，不读写 `~/.ssh/*`）。
- **LS 多版本与进程治理**：按宿主独立管理 `language_server`（Linux x86-64 自动下载校验、Windows 在线提取与本机探测导入、自定义路径、安全切换与失败回滚）；Windows 下通过 Job Object 托管子进程防止孤儿残留。
- **数据目录双模式与历史兼容**：支持共享官方数据目录（带冲突守护与重启安全历史）及隔离目录模式；适配 Antigravity 2.x `.db` 与 `ConversationService` 历史，具备离线侧边栏缓存。
- **基础双模式工作台**：Agent / IDE 布局切换、基础明暗双主题令牌体系（`src/styles/tokens.css`）、基础 Monaco 编辑与终端、实时 Usage 配额面板与原生 Swarm 协作视图。

---

## 3. 明确排除与延后项（Explicit Exclusions & Deferrals）

为防止产品臃肿、维护失焦或引入脆弱依赖，以下能力边界在架构评审中已明确敲定：

### 3.1 明确排除（Excluded，不做）

| 项目 | 决策说明 |
| --- | --- |
| **桌面宠物（`pet-bot`）** | 与高频专注型开发工作台定位不符，不引入常驻动画渲染与额外资源开销 |
| **CDP / DOM 注入式汉化补丁** | 本客户端为原生中文 Tauri + SolidJS 前端并直连 `language_server`，绝不依赖 CDP 调试端口或 DOM 劫持补丁 |
| **自动多账号轮换切换** | 保持清晰的单账号会话与配额边界，尊重官方服务条款，不内置自动切号机制 |

### 3.2 延后并在 Phase 1 预留扩展口子（Deferred with Phase 1 Hooks）

- **高质感主题生态与自定义壁纸（`optics`）**：Phase 1–3 仅维持轻量高质感的默认明暗/跟随系统双主题，不构建主题画廊或壁纸选择器 UI；在 Phase 1 提前预留完整零侵入扩展钩子，以便 Phase 4 Batch 2 通过插件即插即用：
  - **预留 CSS 语义令牌**（`src/styles/tokens.css`）：`--surface-alpha`、`--backdrop-blur`、`--user-bubble-bg`、`--user-bubble-border`（`--user-bubble-*` 系列）、`--ambient-gradient`、`--composer-beam`、`--code-ligatures`。
  - **预留挂载容器与动效开关**：`.ag-wallpaper-slot` 全局壁纸插槽、`[data-motion-level="reduced"]` 降级动效规则。
  - **预留运行时主题接口**（`src/theme.ts` 与 `AppSettings.themePreset`）：`applyCustomThemeTokens()`、`clearCustomThemeTokens()`、`setMotionLevel()` 与 `activeThemePreset` 响应式状态。

### 3.3 延后至 Batch 1 之后评估或纳入 Batch 2（Deferred After Batch 1）

以下需求明确不进入 Phase 1–3 内核与 Phase 4 Batch 1，待核心体验与插件宿主稳定后再推进或评估：

- **无 TUN 独立代理（No-TUN standalone proxy）**与全局 HTTP / SOCKS 代理注入
- **SSH 命令粘贴自动解析器**（SSH command paste parser）与 **SSH 反向出站隧道**（SSH reverse egress tunnel）
- **移动端互联（Mobile Connection）**（排入 Phase 4 Batch 2 插件规划）
- **Colab GPU 运行时集成**（Colab GPU runtime）
- **浏览器扩展控制**（Browser extension control）

---

## 4. 分阶段实施路线（Phase 1–4）

### Phase 1：侧边栏精细管理、搜索导航与扩展口子（Core Built-in）

**目标**：建立高效的多项目/多会话日常组织体验，打通本机/WSL2/SSH 与外部开发工具的联动，并为后续主题扩展预留稳定契约。

1. **项目与会话树精细管理（`ProjectSidebarTree` + `ContextMenu`）**
   - **项目级操作**：折叠状态持久化（`collapsedProjects`）、置顶排序（`pinnedProjects`）、自定义项目别名（`projectAliases`）、隐藏项目并在设置页一键恢复（`hiddenProjects`）；支持右键菜单与快捷动作（新建会话、置顶、重命名别名、复制路径、在资源管理器中显示、在外部编辑器中打开、归档该项目全部会话、隐藏项目）。
   - **会话级操作**：单项目超过 6 条会话自动折叠，提供「展开其余 N 条 / 收起」；支持会话置顶、行内重命名、归档与取消归档、底部可折叠「已归档」抽屉（含抽屉内筛选与批量操作）、多选批量归档/删除、从任意会话发起分支（`fork_conversation`）、跨项目移动会话（`move_conversation_project`）、复制会话 ID 以及导出完整 Markdown（`export_conversation_markdown`）。
2. **外部工具无缝联动（`files.rs`）**
   - `reveal_in_explorer`：按平台打开系统文件管理器并定位目标文件（Windows 下自动将 WSL2 路径转换为 `\\wsl.localhost\<distro>\...`）。
   - `open_in_external_editor`：支持配置默认外部编辑器（`auto` / Cursor / VS Code / Zed / Windsurf），支持携带行号列号跳转及 WSL2 远程路径映射。
3. **全局搜索、会话内查找与注意力提醒**
   - **全局跨会话搜索**（`GlobalSearchModal`，`Ctrl+Alt+F`）：结合缓存标题瞬时筛选与内容检索，显示宿主标识、所属项目与高亮摘要，支持一键跳转或复制片段。
   - **会话内查找条**（`ChatFindBar`，`Ctrl+F`）：轻量浮动搜索栏，支持上下匹配切换、计数显示与自动滚动高亮。
   - **优先级通知铃铛**（`PriorityBell`）：区分待审批（琥珀色脉冲）、后台完成未读（主题色徽标）与运行中状态，集成系统桌面通知与最小化托盘偏好（`notificationsEnabled` / `minimizeToTray`）。
4. **设置向后兼容与主题钩子预留**
   - `AppSettings` 所有新增字段均启用 `#[serde(default, rename_all = "camelCase")]`，保证旧版 `settings.json` 无缝升级。
   - 落地前述 `optics` 主题预留 Tokens、`.ag-wallpaper-slot` 与 `applyCustomThemeTokens()` API，默认外观保持零变更。

---

### Phase 2：多模态对话引擎、推理精度控制与流式交互（Core Built-in）

**目标**：全面提升长会话、多模态输入、后台任务排队与 Agent 执行可见性，让日常对话可控、直观且低摩擦。

1. **多模态与长文本智能输入（`ChatComposer` + `chat_ops.rs`）**
   - **图片粘贴与拖拽**：拦截剪贴板粘贴与文件拖入中的 `image/*` 资源，以 `[Image #N]` 胶囊预览（支持悬停缩略图与一键移除），编码写入 `SendUserCascadeMessage` 多模态负载。
   - **长粘贴自动折叠胶囊**：粘贴文本超过阈值（默认 2000 字符）时自动收拢为可点击检查/编辑或展开的紧凑胶囊，避免撑爆输入区。
   - **`@` 提及与 `/` 斜杠命令补全**：支持键盘快速选择项目文件/目录及斜杠命令；优先通过 LS `GetSlashCommands` 动态拉取，异常时平滑回退至内置 `/goal`、`/btw`、`/compact`、`/code-review`。
2. **PowerSlider 两段式模型与推理强度选择**
   - 在模型选择器旁提供紧凑的推理强度档位（`low` / `medium` / `high` / `xhigh`），按模型独立记忆偏好，并通过 `SendOptions.effort` 下发至会话请求。
3. **发送队列与消息级可控编辑**
   - **发送队列（Send Queue）**：Agent 流式执行期间继续输入可自动排入待发队列，支持拖拽重排、行内修改与删除，当前轮次结束后顺序派发。
   - **消息与代码渲染升级（`MarkdownMessage`）**：超过 25 行的代码块自动渐变折叠并支持展开/收起；`FileLinkChip` 解析 `#L10` / `#L10-L25` 行号范围，支持点击直达编辑器对应行与右键外部打开；每条消息提供复制 Markdown、从此节点分支（Fork）以及用户消息行内编辑并重发（`edit_and_resend`）。
4. **Agent 执行透明度与旁路追问**
   - **目标与步骤栏（`GoalAndStepsBar`）**：会话顶部常驻 `/goal` 目标横幅，联动实时解析 `update_steps` 进度清单（完成/进行中/待办/失败状态）。
   - **实时流式活动动态（`LiveActivityFeed`）**：流式展示当前运行中的工具调用、可折叠已完成步骤与单步改动统计（`+X / -Y`）。
   - **`/btw` 旁路对话（`BtwSideChat`）**：在主会话下方以可折叠子卡片承载临时旁路问答，不污染主线上下文，支持一键将结论总结回写主对话。
5. **输入框底部状态胶囊**
   - 紧凑集成无锁 Git 状态胶囊、双环配额胶囊、上下文窗口占用环、缓存 5 分钟热度倒计时胶囊、LS 内存 RSS 胶囊，以及超长静默卡顿提示横幅（`stallHintMinutes`）与一键复制诊断。

---

### Phase 3：轻量实用 IDE 工作台、原生遥测与诊断中心（Core Built-in）

**目标**：在不把客户端做重的前提下，补齐高频代码阅读/搜索/审阅/提交闭环，并提供 Antigravity 原生级的可观测性与运维自愈工具。

1. **轻量实用 IDE 工作台（全链路支持 Local / WSL2 / SSH）**
   - **编辑器与文件树增强（`project-files.tsx` + `FileTypeIcon`）**：引入轻量 SVG 彩色文件类型图标；支持外部点击按行号/行区间打开并高亮；`.md` 文件支持源码/实时 Markdown 预览切换；Monaco 右键菜单支持「引用选中代码到对话」（自动生成 `@path#Lstart-Lend`）。
   - **快速打开与跨文件搜索替换（`QuickOpenModal` + `WorkspaceSearchPanel`）**：`Ctrl+P` 模糊文件快开（`list_all_files`，自动跳过 `.git`、`node_modules`、`target`、`dist` 等目录）；`Ctrl+Shift+F` 全局搜索与安全字面量替换（`search_workspace` / `replace_in_workspace`，优先使用 `rg`，具备纯 Rust / `grep` 回退与严格项目目录边界限制）。
   - **Monaco 差异审阅（`DiffReview`）**：集成 Monaco `createDiffEditor`，提供并排（Side-by-Side）/ 行内（Inline）视图切换、文件变更树以及单文件保留/撤销操作。
   - **无锁实用 Git 面板（`GitPanel` + `git_ops.rs`）**：只读查询统一附带 `--no-optional-locks` 避免锁冲突；支持分支切换与新建、ahead/behind 指示、暂存/取消暂存/丢弃、AI 辅助生成提交说明、提交/拉取/推送，所有路径参数严格拦截 `..` 遍历并使用 `--` 分隔。
   - **多标签终端打磨（`TerminalPanel`）**：支持双击标签重命名与一键清屏，维持与 LS 通道完全解耦的独立 PTY / 专属 SSH 会话。
2. **Antigravity 原生遥测与配额可视化（`UsagePanel` + `StreamTelemetry`）**
   - **双环配额指示器**：直观展示 5 小时与周配额剩余比例及模型池映射，结合 `lowQuotaAlertPercent` 触发低配额提醒。
   - **上下文窗口与吞吐分析**：展示 `contextTokens / contextLimit`、`tokenGroups`（system / tools / rules / skills）构成拆解、首字延迟（`ttftMs`）、生成速率（`decodeTokPerSec`）及近期轮次速度折线图（Sparkline）。
   - **缓存热度与上下文保护**：展示缓存命中率、5 分钟缓存窗口倒计时，并联动自动压缩阈值（`autoCompactTokens`）与缓存保活（`cacheKeepaliveEnabled`）策略。
   - **中文错误智能诊断（`diagnose_error_zh`）**：自动识别 429 配额受限、401/403 认证失效、TLS/EOF 断链、上下文超限、SQLite 锁冲突与超时，输出中文根因说明、可执行建议与一键复制诊断报告。
3. **诊断与自定义项管理中心（`DiagnosticsPanel` + `diagnostics.rs` + `remote.rs`）**
   - **自定义与扩展清单**：统一盘点当前目标环境的 MCP Servers（支持直接启用/禁用并无损更新 JSON 配置）、Skills、Rules、Workflows 与 LS 插件。
   - **孤立会话找回与索引快照**：扫描磁盘上未显示在侧边栏的 `conversations/*.db` / `*.pb` 历史文件，支持一键打开或导出 Markdown，并提供会话索引快照备份（`snapshots/`）。
   - **LS 内存守护与平滑重启**：跨 Linux、macOS、Windows（无黑窗）、WSL2 与 SSH 实时采样托管 LS 进程 RSS / PID；支持「平滑重启 LS（深度回血）」，强制执行 0 活跃流空闲校验与 10 分钟冷却保护（支持显式强制覆盖）。
   - **运行日志与一键诊断**：内建尾部日志查看器（`read_app_log_tail`），支持关键字筛选、刷新与一键汇总宿主/LS/内存/日志生成脱敏诊断包。

---

### Phase 4：Plugin Host v1（Plugin API 4）与分批可选插件（Plugin Architecture）

**目标**：建立安全、版本化、低耦合的插件宿主体系，把高阶统计、专项运维工具、深度主题视觉与跨端互联以可选插件形态持续演进，同时保持核心客户端轻量与零回归。

#### 4.1 Plugin Host v1 核心架构（基于 Plugin API 4）

| 能力维度 | 架构设计与安全边界 |
| --- | --- |
| **清单与生命周期管理** | 标准 `plugin.json` 声明名称、语义版本、宿主最低版本与所需权限集；提供安装、启用、禁用、升级与卸载全生命周期管理，单个插件异常不崩溃主界面 |
| **受控 UI 插槽与样式令牌** | 开放明确的前端挂载点（侧边栏扩展区、设置子页、顶部/底部状态条、`.ag-wallpaper-slot` 壁纸槽位）及样式覆写接口（`applyCustomThemeTokens()`），强制复用基础设计令牌体系 |
| **事件总线与只读遥测订阅** | 宿主通过只读事件流广播连接状态、会话完成、配额快照、Token / 缓存 / 延迟遥测与错误诊断事件，插件不直接接触 LS CSRF 令牌或底层私钥 |
| **命名空间存储与宿主桥接** | 为每个插件分配独立配置/缓存命名空间，并通过显式授权的 Tauri IPC 宿主桥复用既有 Local / WSL2 / 独立 SSH 执行通道 |

#### 4.2 Batch 1 可选插件（首批高价值效率插件）

1. **53 周用量热力图与实时消耗监控（53-Week Telemetry & Live Burn）**
   - 汇总全年 53 周开发活跃度热力图、按宿主/项目/模型拆解 Token 消耗与缓存节约量，并提供实时消耗速率（Live Burn Rate）与配额耗尽预测视图。
2. **SSH 工具箱：Skill 同步与远端硬件监控（SSH Toolkit: Skill Sync & Hardware Monitor）**
   - 复用应用独立 SSH 通道，支持将本机 Skills / Rules / Workflows 一键同步并比对至多台远端主机；提供远端节点 CPU、内存、磁盘及 GPU（如 `nvidia-smi`）实时负载监控面板。
3. **文档与上下文压缩器（Document Compactor）**
   - 面向超长需求文档、大型日志文件与多轮长会话提供结构化精炼、去重归并与自定义压缩模板，辅助控制上下文占用并与 Phase 3 的自动压缩阈值形成闭环。

#### 4.3 Batch 2 可选插件（视觉个性化与跨端协同）

1. **高质感主题与自定义壁纸套件（Themes & Custom Wallpapers / `optics`）**
   - 直接消费 Phase 1 预留的 `--surface-alpha`、`--backdrop-blur`、`--user-bubble-*`、`--ambient-gradient`、`--composer-beam`、`.ag-wallpaper-slot` 与 `applyCustomThemeTokens()`，提供精选主题预设、毛玻璃透明层级、自定义静态/微动壁纸与低动效模式切换。
2. **移动端互联（Mobile Connection）**
   - 通过端到端配对鉴权连接桌面宿主，支持在移动端实时查看 Agent 执行状态、接收关键审批推送并完成远程确认或简短追问。

---

## 5. 阶段总览与交付矩阵

| 阶段 | 交付形态 | 核心主题 | 关键交付物与模块 |
| --- | --- | --- | --- |
| **Phase 1** | 内置核心 | 工作区组织、搜索导航与主题钩子 | `ProjectSidebarTree`、`ContextMenu`、`GlobalSearchModal`、`ChatFindBar`、`PriorityBell`、`AppSettings` 扩展、`tokens.css` / `theme.ts` 预留钩子 |
| **Phase 2** | 内置核心 | 多模态输入、精准控制与流式体验 | `ChatComposer`（图片/长粘贴/`@` 与 `/` 补全/PowerSlider/发送队列）、`MarkdownMessage`、`GoalAndStepsBar`、`LiveActivityFeed`、`BtwSideChat`、`chat_ops.rs` |
| **Phase 3** | 内置核心 | 轻量实用 IDE、原生遥测与诊断中心 | `FileTypeIcon`、`QuickOpenModal`、`WorkspaceSearchPanel`、`DiffReview`（Monaco Diff）、`GitPanel` + `git_ops.rs`、`UsagePanel`、`DiagnosticsPanel` + `diagnostics.rs`、LS 内存守护 |
| **Phase 4** | 插件宿主 + 可选插件 | Plugin API 4 生态扩展 | Plugin Host v1；Batch 1（53 周遥测与实时消耗、SSH 工具箱、文档压缩器）；Batch 2（`optics` 主题与壁纸、移动端互联） |

---

## 6. 持续工程原则

1. **原生直连与零侵入**：始终通过官方 `language_server` Connect-gRPC 协议通信，坚持零 CDP 注入与零系统 `~/.ssh/*` 污染。
2. **向后兼容与安全边界**：配置模型新增字段默认兼容旧版；文件系统与 Git 操作严格校验项目目录边界并防范路径遍历；Windows 后台命令统一隐藏控制台窗口且正确处理盘符与 WSL2 路径。
3. **核心克制、插件解耦**：高频刚需进入 Phase 1–3 内置核心，高个性化或专项工具留在 Phase 4 插件体系，确保客户端长期保持快启动、低内存占用与高可维护性。
