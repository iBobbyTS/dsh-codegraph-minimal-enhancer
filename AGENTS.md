# dsh-codegraph

按[统一开发与交付规范](../docs/plugin-development.md)维护。Host 端插件：按会话工作目录扫描 `.codegraph`，在 `agent/pre-step` 注入索引公告，并用 `tools.restrict` 在无索引项目中隐藏 codegraph_explore；通过 `ctx.fs.watch` 被动感知目录变化，不轮询。不注册 MCP、不修改 CodeGraph 索引、没有 Client 端。DSH 兼容基线和安装步骤见 [README](README.md)。
