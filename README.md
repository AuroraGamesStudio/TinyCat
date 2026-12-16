# TinyCat

TinyMC 专用服务端（网页端直连 + 原版 Java 客户端支持）。

## 目录
- `TinyCat/`：独立 Node 服务端（零依赖处理网页直连协议；原版 Java 端口需要 `minecraft-protocol`、`minecraft-data`、`prismarine-chunk`、`vec3`）。
- `TinyCat-Paper/`：Paper 插件版（在 Paper 服务端内嵌同样的 HTTP 直连协议，和 Paper 插件共享世界）。

## 快速开始（独立版）
```bash
cd TinyCat
npm install minecraft-protocol minecraft-data prismarine-chunk vec3   # 仅原版 Java 端口需要
node server.js            # 单端口 8890 = HTTP + Minecraft Java 复用
```
环境变量：`PORT`（内部 HTTP，默认 8891）、`JAVA_PORT`（内部 Java，默认 25566）、`MUX_PORT`（对外单端口，默认 8890，设 0 关闭复用）、`WORLD_SEED`（默认 20261216）。

网页端（TinyMC）在多人游戏里添加服务器填 `http://主机:端口` 即可直连；原版 Java 客户端连同一个端口（1.8.8–1.21.1 已适配）。

## Paper 插件
```bash
cd TinyCat-Paper
mvn package
# 把 target/tinycat-paper.jar 放进 Paper 的 plugins/，默认 HTTP 端口 8787
```

GPL-3.0
