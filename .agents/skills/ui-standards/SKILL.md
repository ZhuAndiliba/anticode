---
name: ui-standards
description: >-
  在 AntiCode（antigravity-desktop，Tauri 2 + SolidJS 1.9 + Rust）中新增或修改任何界面、
  样式、弹窗、面板、设置页、侧边栏或 Plugin API 4 插件 UI 时，统一遵守全局尺寸标尺、
  色彩与圆角 Token、公共 .ag-* 视觉原语、src/components/ui/ 组件库及防反弹门禁。
  也用于审查 UI 改动是否偏离规范或破坏主题与双模式兼容。
---

# AntiCode 全局 UI 统一规范与防反弹指南

唯一事实来源：`src/styles/tokens.css`（设计令牌）、`src/styles/primitives.css`（公共 `.ag-*` 原语）、`src/components/ui/`（SolidJS 1.9 封装）与 `scripts/check-ui-tokens.mjs`（自动化护栏）。

核心原则：**先查标尺与原语，再写业务样式；禁止发明一次性像素值。**

## 1. 唯一标尺表

### 1.1 字号标尺（禁止小数 px，禁止新增硬编码 px）

| Token | 尺寸 | 典型用途 |
|---|---:|---|
| `--text-xs` | `11px` | 辅助元信息、徽章、角标、时间戳（中文最小可读底线；`--text-2xs` 仅作既有兼容别名，新代码统一用 `--text-xs`） |
| `--text-sm` | `12px` | 紧凑控件、按钮、菜单项、工具栏、侧栏树节点 |
| `--text-base` | `13px` | 界面正文、表单输入、设置说明 |
| `--text-md` | `14px` | 小节标题、卡片标题、时间线步骤标题 |
| `--text-lg` | `16px` | 弹窗标题、面板主标题 |
| `--text-xl` | `20px` | 页面级标题 |
| `--text-2xl` | `24px` | 空态/引导主标题 |
| `--chat-font-size` / `--chat-line-height` | `15px` / `1.7` | 对话正文阅读（专用阅读变量） |
| `--code-font-size` / `--code-line-height` | `13px` / `1.5` | 等宽代码与终端片段 |

> 严禁在 CSS 中写 `10.5px`、`11.5px`、`12.5px` 等小数像素字号，也不要硬编码 `11px` / `12px` / `13px` 等裸 px。

### 1.2 控件高度与间距（4px 基准网格）

| 类别 | Token | 值 | 适用场景 |
|---|---|---:|---|
| 控件高度 | `--control-h-sm` | `24px` | 紧凑工具栏按钮、小尺寸输入、行内操作 |
| 控件高度 | `--control-h-md` | `28px` | 默认按钮、图标按钮、常规表单输入框 |
| 控件高度 | `--control-h-lg` | `34px` | 主操作按钮、弹窗底部按钮、大尺寸输入 |
| 顶栏高度 | `--topbar-h` | `44px` | 顶部标题栏 / 窗口拖拽栏 |
| 间距阶梯 | `--space-0-5` / `1` / `1-5` / `2` / `3` / `4` / `5` / `6` | `2 / 4 / 6 / 8 / 12 / 16 / 20 / 24px` | 外边距、内边距、flex/grid `gap`（优先 `4px` 倍数，`2px`/`6px` 仅用于紧凑微调） |

### 1.3 图标 4 档标尺（`lucide-solid`）

TSX 中优先从 `src/components/ui` 引入 `ICON_SIZE`，禁止 `10, 11, 13, 15, 17, 18, 19, 22, 25` 等零碎数字：

| 档位 | CSS Token | TS 常量 | 像素 | 典型用途 |
|---|---|---|---:|---|
| 超小 | `--icon-xs` | `ICON_SIZE.xs` | `12` | 折叠箭头、徽章内图标、极紧凑辅助指示 |
| 小（默认） | `--icon-sm` | `ICON_SIZE.sm` | `14` | 工具栏图标、菜单项、树节点、按钮内图标 |
| 中 | `--icon-md` | `ICON_SIZE.md` | `16` | 顶栏图标、主操作按钮、弹窗头部图标 |
| 大 | `--icon-lg` | `ICON_SIZE.lg` | `20` | 空态图标、大入口卡片图标 |

### 1.4 圆角语义绑定（禁止 `3px` / `5px` / `7px` / `10px` 等非标值）

仅允许 `0`、`50%` 或下列 Token：

| Token | 尺寸 | 语义绑定 |
|---|---:|---|
| `--radius-xs` | `4px` | 紧凑内嵌元素、小徽章、快捷键标签、微高亮块 |
| `--radius-sm` | `6px` | 按钮（`sm`/`md`）、输入框、菜单项、树节点 |
| `--radius-md` | `8px` | 大按钮（`lg`）、弹出菜单、次级面板、代码块 |
| `--radius-lg` | `12px` | 卡片、弹窗主体、用户消息气泡、表单区块 |
| `--radius-xl` | `14px` | 大型浮层、扩展面板、复合容器 |
| `--radius-pill` | `999px` | 胶囊（`.ag-pill`）、状态指示条、进度条 |

### 1.5 色彩、主按钮与动效语义

- **中性灰阶表面**：画布 `--bg-canvas`、侧栏 `--bg-rail`、卡片 `--bg-surface`、浮层 `--bg-elevated`、次级块 `--bg-subtle`、工具展开块 `--tool-panel-bg`；边框按轻重依次用 `--border-subtle` / `--border-default` / `--border-strong`。
- **黑白主按钮体系**：常规主操作按钮（发送、确认、空态主按钮）使用 `--btn-primary-bg` / `--btn-primary-hover` / `--btn-primary-fg`（即 `.ag-btn--primary`）；**将 `--accent` 留给焦点环、活跃状态指示、进度条与链接**，不把全屏按钮涂成大面积品牌蓝。
- **流光与动效**：运行态文字流光用 `--shimmer-lo` / `--shimmer-hi` 与 `@keyframes ag-text-shimmer`；面板帘幕过渡用 `--ease-pane`（`cubic-bezier(0.22, 1, 0.36, 1)`）与 `--dur-fast`（`120ms`）/ `--dur-base`（`180ms`）/ `--dur-slow`（`260ms`）。键盘焦点统一使用 `--focus-outline` 或 `--focus-ring`。

---

## 2. 公共 `.ag-*` 原语与 `src/components/ui/` 选用指南

宿主组件优先直接复用 `src/components/ui`（底层输出 `.ag-*` 类，自动兼容 Light/Dark、`optics-theme` 覆写、低动效与 `:focus-visible`）：

| 需求 | SolidJS 组件（`src/components/ui`） | 对应公共 CSS 原语（`src/styles/primitives.css`） | 关键变体 / 说明 |
|---|---|---|---|
| 常规按钮 | `Button` | `.ag-btn` | `size`: `sm \| md \| lg`；`variant`: `primary \| secondary \| ghost \| danger`；支持 `block` / `loading` / `active` |
| 纯图标按钮 | `IconButton` | `.ag-icon-btn` | `size`: `sm \| md \| lg`；`variant`: `ghost \| secondary \| primary \| danger`；必须传 `aria-label` |
| 单行/多行输入 | `Input`, `TextArea`, `Field` | `.ag-input`, `.ag-textarea`, `.ag-field` | `Input` 支持 `sm \| md \| lg` 与 `invalid`；`Field` 统一承载 `.ag-field-label` / `.ag-field-hint` / `.ag-field-error` |
| 徽章与胶囊 | `Badge`, `Pill` | `.ag-badge`, `.ag-pill` | `tone`: `muted \| accent \| success \| warn \| danger` |
| 卡片与分组 | `Card`, `Section` | `.ag-card`, `.ag-section` | `Card` 支持 `default \| subtle \| elevated \| interactive`；`Section` 含标题、副标题与右侧操作位 |
| 面板顶栏与空态 | `PanelHeader`, `EmptyState` | `.ag-panel-header`, `.ag-empty-state` | `PanelHeader` 支持 `compact`；`EmptyState` 统一图标、标题、说明与主操作按钮排版 |
| 弹窗外壳 | `ModalShell` | `.ag-modal-backdrop`, `.ag-modal` | `size`: `sm \| md \| lg \| xl`；内置 `Portal` 与 `src/lib/overlayFocus.ts`（焦点捕获、Tab 陷阱、Esc 关闭、关闭后焦点还原） |
| 进度条 | — | `.ag-progress-track`, `.ag-progress-fill` | 已在 `tokens.css` 定义，支持 `.indeterminate` |

> 不要在业务组件 CSS 里再造 `.my-btn`、`.my-card`、`.my-modal-backdrop` 去重复定义高度、圆角、边框和焦点态；业务 CSS 只写布局排版和该功能独有的视觉细节。

---

## 3. Plugin API 4 插件编写 UI 的约定

桌面端插件（`sidebar.section`、`settings.panel`、`composer.status`、`wallpaper`）采用框架无关的纯 DOM 渲染：

1. **直接消费宿主 Token 与 `.ag-*` 类**：按钮用 `.ag-btn .ag-btn--sm .ag-btn--secondary`（或 `--primary` / `--ghost`），表单用 `.ag-input` / `.ag-field`，卡片用 `.ag-card`，状态标签用 `.ag-pill` / `.ag-badge`。不要在插件内手写私有按钮高度、硬编码色值或自造一套字体/圆角阶梯。
2. **零硬编码明暗色值**：所有背景、文字、边框必须读 `var(--bg-*)`、`var(--text-*)`、`var(--border-*)`、`var(--accent)` 等公开变量，确保切换 Light/Dark 与 `optics-theme` 预设时零割裂。
3. **只读公开插槽与样式契约**：主题插件只能通过 `ALLOWED_THEME_TOKENS`（`src/theme.ts`）覆写变量，壁纸只能挂载 `.ag-wallpaper-slot`；宿主为每个插件挂载点提供独立 `createRoot` + `<ErrorBoundary>` 隔离，插件 unmount 时须释放自身监听与定时器。
4. **可替换边界**：宿主样式和组件库不得出现按具体插件 ID 分支的样式 hack（参见 `plugin-first` 技能）。

---

## 4. 必须严守的架构约束与三条兼容红线

摘自 `docs/WORKBENCH-UI-UPGRADE-PLAN.md` 第 0 节，任何 UI 改动均不可违背：

1. **SolidJS 1.9 原生硬约束**：
   - 仅使用 `createSignal`、`createMemo`、`createEffect`、`onMount`、`onCleanup`、`Show`、`For`、`Index`、`Switch`/`Match`、`Portal`、`class`、`classList`。
   - **严禁**出现 `useState`、`useEffect`、`useRef`、`flushSync`、`className`；**严禁** `import` `reference/` 目录下任何文件。
   - 纯算法/状态逻辑拆入 `src/lib/<name>.ts` 并配套 `src/lib/<name>.test.mjs`（`node:test` + `node:assert/strict`）；文案走 `src/locales/zh-CN.ts` / `src/i18n/`。
2. **红线一（主题插件 CSS 变量契约）**：
   - **严禁删除或重命名** `src/styles/tokens.css` 中的任何既有变量（尤其 `optics-theme` 依赖的 `--bg-*`、`--border-*`、`--text-*`、`--accent*`、`--radius-*`、`--surface-alpha`、`--backdrop-blur`、`--user-bubble-*`、`--ambient-gradient`、`--composer-beam`、`--code-ligatures`）。新增派生变量优先基于既有语义变量或 `color-mix` 推导。
3. **红线二（双工作区模式与多平台窗口兼容）**：
   - 所有布局与动效必须同时兼容 `.workspace.mode-agent`（左对话 + 右工作台）与 `.workspace.mode-ide`（左/中 IDE + 右停靠对话），并保持 `:root[data-platform="macos"]` 顶部红绿灯安全区与窗口拖拽区不被遮挡。
   - 尊重 `@media (prefers-reduced-motion: reduce)` 与 `[data-motion-level="reduced"]`。
4. **红线三（既有核心功能零退化）**：
   - 不重写 `src/components/ChatComposer.tsx` 的可编辑 DOM 内核。
   - 保持阅读锚点（`readingPosition.ts`）、查找（`ChatFindBar`）、小地图（`ChatMinimap`）、划词引用（`SelectionQuoteBar`）、侧聊（`BtwSideChat`）、Monaco、xterm、Git、3D Swarm、SSH/远程工作区全部正常可用。

---

## 5. 改动 UI 后的强制验收门禁

每次修改前端组件、CSS 或插件 UI 后，按顺序跑通以下命令（macOS 下若 PATH 缺 Homebrew Node，先 `export PATH="/opt/homebrew/bin:$PATH"`）：

```sh
# 1. UI 规范防反弹检查（增量基线模式：新增或超出基线的违规立即失败）
npm run lint:ui

# 2. 插件打包与 optics-theme 变量契约测试
npm run test:plugins

# 3. 核心纯逻辑单测（涉及 src/lib/ 或交互逻辑时必跑）
npm test

# 4. 全量 TypeScript 类型检查与生产构建
npm run build
```

### 基线使用约定（`scripts/ui-tokens-baseline.json`）

- **只降不升**：新增文件必须零违规；既有文件不得超过基线计数，**禁止为了过审而上调基线**。
- **主动收紧**：当你顺手清理了老文件中的硬编码字号、圆角或非标图标尺寸，看到 `[lint:ui]` 提示低于基线时，运行：
  ```sh
  node scripts/check-ui-tokens.mjs --update-baseline
  ```
  把下降后的新基线一并提交，防止后续反弹。
- **全量巡检**：想查看全部存量老账或按文件排名时，运行：
  ```sh
  node scripts/check-ui-tokens.mjs --summary
  node scripts/check-ui-tokens.mjs --strict
  ```
