# DSH CodeGraph

在 DeepSeek Harness 会话中宣布当前项目可用的 CodeGraph 索引，并在没有索引的项目里把 `mcp__codegraph__codegraph_explore` 从工具列表移除。插件只有 Host 端，不注册 MCP，也不修改索引。

## 兼容性

已验证：DSH 0.2.2-rc.5（Desktop 实测：安装后经 HMR 自动挂载，Config 架构与默认值正确；在没有索引的项目会话中，`mcp__codegraph__codegraph_explore` 已从该会话 agent 的工具列表移除，会话日志里重载后的系统提示不再含 `MCP server: codegraph` 段落。源码与自动化检查：类型检查、单元测试、隔离重建与打包检查）。尚未在 Desktop 实测：有索引项目中的公告注入、压缩后的重新注入，以及目录变化触发的实时更新。需要 Node.js 22 或更高版本（Desktop 自带 runtime 为 24）。工具名或会话目录事件在 0.2.3 中有变化，`engines.dsh` 限定 `>=0.2.2-rc.5 <0.2.3`。

## 行为

每个模型 step 之前，插件扫描会话的工作目录：根目录下的 `.codegraph` 记为 `./`，每个**直接**子目录下的 `.codegraph` 记为 `name/`（按名称排序；不发现更深层嵌套的索引）。扫描结果与模型当前可见的历史比较，仅在下列文本尚未可见时注入一条上下文：

```text
CodeGraph indexes: ./, backend/, frontend/
```

因此新会话、上下文压缩之后、以及索引集合发生变化时各注入一次；未变化的公告不会重复。从未有索引的会话不注入任何内容；索引中途全部消失时注入一条撤回公告。

没有索引时，通过 `tools.restrict` 从该会话每个 agent（含子代理）的工具列表移除 `mcp__codegraph__codegraph_explore`，并在系统提示组装时去掉两处由宿主全局注册的内容：该服务器的 `### MCP server: codegraph` 说明段落，以及 `## MCP resource servers` 列表里的 `"codegraph"` 条目（否则模型仍会读到"服务可用"）。限制在 agent 创建时、工具注册表变化时以及项目目录变化时应用；对话里残留的旧调用会被拒绝并得到明确原因。

目录变化通过宿主的 `ctx.fs.watch` 被动感知：本地后端基于 chokidar（macOS FSEvents、Linux inotify），不轮询。它只观察一个目录的直接子项且回调不携带变更详情，所以每个项目使用"根目录 + 每个直接子目录"各一个观察器，收到通知后重新扫描（一次目录列举加每个子目录一次 stat）。`.codegraph` 出现或消失会立即更新工具可见性，公告文本在下一个 step 重新计算。设置 `watch: false` 可关闭观察，此时变化在新 agent 创建时应用。

## 安装

退出 Desktop 应用后，用 Desktop 自带 CLI 安装**已构建**的本地包目录或 `.tgz`：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add /absolute/path/to/dsh-codegraph
```

Desktop 运行中安装的新插件通常由 HMR 直接激活，在 **插件** 列表中可见；若未出现，重启目标 Host。以 `link:` 安装后重新构建 `lib/` 不会自动生效：在 **插件** 列表里把本插件关再开一次（触发 profile 重组）或重启 Host。前提是 MCP 服务器 `codegraph` 提供 `codegraph_explore` 工具；服务器别名不同时，在同一 Profile 的插件配置中设置 `toolName`。

## 配置

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| `toolName` | `mcp__codegraph__codegraph_explore` | 无索引项目里要移除的工具的注册名 |
| `serverName` | `codegraph` | MCP 服务器别名；其 `### MCP server` 说明段落一并移除 |
| `watch` | `true` | 观察项目目录，使索引变化在会话打开期间生效 |

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build:runtime
pnpm check
```

`src/` 是编辑源，`lib/` 由构建生成并随包交付；安装和运行不需要开发依赖或相邻的 DSH 源码仓库。

## 已知限制

- 只发现根目录与直接子目录的 `.codegraph`，与公告格式一致。
- 不支持 watch 的文件系统后端（例如 ssh）会记录一次警告，索引变化改为在会话的下一个 step 或新 agent 时应用。
- 工具移除按 agent 作用域进行，不同项目目录的会话互不影响。
- 资源服务器列表的改写依赖 rc.5 `dsh-mcp-resources` 的段落文本格式；模板不匹配时原样保留，只会失去隐藏，不影响提示内容。
