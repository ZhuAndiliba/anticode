# AntiCode 工作台 UI 整体升级执行方案（AI 执行版）

- **目标仓库**：`/Users/zhusiming/code/antigravity-desktop`（AntiCode，Tauri 2 + SolidJS 1.9 + TypeScript + Vite）
- **参考源码**：`/Users/zhusiming/code/antigravity-desktop/reference/oh-my-data-agent/web/src`（已在 `.gitignore` 忽略，仅作设计、算法与样式参考，**严禁直接 `import` 该目录任何文件**）
- **关联文档**：本方案与 `docs/DESKTOP-UX-PLAN.md`、`docs/ROADMAP.md` 互补，聚焦视觉降噪、壳层动效、对话回合收束、流式渲染、多格式预览与长会话性能。

---

## 0. 执行 AI 必读约束与三条红线

1. **技术栈硬约束（SolidJS 原生实现）**
   - 本项目前端框架为 **SolidJS 1.9**（非 React）。所有新增或修改组件必须使用 `createSignal`、`createMemo`、`createEffect`、`onMount`、`onCleanup`、`Show`、`For`、`Index`、`Switch`/`Match`、`Portal`，DOM 属性使用 `class` 与 `classList`（严禁出现 `useState`、`useEffect`、`useRef`、`flushSync`、`className`）。
   - 纯算法与状态逻辑优先拆入 `src/lib/<name>.ts`，并配套编写 Node 原生单测 `src/lib/<name>.test.mjs`（使用 `node:test` 与 `node:assert/strict`，无需额外测试框架）。
   - 文案统一走 `src/locales/zh-CN.ts` / `src/i18n/`，禁止在组件内硬编码散落文案。

2. **红线一：100% 保持主题插件 CSS 变量契约**
   - `plugins/optics-theme` 等主题插件依赖 `src/styles/tokens.css` 中的既有变量名（详见 `plugins/optics-theme/test/optics.test.mjs`）。
   - **严禁删除或重命名**以下变量：`--bg-canvas`、`--bg-rail`、`--bg-surface`、`--bg-elevated`、`--bg-subtle`、`--bg-hover`、`--bg-active`、`--bg-input`、`--bg-code`、`--bg-overlay`、`--border-subtle`、`--border-default`、`--border-strong`、`--border-focus`、`--text-primary`、`--text-secondary`、`--text-muted`、`--text-faint`、`--text-on-accent`、`--accent`、`--accent-hover`、`--accent-soft`、`--accent-border`、`--accent-glow`、`--radius-xs/sm/md/lg/xl/pill`、`--surface-alpha`、`--backdrop-blur`、`--user-bubble-bg`、`--user-bubble-border`、`--user-bubble-text`、`--ambient-gradient`、`--composer-beam`、`--code-ligatures`。
   - 允许调整上述变量的**默认值**，允许**新增**派生变量（且新增变量应优先由既有语义变量 `color-mix` 或 fallback 推导，确保第三方主题切换时色彩协调）。

3. **红线二：双工作区模式与多平台窗口兼容**
   - 所有布局、流体列宽和侧栏动画必须同时兼容 `.workspace.mode-agent`（左对话 + 右工作台）与 `.workspace.mode-ide`（左/中 IDE 工作台 + 右停靠对话），见 `src/style.css:1409-1450` 与 `src/main.tsx:7184-7195`。
   - 保持 `:root[data-platform="macos"]` 顶部红绿灯安全区（`src/style.css:449-463`）与拖拽区属性不被遮挡。

4. **红线三：既有核心功能零退化**
   - **不重写** `src/components/ChatComposer.tsx` 的可编辑 DOM 内核（仅做样式、阴影、流体宽度与外部微交互升级，遵循 `docs/DESKTOP-UX-PLAN.md` UX-1 结论）。
   - 保持 `src/lib/readingPosition.ts`（阅读锚点）、`ChatFindBar.tsx`（会话内查找）、`ChatMinimap.tsx`（会话小地图）、`SelectionQuoteBar.tsx`（划词引用）、`BtwSideChat.tsx`（侧聊）、Monaco 编辑器、xterm 终端、Git 面板、3D Swarm 看板、SSH/远程工作区全部正常可用。

---

## 1. 参考源码与目标文件对照总表

| 改造模块 | 参考实现（`reference/oh-my-data-agent/web/src/`） | AntiCode 目标落点（`src/`） |
|---|---|---|
| 设计 Token 与中性色体系 | `theme/tokens.css`, `chat/chat.css:10-100` | `styles/tokens.css`, `style.css` |
| 壳层帘幕开合与流体阅读列 | `app/AppLayout.tsx`, `app/layout.css` | `main.tsx`, `style.css`, `components/ChatComposer.css` |
| 分割线防误闪与无卡死拖拽 | `ui/drag.ts`, `app/Resizer.tsx`, `app/layout.css:99-160` | 新增 `lib/followDrag.ts` + `.test.mjs`，升级 `components/ResizeHandle.tsx` & `.css` |
| 时间线去边框化与回合收束 | `chat/feed/Feed.tsx`, `chat/feed/Rows.tsx`, `chat/stepFolds.ts`, `chat/chat.css:672-1040` | `components/AssistantTimeline.tsx` & `.css`, `style.css:1863-1933`, 新增 `lib/turnFolds.ts` + `.test.mjs` |
| 子智能体单层侧滑层 | `chat/SubagentLayers.tsx`, `chat/chat.css:484-572` | 新增 `components/SubagentLayer.tsx` & `.css`，接入 `main.tsx` 与 `AssistantTimeline.tsx` |
| 流式 Markdown 尾部稳定化 | `chat/markdown/streamMarkdown.ts` & `.test.ts` | 新增 `lib/streamMarkdown.ts` + `.test.mjs`，接入 `components/MarkdownMessage.tsx` |
| Mermaid 图表、KaTeX 与灯箱 | `chat/markdown/MermaidBlock.tsx`, `chat/markdown/math.ts`, `ui/Lightbox.tsx` | `components/MarkdownMessage.tsx` & `.css`，新增 `components/MermaidBlock.tsx`、`components/LightboxModal.tsx` |
| 可插拔预览器与 CSV 虚拟大表 | `files/previewers/registry.ts`, `files/previewers/index.ts`, `files/previewers/TablePreview.tsx`, `files/table/*` | 新增 `lib/previewRegistry.ts` + `.test.mjs`、`components/previewers/*`、`workers/tableWorker.ts`，接入 `project-files.tsx` |
| 树多选增强与面板标签减噪 | `ui/TreeList.tsx`, `sidebar/Sidebar.tsx`, `side/SidePanel.tsx` | `lib/fileTreeSelection.ts`, `components/ProjectSidebarTree.tsx`, `style.css:2274-2380` |
| 对话虚拟滚动、FLIP 与长选区 | `chat/feed/Feed.tsx`, `chat/feed/HeightMotion.tsx`, `chat/feed/longSelection.ts` | 新增 `lib/heightMotion.ts`、`lib/longSelection.ts` + `.test.mjs`，接入 `main.tsx` 对话列表、`ChatFindBar.tsx`、`ChatMinimap.tsx` |

---

## 2. 分阶段执行规范（按 Phase 1 → Phase 5 顺序交付）

每完成一个 Phase，必须通过文末「第 3 节：统一验收门禁」后再进入下一阶段。

---

### Phase 1：设计 Token 降噪、流体排版与壳层动效

#### 任务 1.1：中性灰阶 Token 与黑白主按钮体系
- **修改文件**：`src/styles/tokens.css`、`src/style.css`
- **参考**：`reference/oh-my-data-agent/web/src/theme/tokens.css`
- **具体要求**：
  1. 将默认亮/暗表面色从偏冷蓝灰调整为更克制的中性灰阶（保留原有全部变量名）：
     - Light 默认建议值：`--bg-canvas: #ffffff`（主对话画布纯白）、`--bg-rail: #f7f7f8`、`--bg-surface: #ffffff`、`--bg-subtle: #f4f4f5`、`--bg-code: #f7f7f8`、`--bg-hover: rgba(0, 0, 0, 0.045)`、`--border-subtle: #ebebee`、`--border-default: #e4e4e7`、`--border-strong: #d4d4d8`。
     - Dark 默认建议值：`--bg-canvas: #141416`、`--bg-rail: #1a1a1d`、`--bg-surface: #18181b`、`--bg-elevated: #202024`、`--bg-subtle: #1f1f23`、`--bg-code: #1a1a1e`、`--bg-hover: rgba(255, 255, 255, 0.06)`、`--border-subtle: #26262a`、`--border-default: #2e2e33`、`--border-strong: #3f3f46`。
  2. 新增按钮与工作台语义变量（不影响主题插件既有键）：
     - `--btn-primary-bg`（Light `#18181b` / Dark `#f4f4f5`）、`--btn-primary-hover`（Light `#27272a` / Dark `#e4e4e7`）、`--btn-primary-fg`（Light `#ffffff` / Dark `#141416`）。
     - `--tool-panel-bg`（Light `#f3f3f5` / Dark `#202024`，供无边框工具展开面板使用）。
     - `--shimmer-lo` / `--shimmer-hi`（供运行态文字流光使用）。
  3. 常规主操作按钮（如发送按钮、空态主按钮）改用 `--btn-primary-*`，把 `--accent` 留给焦点环、活跃状态指示、进度与链接。

#### 任务 1.2：容器查询流体阅读栏、排版呼吸感与去尖角气泡
- **修改文件**：`src/style.css`（`1410-1450`、`1827-1862`、`2048-2130`、`2265`）、`src/components/ChatComposer.css`（`6-13`、`316-345`）、`src/components/MarkdownMessage.css`
- **参考**：`reference/oh-my-data-agent/web/src/chat/chat.css:46-65, 588-592`
- **具体要求**：
  1. 在 `main.chat-pane` / `.conversation-stage` 开启 `container-type: inline-size; container-name: chat;`。
  2. 定义 `--chat-column: clamp(720px, 76cqi, 1040px)` 与 `--chat-gutter: clamp(16px, 3cqi, 28px)`：
     - `.conversation` 的左右内边距统一由 `max(var(--chat-gutter), calc((100% - var(--chat-column)) / 2))` 计算（注意保留右侧 `ChatMinimap` 所需的避让余量）。
     - `.chat-composer-shell` 的 `max-width` 从写死的 `780px` 改为 `var(--chat-column)`，保证输入框与上方消息列严格对齐；在 `.workspace.mode-ide` 窄栏下自动贴合无横向溢出。
  3. 对话区阅读字号提升至 `14.5px–15px`，正文行高 `1.68–1.72`；代码块保持 `--code-font-size: 13px`。
  4. 用户气泡（`.message.you .message-body`）去掉右下角 IM 尖角，统一改为 `border-radius: var(--radius-lg)`（`12px`），默认采用柔和浅灰底（`--user-bubble-bg: var(--bg-subtle)`，无硬边框或仅 `1px solid transparent`，兼容插件覆写 `--user-bubble-border`）。
  5. `.chat-composer-card` 升级为 `16px–20px` 大圆角与双层柔和悬浮阴影（聚焦时阴影微升，不靠刺眼粗边框发光）。

#### 任务 1.3：左右侧栏“帘幕式开合”过渡
- **修改文件**：`src/main.tsx`、`src/style.css`（`395-438`、`1370-1450`）
- **参考**：`reference/oh-my-data-agent/web/src/app/AppLayout.tsx:88-140`、`layout.css:29-98`
- **具体要求**：
  1. 移除 `.inspector[hidden] { display: none }` 的生硬瞬切；改为外层容器控制宽度与 `overflow: clip`，过渡曲线采用 `260ms cubic-bezier(0.22, 1, 0.36, 1)`，折叠态设 `inert` 与 `pointer-events: none`。
  2. 内层定宽包裹容器保持目标面板宽度（避免开合动画期间内部文字/树节点逐帧重新折行），同步做 `opacity`（`190ms`）与 `translate3d(14px, 0, 0)`（左侧栏为 `-14px`）微位移。
  3. 在 `body.is-resizing` 拖拽期间自动关闭上述 `transition`，保证拖拽零延迟跟手；尊重 `@media (prefers-reduced-motion: reduce)`。

#### 任务 1.4：分割线防误闪与无粘滞拖拽（`followDrag`）
- **新增文件**：`src/lib/followDrag.ts`、`src/lib/followDrag.test.mjs`
- **修改文件**：`src/components/ResizeHandle.tsx`、`src/components/ResizeHandle.css`
- **参考**：`reference/oh-my-data-agent/web/src/ui/drag.ts`、`app/Resizer.tsx`、`app/layout.css:99-160`
- **具体要求**：
  1. 实现框架无关的 `followDrag(event, { onMove, onEnd })`：
     - 绑定 `window` **捕获阶段**（`capture: true`）的 `pointermove`、`pointerup`、`pointercancel`，以及 `window` 的 `blur` 和目标元素的 `lostpointercapture`。
     - 在 `pointermove` 中检查 `ev.buttons === 0`：若鼠标已在窗口外或 `iframe` 上松开，立即触发 `finish()`，彻底杜绝拖拽“粘手”。
     - 拖拽期间为 `document.body` 添加 `is-resizing-col` / `is-resizing-row` 类，全局设置 `body[class*="is-resizing-"] iframe { pointer-events: none; }`。
  2. 拖拽过程中通过回调优先更新容器 CSS 变量（`--rail-width` / `--inspector-width` / `--ide-chat-width`），在 `onEnd` 时提交持久化状态，减少高频全树响应式重算。
  3. 视觉改为 `1px` 分割线 + `7px` 透明点击热区；悬停指示条（`3px` 宽）加 `transition-delay: 160ms`，快速划过鼠标不闪烁，按下拖拽时 `0ms` 立即高亮；保留键盘方向键与双击重置无障碍能力。

#### 任务 1.5：零位移顶部悬浮连接/状态胶囊
- **修改文件**：`src/style.css`、`src/main.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/chat/chat.css:124-142`
- **具体要求**：将对话区顶部的重连/同步瞬态提示改为 `.conversation-stage` 顶部居中悬浮胶囊（`position: absolute; top: 10px; left: 50%; transform: translateX(-50%); z-index: 15`），出现与消失绝不挤压下方消息列表产生纵向抖动（需交互的冲突横幅保留可点击能力）。

---

### Phase 2：对话时间线去边框化、回合收束与子智能体侧滑

#### 任务 2.1：工具与事件行全面“去边框化”与流光态
- **修改文件**：`src/components/AssistantTimeline.tsx`、`src/components/AssistantTimeline.css`、`src/style.css:1863-1933`
- **参考**：`reference/oh-my-data-agent/web/src/chat/chat.css:722-1040`、`chat/feed/StepHeader.tsx`
- **具体要求**：
  1. 移除 `.ag-tl-rail` / `.activity-list` 常态左导轨线，移除 `.ag-tl-task` 的 `3px` 彩色左边框与染色背景。
  2. **折叠态单行规范**：统一为安静的单色行（`14px`、颜色 `var(--text-muted)`，悬停变 `var(--text-primary)`）：`[14px 语义图标] + [动作词] + [等宽字体目标路径/命令摘要] + [耗时/状态胶囊]`；右侧 `12px` 折叠箭头默认 `opacity: 0`，仅在行悬停或已展开（旋转至 `0deg`）时显示。
  3. **展开态面板规范**：采用无边框、`border-radius: 14px–16px`、`background: var(--tool-panel-bg)` 的纯净块；内部代码/日志块用内嵌圆角层或简洁顶栏，仅错误输出块使用柔和错误底色提示。
  4. **思考过程区分**：仅思考/推理（Commentary / Thinking）展开时保留 `3px` 细左竖线（`var(--border-default)`），与工具执行形成清晰视觉区分。
  5. **运行中动效**：正在执行的步骤标题套用 `2.2s` 柔和文字流光（`.ag-shimmer`，悬停暂停恢复实色）+ 图标 `1.2s` 呼吸脉冲，替代刺眼的旋转彩色边框。

#### 任务 2.2：回合级收束（Turn Chrome）
- **新增文件**：`src/lib/turnFolds.ts`、`src/lib/turnFolds.test.mjs`
- **修改文件**：`src/components/AssistantTimeline.tsx`、`src/components/AssistantTimeline.css`、`src/main.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/chat/feed/Rows.tsx`、`chat/stepFolds.ts`
- **具体要求**：
  1. `turnFolds.ts` 纯函数负责将连续的中间工具/事件段归并为可折叠批次，并统计累计工具数、编辑文件列表与耗时。
  2. **运行中回合**：顶部展示安静的实时计时 `已处理 Xs`（`font-variant-numeric: tabular-nums`）；底部保留固定 `28px` 高度的当前活动行（`LiveActivityRow`），避免工具切换时列表高度忽高忽低。
  3. **已完成回合**：中间过程默认自动收拢为单行 `已完成 Xs · N 步操作 >`（点击可展开完整步骤明细，状态写入 `ReadingFolds` 以配合 `readingPosition.ts`）；回合末尾提供紧凑单行脚栏（复制、引用、问 `/btw`、在此分叉 + Token/耗时/模型标识）。

#### 任务 2.3：子智能体单层侧滑层（`SubagentLayer`）
- **新增文件**：`src/components/SubagentLayer.tsx`、`src/components/SubagentLayer.css`
- **修改文件**：`src/main.tsx`、`src/components/AssistantTimeline.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/chat/SubagentLayers.tsx`、`chat/chat.css:484-572`
- **具体要求**：
  1. 在 `.conversation-stage` 内构建双层叠放容器：主对话层与单个活动子智能体层（**不叠多层栈**——在子智能体内再点另一子智能体时直接替换当前侧滑层，返回始终一步回到主对话）。
  2. 打开子智能体时：新层从右侧 `translateX(40px)` + `opacity: 0` 以 `300ms cubic-bezier(0.215, 0.61, 0.355, 1)` 滑入；底层主对话左移 `translateX(-40px)` + `opacity: 0` 并设 `inert`，**不卸载 DOM，完整保留原滚动条位置**。
  3. 顶部栏仅保留极简 `← 返回对话 (Esc)` 按钮与子智能体任务标题（与 `--chat-column` 对齐）；按下 `Esc` 时，若当前焦点不在弹窗/菜单且不在非空输入框内，则触发返回。
  4. 顶栏与胶囊中的 **3D Swarm 蜂群入口完整保留**（蜂群负责全局多代理态势，侧滑层负责阅读单个子代理的完整工具与回复细节）。

---

### Phase 3：流式 Markdown 尾部稳定化、Mermaid/KaTeX 与统一灯箱

#### 任务 3.1：流式 Markdown 语法稳定器
- **新增文件**：`src/lib/streamMarkdown.ts`、`src/lib/streamMarkdown.test.mjs`
- **修改文件**：`src/components/MarkdownMessage.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/chat/markdown/streamMarkdown.ts` & `.test.ts`
- **具体要求**：
  1. 实现 `completeStreamingMarkdown(raw: string): string`，仅当 `props.streaming === true` 时在 `parseMarkdown(source)` 之前调用；`streaming` 结束后直接传原始 `props.text`。
  2. 稳定器规则（配齐不少于 15 组边界单测，含中英文混排）：
     - 扫描围栏代码块（`` ``` `` / `~~~`）：若当前处于未闭合代码围栏内，**绝不自动补齐闭合围栏**（以便 Mermaid 等组件识别 `fenceOpen` 状态），仅剥离 EOF 处半截疑似闭合符（如末尾孤立的 `` ` `` 或 `` `` ``）。
     - 剥离最后一行尚未写内容的悬空块级前缀（如末尾裸 `###`、`>`、`---`）。
     - 补全正在输出中的 GFM 表格分隔行（如 `| a | b |\n| ---`），消除表格成形前的裸竖线跳变。
     - 隐藏未闭合的图片语法 `![alt...`，将未闭合链接 `[label](url...` 稳定渲染为占位链接（流式期间禁用点击跳转）。
     - 自动平衡最后一段内未闭合的行内代码 `` ` ``、粗体 `**`、斜体 `*`、删除线 `~~` 以及数学公式定界符 `$$` / `\[` / `\(` / 非货币 `$`。

#### 任务 3.2：原生主题 Mermaid 图表块
- **新增依赖**：按需安装 `mermaid`（可选 `@mermaid-js/layout-elk`），必须采用 `import("mermaid")` **动态懒加载**，不得打入首屏主包。
- **新增文件**：`src/components/MermaidBlock.tsx`、`src/components/MermaidBlock.css`
- **修改文件**：`src/components/MarkdownMessage.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/chat/markdown/MermaidBlock.tsx`
- **具体要求**：
  1. 代码围栏语言为 `mermaid` 时，若 `streaming` 且围栏尚未闭合（且未静默超 3 秒），显示柔和圆角骨架占位框，不把半截语法送入 Mermaid 解析报错。
  2. 保护阈值：源码超过 `200` 行或 `16,000` 字符时跳过绘图，直接回退为普通高亮代码块；语法解析失败时同样平滑回退为代码块（零报错崩溃）。
  3. 从当前 `getComputedStyle(document.documentElement)` 读取主题色（背景、文字、边框、`--accent`、字体）喂给 Mermaid `base` 主题，亮/暗主题切换或光学主题插件切换时自动重绘并缓存结果。
  4. 智能横纵优化：若 `flowchart TD` / `TB` 渲染后高度明显过大且高宽比 > 1.8，自动试算 `LR` 并在更紧凑时采用。
  5. 悬停右上角工具条提供：`查看源码 / 图表切换`、`复制源码`、`放大预览（打开 Lightbox）`、`导出 PNG`。

#### 任务 3.3：KaTeX 数学公式渲染
- **新增依赖**：按需安装 `katex`（动态加载或轻量接入，样式按需引入）。
- **修改文件**：`src/components/MarkdownMessage.tsx`、`src/components/MarkdownMessage.css`
- **参考**：`reference/oh-my-data-agent/web/src/chat/markdown/math.ts` & `.test.ts`
- **具体要求**：
  1. 在 `MarkdownMessage.tsx` 的块级与行内解析器中识别 `$$...$$`、`\[...\]` 块级公式与 `$...$`、`\(...\)` 行内公式（严格排除 `$100`、`$50 - $80`、代码块内 `$PATH` 等非公式场景，配单测）。
  2. `katex.renderToString` 开启 `throwOnError: false`，异常语法优雅回退原文本。

#### 任务 3.4：通用图片与图表灯箱（`LightboxModal`）
- **新增文件**：`src/components/LightboxModal.tsx`、`src/components/LightboxModal.css`
- **参考**：`reference/oh-my-data-agent/web/src/ui/Lightbox.tsx`
- **具体要求**：复用项目既有 `src/lib/overlayFocus.ts` 管理焦点捕获与 `Esc` 关闭；支持对话内图片、用户附件大图与 Mermaid SVG 的滚轮缩放、拖拽平移、重置比例、复制到剪贴板与保存 PNG。

---

### Phase 4：可插拔文件预览器注册表与树交互增强

#### 任务 4.1：打分式文件预览器注册表
- **新增文件**：`src/lib/previewRegistry.ts`、`src/lib/previewRegistry.test.mjs`
- **修改文件**：`src/project-files.tsx`、`src/project-files.css`
- **参考**：`reference/oh-my-data-agent/web/src/files/previewers/registry.ts`、`index.ts`
- **具体要求**：
  1. 定义 `Previewer` 接口（`id`、`label`、`match(file) => score`、`maxBytes?`、`defaultMode: 'preview' | 'code'`、`Component`）。
  2. 在 `project-files.tsx` 文件标签栏右侧加入紧凑的 `预览 / 源码 (Monaco)` 切换按钮：命中高分预览器（如 `.csv`、`.md`、`.html`、`.svg`、`.png`、`.pdf`、`.ipynb`）且未超出 `maxBytes` 时默认展示预览视图，可一键切回 Monaco 编辑源码（二进制文件如图片/PDF/音视频不显示源码切换）。

#### 任务 4.2：Web Worker 流式双虚拟化 CSV/TSV 大表格预览
- **新增文件**：`src/lib/csvParse.ts`、`src/lib/csvParse.test.mjs`、`src/workers/tableWorker.ts`、`src/components/previewers/TablePreview.tsx`、`src/components/previewers/TablePreview.css`
- **参考**：`reference/oh-my-data-agent/web/src/files/table/*`、`files/previewers/TablePreview.tsx`
- **具体要求**：
  1. 在 Web Worker 中解析 CSV/TSV（正确处理双引号包裹字段及引号内换行），只记录每行起止字节/字符偏移，单元格进入视口时按需解码。
  2. 行、列双向虚拟化，表头与行号列吸顶/吸左固定；支持前 200 行自动推断数值列与列宽。
  3. 拖拽列边实时更新 CSS 变量调宽（松手提交状态）、双击列边自适应内容宽度、点击表头在 Worker 内做升序/降序/原序排列（数值列按数值排）。
  4. 支持单击选格、点行号选整行、方向键/`Home`/`End`/`PgUp`/`PgDn` 移动焦点、`⌘C` / `Ctrl+C` 复制 TSV/文本。

#### 任务 4.3：HTML 沙盒、媒体、Markdown 与 Notebook 预览器
- **新增文件**：`src/components/previewers/HtmlPreview.tsx`、`MediaPreview.tsx`、`NotebookPreview.tsx`、`MarkdownFilePreview.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/files/previewers/MediaPreview.tsx`、`NotebookPreview.tsx`
- **具体要求**：
  1. **HTML 安全红线**：`HtmlPreview` 必须使用受限 `<iframe sandbox="allow-scripts">`（**严禁加 `allow-same-origin`**，严禁暴露 Tauri IPC `window.__TAURI__`），顶部栏提供刷新与外部浏览器打开操作。
  2. `MediaPreview` 支持常见图片（接入 `LightboxModal` 缩放）、音视频与 PDF 预览；`NotebookPreview` 只读渲染 `.ipynb` 的 Markdown 单元格、代码单元格与文本/图片输出；`MarkdownFilePreview` 复用 Phase 3 升级后的 `MarkdownMessage` 渲染能力。

#### 任务 4.4：左侧会话树批量多选与右侧标签栏减噪
- **修改文件**：`src/components/ProjectSidebarTree.tsx`、`src/lib/fileTreeSelection.ts`、`src/style.css:2274-2380`、`src/main.tsx`
- **参考**：`reference/oh-my-data-agent/web/src/ui/TreeList.tsx`、`sidebar/Sidebar.tsx`、`side/SidePanel.tsx`
- **具体要求**：
  1. 将 `fileTreeSelection.ts` 的 `Cmd/Ctrl` 切换、`Shift` 范围选择与键盘上下导航扩展到左侧会话项，右键菜单支持对多选会话执行批量删除/归档。
  2. 精简右侧 `.panel-tabs` 视觉：未选中标签保持低噪单色，仅当存在活跃变更（如 Git 变更数、终端活跃任务数、诊断错误数）时展示柔和胶囊计数角标。

---

### Phase 5：长对话虚拟滚动、FLIP 高度动效与跨虚拟行长选区

> **前置条件**：必须在 Phase 1–3 的排版尺寸与回合折叠结构稳定后再实施本阶段。

#### 任务 5.1：对话消息流虚拟化与阅读锚点融合
- **修改文件**：`src/main.tsx`、`src/lib/readingPosition.ts`
- **参考**：`reference/oh-my-data-agent/web/src/chat/feed/Feed.tsx`
- **具体要求**：
  1. 为 `.conversation` 消息流引入按回合（Turn）粒度的虚拟列表（可自研轻量虚拟器或引入框架无关的 `@tanstack/virtual-core` 薄封装为 SolidJS hook，禁止引入 React 版 `@tanstack/react-virtual`）。
  2. 保持与 `readingPosition.ts` 协同：仅对完全位于视口上方的回合高度变化补偿 `scrollTop`；视口内正在流式增长的回复不强行拽走视口；用户一旦向上滚轮/键盘/拖拽滚动条立即解除贴底跟随。
  3. 确保 `ChatFindBar` 查找跳转到未挂载回合时先 `scrollToIndex` 再精确定位高亮，`ChatMinimap` 从全量消息数据模型读取高度估算与标记，不依赖全量 DOM 常驻。

#### 任务 5.2：单观察器 FLIP 高度动效（`heightMotion`）
- **新增文件**：`src/lib/heightMotion.ts`
- **参考**：`reference/oh-my-data-agent/web/src/chat/feed/HeightMotion.tsx`
- **具体要求**：
  1. 全列表共用**单一 `ResizeObserver`** 监听已挂载回合节点。
  2. 区分两类尺寸变化：
     - **已武装（Armed，150ms 窗口内由用户点击折叠/展开、步骤展开、编辑用户气泡触发）**：一次测量新高度并更新虚拟列表偏移，对位移的兄弟回合施加 `220ms cubic-bezier(0.33, 1, 0.68, 1)` 的合成层 `transform: translateY(...)` FLIP 滑动，对长高的当前回合施加 `clip-path` 揭开动画（不逐帧改 `height` 触发布局重排）。
     - **未武装（流式吐字增长）**：当帧同步更新后续虚拟行位置，不做缓动动画，杜绝文字重叠与滞后一帧闪烁。
  3. `@media (prefers-reduced-motion: reduce)` 下自动跳过缓动。

#### 任务 5.3：跨虚拟行长选区与 `⌘A` 全选复制（`longSelection`）
- **新增文件**：`src/lib/longSelection.ts`、`src/lib/longSelection.test.mjs`
- **参考**：`reference/oh-my-data-agent/web/src/chat/feed/longSelection.ts`
- **具体要求**：
  1. 监听 `selectionchange`：当选区锚点或焦点落在对话列表内时，将该首尾两个回合的 `index` **钉入（pin）虚拟列表的必渲染集合**，无论滚出多远都不卸载首尾 DOM，防止浏览器丢弃选区。
  2. 拦截 `copy` 事件：若首尾之间的所有回合均在 DOM 中，放行浏览器原生富文本复制；若有中间回合处于虚拟卸载态，首尾回合读取实际选中 `Range` 文本，中间回合从消息模型提取纯文本按 `\n\n` 拼接写入 `clipboardData`。
  3. 当最近一次指针按下发生在对话历史区（且当前焦点不在 `input`/`textarea`/`[contenteditable]` 内）时，按 `⌘A` / `Ctrl+A` 自动将第 0 回合与最后回合钉入 DOM 并选中整段对话。

---

## 3. 统一验收门禁（每个 Phase 交付前必须全部跑通）

执行 AI 在每个 Phase 结束时必须依次运行以下命令并贴出真实通过结果，任何一项失败不得进入下一阶段：

```sh
# 1. 核心纯逻辑与边界回归测试（含本阶段新增的 *.test.mjs）
npm test

# 2. 插件打包与光学主题变量契约测试（验证未破坏主题 CSS 变量）
npm run test:plugins

# 3. 全量 TypeScript 类型检查与生产构建
npm run build
```

此外需逐项自检：
- Light / Dark 默认主题及 `optics-theme` 插件预设切换无破损、无刺眼撞色。
- `.workspace.mode-agent` 与 `.workspace.mode-ide` 两种布局切换、拖拽调宽、折叠展开均流畅无溢出。
- `@media (prefers-reduced-motion: reduce)` 开启时无多余位移动画。

---

## 4. 投喂给其他 AI 的标准启动指令（可直接复制）

> 请先完整阅读 `docs/WORKBENCH-UI-UPGRADE-PLAN.md` 与 `docs/DESKTOP-UX-PLAN.md`。
> 严格遵守方案第 0 节的 SolidJS 原生约束与三条兼容红线（绝不引入 React 代码，绝不直接 import `reference/` 目录，绝不破坏 `optics-theme` 插件 CSS 变量与 `mode-agent` / `mode-ide` 双模式）。
> 现在请只执行 **Phase 1（任务 1.1 至 1.5）**：修改前先阅读对应目标源码与 `reference/oh-my-data-agent/web/src` 下的参考文件，完成后补齐 `src/lib/followDrag.test.mjs`，并运行 `npm test`、`npm run test:plugins`、`npm run build` 给出完整验证结果，验收通过后停下等待我确认再进入 Phase 2。
