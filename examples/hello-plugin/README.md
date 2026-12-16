# Hello Example Plugin (`com.antigravity.hello-example`)

Minimal reference and fault-injection plugin built against **Plugin API 4** with zero external runtime dependencies.

## What It Demonstrates

- **Manifest self-description (`plugin.json`)**: declares `apiVersion: 4`, permissions (`storage.plugin`, `hosts.list`), slot contribution (`composer.status`), workspace view (`hello-view`), and JSON Schema settings (`greeting`, `simulateCrash`).
- **Composer status pill (`composer.status`)**: renders a compact pill showing the configured greeting and current host count; clicking opens the plugin's workspace view.
- **Workspace view (`hello-view`)**: displays plugin metadata, sanitized hosts via `ctx.bridge.call("hosts.list")`, and a persisted counter via `ctx.bridge.call("storage.plugin")`.
- **Fault injection (`simulateCrash`)**: when enabled in plugin settings, `composer.status` intentionally throws `new Error("Simulated plugin crash for ErrorBoundary verification")` during mount so you can verify host `createRoot` + `<ErrorBoundary>` isolation, retry, and disable flows.

## How to Dev-Mount & Test

1. Open Antigravity Desktop → **设置 (Settings)** → **桌面插件 (Plugins)**.
2. In **本地开发挂载 (Dev Mount)**, enter the absolute path to this directory:
   ```text
   /path/to/antigravity-desktop/examples/hello-plugin
   ```
3. Confirm the plugin appears with status **已启用 (Enabled)** and a clickable greeting pill appears in the composer status bar.
4. Click the pill to open **Hello Example** view, verify the hosts list loads, and increment/decrement the counter (it persists across reloads via `storage.plugin`).
5. **Verify ErrorBoundary isolation**:
   - In **设置 → 桌面插件 → Hello Example**, enable **Simulate Composer Slot Crash** (`simulateCrash = true`) and reload/re-mount the slot.
   - Verify only the plugin slot shows an isolated error fallback with plugin ID, error message, **重试**, and **停用插件** actions while the rest of the desktop app keeps working.
6. Run the standalone unit test locally:
   ```bash
   node --check examples/hello-plugin/dist/index.mjs
   node --test examples/hello-plugin/test/hello.test.mjs
   ```
