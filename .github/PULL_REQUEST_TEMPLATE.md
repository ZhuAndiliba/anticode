<!--
感谢向 AntiCode 提交 Pull Request！
- 新功能、行为/界面大改、重构或新增依赖，建议先开 Issue 讨论确认方向后再编码。
- 单个 PR 尽量聚焦一件事，无关的格式化、重命名或顺带修复建议拆分提交。
- PR 标题与提交信息请遵循 Conventional Commits：`type(scope): 简述`（例如 `fix(chat): ...`、`feat(remote): ...`）。
-->

## 关联 Issue

<!-- 例如：Closes #123 或 Refs #123；错别字、文档或小而明确的修复可填“无”。 -->
Closes #

## 改了什么、为什么

<!-- 简明说明本次改动要解决的问题、核心实现思路与必要取舍。 -->

## 变更范围

- [ ] 前端工作台 / SolidJS 界面（`src/`）
- [ ] Rust 后端 / Tauri IPC / 多环境传输（`src-tauri/`）
- [ ] 语言服务器（LS）管理 / RPC 适配
- [ ] 桌面插件 / Plugin API（`packages/plugin-api/`、`plugins/`）
- [ ] 官网 / 文档 / 构建与 CI（`website/`、`docs/`、`.github/`）

## 测试与验证

<!-- 说明你实测过的平台/目标环境（如 macOS 本机 / Windows WSL2 / SSH 远程）及验证步骤；涉及界面改动请附上浅色/暗色或 Agent/IDE 模式截图。 -->

## 提交前检查

- [ ] PR 标题与提交信息符合 `type(scope): 简述` 规范，且本次改动聚焦单一主题
- [ ] 已按变更范围运行并全部通过对应检查（请仅勾选适用的项）：
  - [ ] 前端单元测试与构建：`npm test`、`npm run build`
  - [ ] UI 样式与 Token 防反弹检查：`npm run lint:ui`（未为过审上调基线）
  - [ ] 插件打包与契约测试：`npm run test:plugins`
  - [ ] Rust 后端单元测试：`cargo test --manifest-path src-tauri/Cargo.toml`
- [ ] 若改动界面：已验证兼容浅色 / 暗色主题与 Agent / IDE 双模式，未删除或重命名 `src/styles/tokens.css` 既有主题变量
- [ ] 若新增可选扩展功能：已评估是否应实现为 Plugin API 4 插件，未在宿主代码中写入按具体插件 ID 分支的耦合逻辑
- [ ] 已逐行理解并核验全部改动（含 AI 工具辅助生成的代码），确认未包含密钥、Token、隐私日志或无关变更
