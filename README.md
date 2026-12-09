# DSH CodeGraph

在 DeepSeek Harness 会话中宣布当前项目可用的 CodeGraph 索引，在没有索引的项目里把 `mcp__codegraph__codegraph_explore` 从工具列表移除，并弹窗询问是否为该项目创建索引。插件不注册 MCP，只在你确认后运行一次 `codegraph init`，并在每轮对话结束后于后台对已知索引执行 `codegraph sync`。

## 兼容性

已验证：DSH 0.2.2-rc.5。Desktop 实测：安装后经 HMR 自动挂载，Config 架构与默认值正确；无索引项目的会话中 `mcp__codegraph__codegraph_explore` 已从该会话 agent 的工具列表移除，系统提示不再含 `MCP server: codegraph` 段落；浮窗与触发器两条 Client entry 已在运行中的页面注册。同版本隔离 web Host 中实测了完整流程：新会话弹出浮窗（10 秒自动关闭），点“是”后 `codegraph init` 成功、`.gitignore` 追加 `.codegraph` 并单文件提交、随后 Host 恢复工具与公告，页面再询问时得到“已有索引”、不再弹出，“否，不再提醒”在刷新后保持安静。源码与自动化检查：类型检查、单元测试、隔离重建与打包检查。后台同步同样在该隔离 web Host 中实测：一轮对话结束约 2 秒后，一个落后一个文件的索引被同步到最新；`codegraph sync` 与一个打开着该项目、持有 `writer.pid` 的 CodeGraph daemon 并存时照常成功。同步结果的呈现也在那里实测：同步失败的一轮在触发它的会话的任务列表里留下一条失败记录，展开能看到 CLI 的报错；索引被更新的一轮留下一条已完成记录；全部已最新的一轮不留记录；相同的失败不重复留；留下记录也不会唤醒 agent，那一轮结束后会话的 turn 数不变。范围也在那里实测：在别的工作区结束的两轮没有碰这个项目的索引，在项目里的会话结束一轮后它才被同步。尚未在 Desktop 实测：浮窗的视觉呈现、有索引项目中的公告注入、压缩后的重新注入、目录变化触发的实时更新，以及后台同步。需要 Node.js 22 或更高版本（Desktop 自带 runtime 为 24）。工具名或会话目录事件在 0.2.3 中有变化，`engines.dsh` 限定 `>=0.2.2-rc.5 <0.2.3`。

## 行为

每个模型 step 之前，插件扫描会话的工作目录：根目录有索引记为 `./`，每个**直接**子目录有索引记为 `name/`（按名称排序；不发现更深层嵌套的索引）。

有无索引按 CodeGraph 自己判断是否已初始化的前两步来定：数据目录存在且是目录，并且其中有 `codegraph.db`。数据目录默认叫 `.codegraph`，`CODEGRAPH_DIR` 可以给它改名（只接受单纯的目录名，其余取值按 CodeGraph 的做法忽略）；在 WSL 里位于 Windows 盘上的项目（`/mnt/c/`…）沿用 CodeGraph 的隔离规则，取 `.codegraph-wsl`，没有它且 `.codegraph/codegraph.db` 已存在时取 `.codegraph`。只有目录没有数据库不算有索引，例如只带着 `.codegraph/.gitignore` 的检出；数据库里有没有表不检查。

扫描结果与模型当前可见的历史比较，仅在下列文本尚未可见时注入一条上下文：

```text
CodeGraph indexes: ./, backend/, frontend/
```

因此新会话、上下文压缩之后、以及索引集合发生变化时各注入一次；未变化的公告不会重复。从未有索引的会话不注入任何内容；索引中途全部消失时注入一条撤回公告。

没有索引时，通过 `tools.restrict` 从该会话每个 agent（含子代理）的工具列表移除 `mcp__codegraph__codegraph_explore`，并在系统提示组装时去掉两处由宿主全局注册的内容：该服务器的 `### MCP server: codegraph` 说明段落，以及 `## MCP resource servers` 列表里的 `"codegraph"` 条目（否则模型仍会读到"服务可用"）。限制在 agent 创建时、工具注册表变化时以及项目目录变化时应用；对话里残留的旧调用会被拒绝并得到明确原因。

目录变化通过宿主的 `ctx.fs.watch` 被动感知：本地后端基于 chokidar（macOS FSEvents、Linux inotify），不轮询。它只观察一个目录的直接子项且回调不携带变更详情，所以每个项目使用"根目录 + 每个直接子目录"各一个观察器，收到通知后重新扫描（一次目录列举加每个子目录一次 stat）。数据目录出现或消失会立即更新工具可见性；数据库在目录里晚些出现（`codegraph init` 进行中）则在下一个 step 生效。公告文本在下一个 step 重新计算。设置 `watch: false` 可关闭观察，此时变化在新 agent 创建时应用。

### 后台同步

CodeGraph 只在它自己的某个进程打开着项目时才同步索引（被 `codegraph_explore` 以 `projectPath` 访问过的 MCP 会话，或 daemon）；没人打开的项目，上一轮留下的改动要等到下次访问才被追平。因此任何 agent（含子代理）一轮对话结束（`agent/status` 进入 `idle`）后，插件在后台执行一次：

- 范围：这一轮结束的那个会话的项目，也就是会话公告里列出的那些索引——根目录与**直接**子目录里有索引的各算一个。别的项目不在范围内，哪怕它是登记的工作区；在项目之外（例如没有索引的默认工作区）结束的一轮什么都不做。同一窗口里几个会话各结束一轮时，它们的项目各同步一次。目录读不出来（例如未挂载的卷）时跳过。
- 时机：结束后先等 2 秒静默窗口，窗口内陆续结束的各轮合并成一次；执行期间又有轮次结束，则在本次结束后补做一次。任何时刻只有一个 `codegraph sync` 在跑。
- 执行：对每个索引目录顺序运行 `codegraph sync <目录>`（经宿主的 subprocess 服务，`cwd` 为该目录），不占用 agent 的 step。单个 sync 超过 10 分钟会被终止并记录；插件被停用或 Host 退出时在跑的 sync 一并终止。
- 与 MCP 的关系：CLI 只使用 CodeGraph 写入期间的短锁 `.codegraph/codegraph.lock`，与正在使用该项目的 MCP 进程不冲突；该项目若已有 watcher 在维护，结果就是"已是最新"。
- 结果：有索引被更新或同步失败的一轮，在宿主的任务列表里留下一条记录（`codegraph` · `sync indexes`），归到这一轮结束的那个会话名下（子代理结束的归到它的父会话）：会话顶部出现后台任务计数，展开记录能看到每个索引更新了多少文件或为何失败。报告不唤醒 agent，也不往对话里插条目。全部已最新的一轮不留记录；与上次报告相同的失败不重复留。某个索引同步失败（例如另一个 CodeGraph 进程正在重建索引）时，它仍会在下次有会话打开时由 CodeGraph 自己追平；CLI 找不到时记为一条失败，并提示设置 `codegraphCommand`。宿主没有任务列表、或没有可归属的在线会话时，这些只进插件日志。

设置 `syncAfterRound: false` 可关闭。索引已是最新时，每次 sync 的开销只是一个 `codegraph` 进程的启动（本机实测 15 个文件的项目 0.26 秒，1 万 1 千个文件、1 GB 数据库的项目 2.25 秒，峰值内存 115–250 MB）。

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
| `codegraphCommand` | `codegraph` | 创建并同步索引的 CodeGraph CLI；Harness 进程找不到时填绝对路径 |
| `syncAfterRound` | `true` | 一轮对话结束后在后台对所有已知索引目录执行 `codegraph sync` |

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build:runtime
pnpm check
```

`src/` 是编辑源，`lib/` 由构建生成并随包交付：`lib/index.js` 是 Host 端 ESM，`lib/client.js` 是按 DSH 0.2.2 协议注册到 `window.__ModuleLoader__.load` 的浏览器包（React 来自页面模块表）。安装和运行不需要开发依赖或相邻的 DSH 源码仓库。

## 已知限制

- 只发现根目录与直接子目录的索引，与公告格式一致。
- 是否初始化只看数据目录和 `codegraph.db` 在不在，不像 CodeGraph 那样检查数据库里有 `nodes` 表；空的或坏的数据库也算有索引，留给 `codegraph_explore` 自己报错。
- 创建索引时写进 `.gitignore` 的始终是 `.codegraph`；设置了 `CODEGRAPH_DIR` 时忽略规则需要自己处理。
- 不支持 watch 的文件系统后端（例如 ssh）会记录一次警告，索引变化改为在会话的下一个 step 或新 agent 时应用。
- 工具移除按 agent 作用域进行，不同项目目录的会话互不影响。
- 资源服务器列表的改写依赖 rc.5 `dsh-mcp-resources` 的段落文本格式；模板不匹配时原样保留，只会失去隐藏，不影响提示内容。
- "否，不再提醒"只记在当前浏览器/WebView 的 localStorage 中，按项目目录区分，不随 Profile 同步。
- 创建索引时 `.gitignore` 的提交只包含这一个文件；Git 未配置身份、文件本身被忽略等情况下索引仍会创建，浮窗会说明提交失败或跳过的原因。不是 Git 工作区时只更新 `.gitignore`，不提交。
- 创建索引在 Host 端执行期间若页面断开，宿主会中止它；索引目录可能只写入了一部分，再次执行即可。
- 两个路由依赖宿主的 web 服务器与 connection 服务；没有它们的组合（例如 headless）里不会弹出浮窗，公告与工具隐藏照常工作。
- 在同一个空白会话页上不离开、直接再点"新会话"，宿主复用该会话且页面没有变化，不会重新询问；切到别的会话再回来则会。
- 后台同步只覆盖触发它的会话所在的项目；别的项目里改过的文件，要等下次有会话在那个项目里结束一轮才追平。子代理的项目按它自己的工作目录算，通常与父会话相同。
- 是否更新了索引是从 CLI 输出（`Synced N changed files` / `Already up to date`）读出的；CLI 输出格式变化时同步照常执行，只是这样的更新不再被报告。
- 同步的结果与失败靠宿主的任务列表呈现（`jobs` 服务，rc.5 的 Desktop 与 web 组合都提供）；没有它的组合里只有插件日志，而 Desktop 的界面不显示插件日志。报告只出现在归属会话顶部的后台任务列表里，不在对话里占一行。
- 一轮结束指 agent 进入空闲；Host 退出时被直接销毁、没有经过空闲状态的 agent 不会触发同步。
