# 蜂巢圣诞皮肤 (`com.antigravity.swarm-christmas`)

为 Antigravity Desktop 的蜂巢协作面板与 3D 蜂群场景提供可热切换的圣诞皮肤（Plugin API 4）。

## 特性

- **双套节日预设**：`雪夜彩灯`（星夜蓝空、弯月、暖金彩灯）与 `暖冬雪昼`（晴空霜雪、清爽松绿）。
- **3D 体素圣诞花园**：覆雪常青松冠、体素圣诞树与发光树顶星、圣诞礼盒堆、小雪人、红白拐杖糖与冬青红果。
- **圣诞蜂巢与蜜蜂换装**：巢顶积雪、冬青花环与蝴蝶结、环绕呼吸彩灯；蜜蜂配圣诞老人帽、驯鹿角（带红鼻）、精灵尖帽与雪人礼帽。
- **传话投递与飘雪**：支持将传话蜂蜜切换为圣诞礼盒或闪光雪球，并可调节飘雪强度与外层面板装饰开关。
- **零侵入可拔除**：仅作用于蜂巢面板，不修改全局主题；停用或卸载后自动恢复原版白天花园。

## 本地挂载与打包

- **开发挂载**：在桌面端「设置 → 插件」中选择「开发目录挂载」，指向本目录 `plugins/swarm-christmas-skin`。
- **打包为 `.agplugin`**：
  ```sh
  npm run plugin:pack -- plugins/swarm-christmas-skin
  ```
- **运行插件测试**：
  ```sh
  node --test plugins/swarm-christmas-skin/test/christmas-skin.test.mjs
  ```
