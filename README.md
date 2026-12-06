# DSH CodeGraph

在 DeepSeek Harness 会话中宣布当前项目可用的 CodeGraph 索引，在没有索引的项目里把 `mcp__codegraph__codegraph_explore` 从工具列表移除，并弹窗询问是否为该项目创建索引。插件不注册 MCP，只在你确认后运行一次 `codegraph init`。

## 兼容性

已验证：DSH 0.2.2-rc.5。Desktop 实测：安装后经 HMR 自动挂载，Config 架构与默认值正确；无索引项目的会话中 `mcp__codegraph__codegraph_explore` 已从该会话 agent 的工具列表移除，系统提示不再含 `MCP server: codegraph` 段落；浮窗与触发器两条 Client entry 已在运行中的页面注册。同版本隔离 web Host 中实测了完整流程：新会话弹出浮窗（10 秒自动关闭），点“是”后 `codegraph init` 成功、`.gitignore` 追加 `.codegraph` 并单文件提交、随后 Host 恢复工具与公告，页面再询问时得到“已有索引”、不再弹出，“否，不再提醒”在刷新后保持安静。源码与自动化检查：类型检查、单元测试、隔离重建与打包检查。尚未在 Desktop 实测：浮窗的视觉呈现、有索引项目中的公告注入、压缩后的重新注入，以及目录变化触发的实时更新。需要 Node.js 22 或更高版本（Desktop 自带 runtime 为 24）。工具名或会话目录事件在 0.2.3 中有变化，`engines.dsh` 限定 `>=0.2.2-rc.5 <0.2.3`。

## 行为

每个模型 step 之前，插件扫描会话的工作目录：根目录下的 `.codegraph` 记为 `./`，每个**直接**子目录下的 `.codegraph` 记为 `name/`（按名称排序；不发现更深层嵌套的索引）。扫描结果与模型当前可见的历史比较，仅在下列文本尚未可见时注入一条上下文：

```text
CodeGraph indexes: ./, backend/, frontend/
```

因此新会话、上下文压缩之后、以及索引集合发生变化时各注入一次；未变化的公告不会重复。从未有索引的会话不注入任何内容；索引中途全部消失时注入一条撤回公告。

没有索引时，通过 `tools.restrict` 从该会话每个 agent（含子代理）的工具列表移除 `mcp__codegraph__codegraph_explore`，并在系统提示组装时去掉两处由宿主全局注册的内容：该服务器的 `### MCP server: codegraph` 说明段落，以及 `## MCP resource servers` 列表里的 `"codegraph"` 条目（否则模型仍会读到"服务可用"）。限制在 agent 创建时、工具注册表变化时以及项目目录变化时应用；对话里残留的旧调用会被拒绝并得到明确原因。

目录变化通过宿主的 `ctx.fs.watch` 被动感知：本地后端基于 chokidar（macOS FSEvents、Linux inotify），不轮询。它只观察一个目录的直接子项且回调不携带变更详情，所以每个项目使用"根目录 + 每个直接子目录"各一个观察器，收到通知后重新扫描（一次目录列举加每个子目录一次 stat）。`.codegraph` 出现或消失会立即更新工具可见性，公告文本在下一个 step 重新计算。设置 `watch: false` 可关闭观察，此时变化在新 agent 创建时应用。

### 创建索引

没有索引的项目里，Web 端每次进入这类项目的新会话页（空白会话，"新会话"按钮复用的就是它）时先向 Host 询问该项目是否已有索引，没有则在窗口顶部弹出一个 10 秒后自动关闭的浮窗，询问是否在项目根目录创建索引，不打断 agent 运行。已经开始对话的会话每次打开页面只问一次。询问和创建走本插件在宿主 web 服务器上注册的两个路由（`GET /dsh-codegraph/status`、`POST /dsh-codegraph/init`），与页面其它宿主调用一样经过 connection 的 Host/Origin 校验和登录凭证；插件不注册任何斜杠命令或工具。

- **是**：执行 `codegraph init --yes <项目目录>`；成功后把 `.codegraph` 加入项目根目录的 `.gitignore`（文件不存在则创建，已包含则不改动），并在 Git 工作区内只提交这一个文件（`chore: ignore .codegraph`）；随后重新扫描——该项目的所有会话恢复 `codegraph_explore` 工具与说明段落，下一个 step 注入 `CodeGraph indexes: ./`。整个过程不经过模型，浮窗显示结果。
- **否**：关闭浮窗；下次再点"新会话"（或回到那个空白会话）时再问。
- **否，不再提醒**：按项目目录记在当前浏览器的 localStorage 中，之后该项目的会话不再询问。
- 10 秒内未操作视同"否"；键盘焦点进入浮窗时计时暂停。

浮窗文本随界面语言切换（中/英）；失败原因由 Host 生成，为英文。`codegraph` 需要能被 Harness 进程找到：从 Dock/Finder 启动的 Desktop 往往没有用户 shell 的 PATH，插件会在默认 PATH 之外再尝试 `~/.local/bin`、`~/.cargo/bin`、`~/go/bin`、`/opt/homebrew/bin`、`/usr/local/bin`；仍找不到时，在插件配置里把 `codegraphCommand` 设为可执行文件的绝对路径。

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
| `codegraphCommand` | `codegraph` | 创建索引的 CodeGraph CLI；Harness 进程找不到时填绝对路径 |

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build:runtime
pnpm check
```

`src/` 是编辑源，`lib/` 由构建生成并随包交付：`lib/index.js` 是 Host 端 ESM，`lib/client.js` 是按 DSH 0.2.2 协议注册到 `window.__ModuleLoader__.load` 的浏览器包（React 来自页面模块表）。安装和运行不需要开发依赖或相邻的 DSH 源码仓库。

## 已知限制

- 只发现根目录与直接子目录的 `.codegraph`，与公告格式一致。
- 不支持 watch 的文件系统后端（例如 ssh）会记录一次警告，索引变化改为在会话的下一个 step 或新 agent 时应用。
- 工具移除按 agent 作用域进行，不同项目目录的会话互不影响。
- 资源服务器列表的改写依赖 rc.5 `dsh-mcp-resources` 的段落文本格式；模板不匹配时原样保留，只会失去隐藏，不影响提示内容。
- "否，不再提醒"只记在当前浏览器/WebView 的 localStorage 中，按项目目录区分，不随 Profile 同步。
- 创建索引时 `.gitignore` 的提交只包含这一个文件；Git 未配置身份、文件本身被忽略等情况下索引仍会创建，浮窗会说明提交失败或跳过的原因。不是 Git 工作区时只更新 `.gitignore`，不提交。
- 创建索引在 Host 端执行期间若页面断开，宿主会中止它；索引目录可能只写入了一部分，再次执行即可。
- 两个路由依赖宿主的 web 服务器与 connection 服务；没有它们的组合（例如 headless）里不会弹出浮窗，公告与工具隐藏照常工作。
- 在同一个空白会话页上不离开、直接再点"新会话"，宿主复用该会话且页面没有变化，不会重新询问；切到别的会话再回来则会。
