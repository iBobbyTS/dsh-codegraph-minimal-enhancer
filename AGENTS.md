# dsh-codegraph

按[统一开发与交付规范](../docs/plugin-development.md)维护。Host 端按会话工作目录扫描 `.codegraph`，在 `agent/pre-step` 注入索引公告；无索引项目中用 `tools.restrict` 隐藏 codegraph_explore，在 `system-prompt/assemble` 中去掉该服务器的 `mcp:<server>` 说明段落、从 `mcp-resource-servers` 列表里移除它，并只给该会话注册 `/codegraph-init` 命令（`codegraph init --yes` → `.gitignore` → 单文件提交 → 重新扫描）。Client 端（`src/client.ts`、`src/client-prompt.ts` → `lib/client.js`）以该命令是否出现在会话命令列表中为唯一依据，用 `shell.overlay` 浮窗询问一次，经 `ctx.remote.commands.execute` 执行。通过 `ctx.fs.watch` 被动感知目录变化，不轮询。不注册 MCP，除上述确认流程外不修改 CodeGraph 索引。DSH 兼容基线和安装步骤见 [README](README.md)。
