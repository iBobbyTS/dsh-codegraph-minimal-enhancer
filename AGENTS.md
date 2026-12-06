# dsh-codegraph

按[统一开发与交付规范](../docs/plugin-development.md)维护。Host 端插件：按会话工作目录扫描 `.codegraph`，在 `agent/pre-step` 注入索引公告；无索引项目中用 `tools.restrict` 隐藏 codegraph_explore，并在 `system-prompt/assemble` 中去掉该服务器的 `mcp:<server>` 说明段落、从 `mcp-resource-servers` 列表里移除它。通过 `ctx.fs.watch` 被动感知目录变化，不轮询。不注册 MCP、不修改 CodeGraph 索引、没有 Client 端。DSH 兼容基线和安装步骤见 [README](README.md)。
