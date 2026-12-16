# TinyCatPlugin —— 让 Paper 服务器变成 TinyCat 服务端

## 安装
1. 准备一台 Paper 1.20.x / 1.21.x 服务器（Java 17+）。
2. 把 `target/tinycat-paper.jar` 放进 `plugins/`，启动一次服务器。
3. 在 `plugins/TinyCatPlugin/config.yml` 里改端口（默认 `http-port: 8787`），重启。
4. 日志出现 `TinyCat 网页直连已启动: http://0.0.0.0:8787/` 即成功。
5. TinyMC 网页端 → 多人游戏 → 原版 Java 服务器 → 地址栏填 `http://服务器IP:8787` → 查询 → 进入。

## 插件功能
- 插件运行在 Paper 服务器进程内，通过 Bukkit API 读写方块、实体、背包、聊天，
  和别的 Paper 插件（EssentialsX、WorldEdit、领地插件等）共存，共用同一份世界与在线玩家。
- 原版 Java 客户端（任何版本）直接用正常方式连 Paper 的 25565 端口即可。
- 网页端只允许聊天、`/list`、挖/放方块，不能执行 op/stop 等危险指令。
