# Optics 主题与壁纸 (`com.antigravity.optics`)

基于 **Plugin API 4** 的高质感外观与壁纸独立插件，零外部运行时依赖、零宿主专属代码耦合。

## 功能特性

- **5 套精选明暗双模主题预设**（自动响应宿主浅色/深色切换）：
  - `default`（系统默认 — 清除全部自定义令牌，零覆写）
  - `aurora-glass`（极光毛玻璃 — 半透明磨砂表面、青紫极光氛围与毛玻璃模糊）
  - `warm-atelier`（暖纸工坊 — 象牙纸感 / 浓缩咖啡暖色调与琥珀点缀）
  - `midnight-ocean`（深海微光 — 沉静蓝靛编码视野）
  - `cyber-minimal`（极简霓虹 — 高对比碳黑基底与锐利翡翠光束）
- **壁纸引擎（`wallpaper` 插槽）**：
  - 内置 5 种矢量/CSS 环境壁纸：`none`、`aurora-mesh`、`orbital-rings`、`topographic-grid`、`warm-grain`。
  - 支持本地自定义图片上传（自动缩放与体积校验，通过 `storage.plugin` 持久化至插件私有 KV 存储，不污染 `settings.json`）。
- **光学与排版控制（自定义 `settings.panel`）**：
  - 表面不透明度（45%–100%）、毛玻璃模糊强度（0–24px）、壁纸不透明度（0–100%）、代码字体连字开关、动效级别（`full` / `reduced`，减弱时自动暂停壁纸动效）以及一键「恢复默认」。
- **干净退出**：停用或卸载时立即释放主题令牌句柄、移除壁纸与注入样式，瞬间恢复宿主原生外观。

## 开发挂载、测试与打包

```bash
# 运行独立单测（含 tokens.css 令牌校验与打包验证）
node --test plugins/optics-theme/test/optics.test.mjs

# 打包生成 optics-theme.agplugin（标准 ZIP 包，可在 设置 → 桌面插件 中导入安装）
node plugins/optics-theme/scripts/pack.mjs
```

也可以在 Antigravity Desktop 的 **设置 → 桌面插件 → 本地开发挂载** 中直接填入本目录路径进行热开发测试。
