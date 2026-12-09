import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import Schema from "@deepseek-ai/schemastery";
import { readFileSync } from "node:fs";
// src/codegraph-init.ts
/**
* Creating a CodeGraph index on the user's request.
*
* Host-free at runtime: processes run and the ignore file is reached through
* the small surfaces in {@link InitSurfaces}, so the flow is testable with
* fakes and the Host half only wires `ctx.subprocess` and `ctx.fs` to them.
*
* @module dsh-codegraph/codegraph-init
*/
/** Ignore file that keeps the index directory out of Git. */
const IGNORE_FILE = ".gitignore";
/** Directory a CodeGraph index lives in; the same name as {@link codegraph-indexes#INDEX_DIRECTORY}. */
const IGNORE_ENTRY = ".codegraph";
/** Message of the commit that records an updated ignore file. */
const COMMIT_MESSAGE = "chore: ignore .codegraph";
/** Whether one ignore-file line already ignores the index directory. */
function ignoresIndex(line) {
	const trimmed = line.trim();
	return trimmed === ".codegraph" || trimmed === "/.codegraph" || trimmed === ".codegraph/" || trimmed === "/.codegraph/";
}
/**
* Extend an ignore file so it ignores the index directory.
*
* The entry is appended after the existing rules in the file's own line
* endings; a file that already ignores the directory needs no change.
*
* @param current - current content, or undefined when the file is absent.
* @returns the content to write, or undefined when the file is already sufficient.
*/
function planGitignore(current) {
	const eol = current?.includes("\r\n") === true ? "\r\n" : "\n";
	if (current === void 0) return {
		content: `${IGNORE_ENTRY}${eol}`,
		created: true
	};
	if (current.split(/\r?\n/u).some(ignoresIndex)) return void 0;
	return {
		content: `${current}${current.length === 0 || current.endsWith("\n") ? "" : eol}${IGNORE_ENTRY}${eol}`,
		created: false
	};
}
function tail(text, maxBytes = 2e3) {
	const trimmed = text.trim();
	if (trimmed.length <= maxBytes) return trimmed;
	return `…${trimmed.slice(-maxBytes)}`;
}
function describeExit(outcome) {
	return outcome.exitCode === null ? `signal ${outcome.signal ?? "unknown"}` : `code ${outcome.exitCode}`;
}
/** End a reported reason with a period unless it already has one. */
function sentence(text) {
	return /[.!?]\s*$/u.test(text) ? text : `${text}.`;
}
/** Text shown for the outcome of one command. */
function failure$1(command, outcome) {
	const output = tail(`${outcome.stderr}\n${outcome.stdout}`.trim());
	return output.length === 0 ? `${command} exited with ${describeExit(outcome)}` : `${command} exited with ${describeExit(outcome)}: ${output}`;
}
async function updateIgnore(surfaces) {
	try {
		const plan = planGitignore(await surfaces.readIgnore());
		if (plan === void 0) return { change: "unchanged" };
		await surfaces.writeIgnore(plan.content);
		return { change: plan.created ? "created" : "updated" };
	} catch (error) {
		return {
			change: "failed",
			error: error instanceof Error ? error.message : String(error)
		};
	}
}
async function commitIgnore(run, cwd, signal) {
	const repository = await run([
		"git",
		"rev-parse",
		"--is-inside-work-tree"
	], cwd, signal);
	if (repository.exitCode !== 0 || repository.stdout.trim() !== "true") return {
		kind: "skipped",
		reason: `${cwd} is not inside a Git work tree`
	};
	const add = await run([
		"git",
		"add",
		"--",
		IGNORE_FILE
	], cwd, signal);
	if (add.exitCode !== 0) return {
		kind: "failed",
		reason: failure$1("git add", add)
	};
	const commit = await run([
		"git",
		"commit",
		"-m",
		COMMIT_MESSAGE,
		"--",
		IGNORE_FILE
	], cwd, signal);
	if (commit.exitCode !== 0) {
		if (/nothing to commit/iu.test(`${commit.stdout}\n${commit.stderr}`)) return {
			kind: "skipped",
			reason: "nothing to commit"
		};
		return {
			kind: "failed",
			reason: failure$1("git commit", commit)
		};
	}
	const head = await run([
		"git",
		"rev-parse",
		"--short",
		"HEAD"
	], cwd, signal);
	return {
		kind: "committed",
		hash: head.exitCode === 0 ? head.stdout.trim() : "unknown"
	};
}
/**
* Create the index in a project directory, then keep it out of Git.
*
* `codegraph init` runs non-interactively with the project path as its
* argument. Once it succeeded the ignore file is extended with the index
* directory and, inside a Git work tree, that one file is committed; a
* failure after the index exists is reported without undoing the index.
*
* @param surfaces - processes and the ignore file.
* @param project - the CodeGraph executable and the project directory.
* @param signal - cancels every command still running.
* @returns what was created and recorded, or why the index was not.
*/
async function initProject(surfaces, project, signal) {
	const { cwd } = project;
	signal?.throwIfAborted();
	const init = await surfaces.run([
		...project.command,
		"init",
		"--yes",
		cwd
	], cwd, signal);
	if (init.exitCode !== 0) return {
		kind: "failed",
		reason: failure$1("codegraph init", init)
	};
	const ignore = await updateIgnore(surfaces);
	const commit = ignore.change === "unchanged" ? {
		kind: "skipped",
		reason: "the ignore file already ignored the index directory"
	} : ignore.change === "failed" ? {
		kind: "skipped",
		reason: "the ignore file was not updated"
	} : await commitIgnore(surfaces.run, cwd, signal);
	return {
		kind: "created",
		ignore: ignore.change,
		...ignore.error === void 0 ? {} : { ignoreError: ignore.error },
		commit
	};
}
/**
* Text the user reads for one outcome.
*
* @param outcome - what {@link initProject} reports.
* @param cwd - the project directory the index lives in.
* @returns one paragraph that names every step and its result.
*/
function renderInitResult(outcome, cwd) {
	if (outcome.kind === "failed") return `CodeGraph index was not created: ${outcome.reason}`;
	const parts = [`CodeGraph index created in ${cwd}.`];
	parts.push(outcome.ignore === "created" ? `${IGNORE_FILE} created.` : outcome.ignore === "updated" ? `${IGNORE_FILE} updated.` : outcome.ignore === "unchanged" ? `${IGNORE_FILE} already ignored ${IGNORE_ENTRY}.` : `${IGNORE_FILE} could not be updated: ${sentence(outcome.ignoreError ?? "unknown error")}`);
	if (outcome.commit.kind === "committed") parts.push(`Committed ${IGNORE_FILE} as ${outcome.commit.hash} ("${COMMIT_MESSAGE}").`);
	else if (outcome.commit.kind === "skipped") parts.push(`No commit: ${outcome.commit.reason}.`);
	else parts.push(`Commit failed: ${outcome.commit.reason}`);
	return parts.join(" ");
}
// src/codegraph-indexes.ts
/**
* CodeGraph index discovery, rendering, and injection planning.
*
* Host-free at runtime: the filesystem is reached through the small
* {@link DirectoryProbe} surface that the host `ctx.fs` provider satisfies,
* so this logic is testable against an in-memory tree. The one exception is
* the kernel name read from `/proc/version` to recognise WSL.
*
* @module dsh-codegraph/codegraph-indexes
*/
/** Name of the directory a CodeGraph index lives in, unless `CODEGRAPH_DIR` or a WSL Windows drive picks another. */
const INDEX_DIRECTORY = ".codegraph";
/** Directory a fresh project on a Windows drive under WSL gets, so it never shares an index with Windows CodeGraph. */
const WSL_INDEX_DIRECTORY = ".codegraph-wsl";
/** File that holds the index; a data directory without it is not an index. */
const INDEX_DATABASE = "codegraph.db";
/**
* Whether a process runs inside WSL, by the signals CodeGraph uses: the WSL
* variables first, then the kernel name in `/proc/version`.
*
* @param env - the process variables.
* @param platform - `process.platform`.
* @param procVersion - text of `/proc/version`, or undefined where it does not exist.
*/
function isWsl(env, platform, procVersion) {
	if (platform !== "linux") return false;
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
	const version = procVersion?.toLowerCase() ?? "";
	return version.includes("microsoft") || version.includes("wsl");
}
/**
* Whether CodeGraph honors a `CODEGRAPH_DIR` value: a plain directory name,
* so the index stays in the project. One with a separator, a traversal, or an
* absolute path is ignored in favor of the default.
*/
function isDataDirName(name) {
	return name !== "." && !name.includes("..") && !name.includes("/") && !name.includes("\\") && !isAbsolute(name);
}
let hostWsl;
/** The environment CodeGraph runs under from this Host: its variables, and whether it is inside WSL. */
function hostEnvironment() {
	hostWsl ??= isWsl(process.env, process.platform, procVersion());
	return {
		env: process.env,
		wsl: hostWsl
	};
}
function procVersion() {
	if (process.platform !== "linux") return void 0;
	try {
		return readFileSync("/proc/version", "utf8");
	} catch {
		return;
	}
}
/** True for a WSL Windows-drive mount such as `/mnt/c` or `/mnt/d/project`, and nothing else. */
function isWindowsDriveMount(project) {
	return /^\/mnt\/[a-z](\/|$)/i.test(project.replaceAll("\\", "/"));
}
/**
* Name of the system-prompt section the host registers for one MCP server's
* instructions (`### MCP server: <server>`).
*/
function serverSectionName(server) {
	return `mcp:${server}`;
}
/** Plugin name and the `MessageSourceMap` kind of the context this plugin injects. */
const SOURCE_KIND = "codegraph-indexes";
/** Model-facing announcement of the current index roots. */
function renderIndexes(indexes) {
	return `CodeGraph indexes: ${indexes.join(", ")}`;
}
/** Superseding announcement for a project whose indexes all disappeared after being announced. */
const NO_INDEXES_TEXT = "CodeGraph indexes: none. This project holds no CodeGraph index (no codegraph.db in its data directory), so the codegraph_explore tool is unavailable.";
/**
* Text of the latest model-visible announcement from this plugin.
*
* The derived history already excludes nodes a compaction shadowed, so an
* announcement that was compacted away is no longer found here.
*
* @param messages - the session's derived model-visible history, in order.
* @returns the announcement text, or undefined when none is visible.
*/
function visibleContextText(messages) {
	for (const message of messages.toReversed()) {
		if (message.role !== "user" || message.source.kind !== "codegraph-indexes") continue;
		return message.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
	}
}
/**
* Decide the context for one step from a fresh scan and the last visible announcement.
*
* An indexed project is announced whenever its roots differ from what the model
* last saw. An unindexed project is announced only to retract an earlier
* announcement; a session that never had indexes receives no context at all.
*
* @param scan - the fresh scan of the session's project directory.
* @param lastVisible - the last announcement still visible to the model, if any.
* @returns the text to inject, or undefined when the model already sees the current state.
*/
function planInjection(scan, lastVisible) {
	const text = scan.indexes.length > 0 ? renderIndexes(scan.indexes) : NO_INDEXES_TEXT;
	if (scan.indexes.length === 0 && lastVisible === void 0) return void 0;
	return lastVisible === text ? void 0 : { text };
}
/**
* Remove one named section from an assembled presentation.
*
* @param presentation - the assembly handed to the `system-prompt/assemble` waterfall.
* @param name - the section to drop.
* @returns a presentation without that section, or the same object when it was absent.
*/
function withoutSection(presentation, name) {
	if (!presentation.sections.some((section) => section.name === name)) return presentation;
	return {
		...presentation,
		sections: presentation.sections.filter((section) => section.name !== name)
	};
}
/**
* Remove one server from the host's "MCP resource servers" listing.
*
* That text is host-owned: a fixed sentence ending in a JSON array of sorted
* server names. Text of any other shape is returned unchanged, so a changed
* host template loses the hiding without ever corrupting the prompt.
*
* @param text - the section text as the host rendered it.
* @param server - the server name to drop.
* @returns the listing without that server, an empty string when it was the only
*   one, or the input when the listing does not name it or cannot be read.
*/
function withoutResourceServer(text, server) {
	const match = /^(.*server argument: )(\[[^\n]*\])\.$/s.exec(text);
	if (match === null) return text;
	let names;
	try {
		names = JSON.parse(match[2]);
	} catch {
		return text;
	}
	if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) return text;
	const kept = names.filter((name) => name !== server);
	if (kept.length === names.length) return text;
	return kept.length === 0 ? "" : `${match[1]}${JSON.stringify(kept)}.`;
}
/** Metadata of a path, or undefined when it is absent or cannot be reached; cancellation still propagates. */
async function statOf(probe, path, signal) {
	try {
		const target = await probe.resolve(path, { signal });
		return await probe.stat(target, signal);
	} catch (error) {
		signal?.throwIfAborted();
		return;
	}
}
const isDirectory = async (probe, path, signal) => (await statOf(probe, path, signal))?.type === "directory";
const exists = async (probe, path, signal) => await statOf(probe, path, signal) !== void 0;
/**
* Name of the data directory CodeGraph uses under one project, decided the way
* its own `getCodeGraphDir` does. A valid `CODEGRAPH_DIR` wins. Otherwise a
* project on a Windows drive under WSL keeps its index apart from Windows
* CodeGraph: its WSL directory when it has one, the default when an index was
* built before the two were split, and otherwise a fresh WSL directory.
* Everywhere else it is the plain default.
*/
async function dataDirectory(probe, project, environment, signal) {
	const override = environment.env.CODEGRAPH_DIR?.trim();
	if (override) return isDataDirName(override) ? override : INDEX_DIRECTORY;
	if (!environment.wsl || !isWindowsDriveMount(project)) return INDEX_DIRECTORY;
	if (await isDirectory(probe, join(project, ".codegraph-wsl"), signal)) return WSL_INDEX_DIRECTORY;
	if (await exists(probe, join(project, ".codegraph", "codegraph.db"), signal)) return INDEX_DIRECTORY;
	return WSL_INDEX_DIRECTORY;
}
/**
* Whether a project holds an index, by the two facts CodeGraph requires before
* it looks inside the database: the data directory is a directory, and it holds
* `codegraph.db`. A directory without the database (a checkout that only
* carried the directory's own `.gitignore`, an interrupted `init`) is not an
* index. Whether the database carries the schema is left to CodeGraph.
*/
async function hasIndex(probe, project, environment, signal) {
	const directory = await dataDirectory(probe, project, environment, signal);
	if (!await isDirectory(probe, join(project, directory), signal)) return false;
	return exists(probe, join(project, directory, INDEX_DATABASE), signal);
}
/**
* Find every CodeGraph index under one project directory: the root itself and
* each direct subdirectory. Deeper nesting is not discovered.
*
* A project counts as indexed by the two facts CodeGraph requires before it
* looks inside the database; see {@link hasIndex}.
*
* @param probe - host filesystem provider.
* @param cwd - absolute project directory.
* @param signal - cancels the scan.
* @param environment - where the Host runs; defaults to this process.
* @returns the indexed roots in announcement order.
* @throws when the project directory itself cannot be listed, so callers can
*   tell "no index" apart from "unknown".
*/
async function scanIndexes(probe, cwd, signal, environment = hostEnvironment()) {
	signal?.throwIfAborted();
	const root = await probe.resolve(cwd, { signal });
	const [rootIndexed, entries] = await Promise.all([hasIndex(probe, cwd, environment, signal), probe.listDir(root, signal)]);
	signal?.throwIfAborted();
	const names = entries.filter((entry) => entry.type !== "file").map((entry) => entry.name).sort();
	const indexed = await Promise.all(names.map((name) => hasIndex(probe, join(cwd, name), environment, signal)));
	signal?.throwIfAborted();
	const indexes = [];
	if (rootIndexed) indexes.push("./");
	names.forEach((name, position) => {
		if (indexed[position]) indexes.push(`${name}/`);
	});
	return { indexes };
}
// src/codegraph-sync.ts
/**
* Bringing every known CodeGraph index up to date in the background.
*
* CodeGraph syncs an index by itself only while one of its processes has the
* project open (an MCP session that was given `projectPath`, or a daemon). An
* index nobody has open stays as it was. So after a conversation round the
* Host runs `codegraph sync` once for each indexed directory it knows, one at
* a time and off the agent's path. The CLI takes the index's own short-lived
* lock, so this stays correct next to a session that is watching the project.
*
* Host-free at runtime: directories are found through a scan callback and
* processes are started through {@link SyncRunner}, so the logic is testable
* with fakes; the Host half wires `ctx.fs` and `ctx.subprocess` to them.
*
* @module dsh-codegraph/codegraph-sync
*/
/** Absolute directory of every index a scan found under one project directory. */
function indexRoots(project, scan) {
	return scan.indexes.map((index) => index === "./" ? project : resolve(project, index));
}
/**
* Every indexed directory under the given project directories, each once and sorted.
*
* A project that is missing, unreadable, or slow contributes nothing: the
* Harness lists workspaces whose directory may be gone, and the next round
* asks again.
*
* @param projects - project directories to look under.
* @param deps - the scan and its patience.
* @param signal - cancels the whole lookup.
* @returns absolute index directories in order.
*/
async function collectSyncRoots(projects, deps, signal) {
	const roots = /* @__PURE__ */ new Set();
	await Promise.all([...new Set(projects)].map(async (project) => {
		const limit = AbortSignal.timeout(deps.timeoutMs);
		const control = signal === void 0 ? limit : AbortSignal.any([signal, limit]);
		if (control.aborted) return;
		const abandoned = new Promise((done) => {
			control.addEventListener("abort", () => {
				done(void 0);
			}, { once: true });
		});
		const scan = await Promise.race([deps.scan(project, control).catch(() => void 0), abandoned]);
		if (signal?.aborted) return;
		for (const root of indexRoots(project, scan ?? { indexes: [] })) roots.add(resolve(root));
	}));
	return [...roots].sort();
}
/**
* Files a finished sync says it changed: 0 when the index was already current,
* undefined when the output does not say (a changed CLI, or a killed run).
*/
function syncedFiles(stdout) {
	const match = /Synced ([\d,]+) changed files/u.exec(stdout);
	if (match !== null) return Number(match[1].replaceAll(",", ""));
	return /Already up to date/u.test(stdout) ? 0 : void 0;
}
/** The one line that explains how a sync ended without success. */
function failure(outcome, timedOut, timeoutMs) {
	if (outcome.exitCode === null) return timedOut ? `no result within ${timeoutMs} ms` : `terminated by ${outcome.signal ?? "a signal"}`;
	const detail = outcome.stderr.trim().split("\n").pop()?.trim() ?? "";
	return detail === "" ? `exit code ${outcome.exitCode}` : `exit code ${outcome.exitCode}: ${detail.slice(-400)}`;
}
/**
* Sync each index directory in turn with `codegraph sync`.
*
* One at a time, so a round that ends during a large multi-agent run costs one
* series of short processes rather than a burst. Each index is attempted
* whatever happened to the one before it, and each gets its own deadline: a
* sync that cannot finish is terminated, leaving the index at its last
* committed state, and reported like any other failure.
*
* @param roots - absolute index directories.
* @param deps - the CLI and its patience.
* @param signal - cancels the pass; a cancelled pass reports nothing about the
*   command it was waiting for.
* @returns what became of each directory.
*/
async function syncIndexes(roots, deps, signal) {
	let attempted = 0;
	const updated = [];
	const failed = [];
	for (const root of roots) {
		if (signal?.aborted) break;
		const limit = new AbortController();
		const timer = setTimeout(() => {
			limit.abort();
		}, deps.timeoutMs);
		timer.unref();
		const control = signal === void 0 ? limit.signal : AbortSignal.any([signal, limit.signal]);
		try {
			const outcome = await deps.run([
				deps.command,
				"sync",
				root
			], root, control);
			if (signal?.aborted) break;
			attempted++;
			if (outcome.exitCode !== 0) {
				const reason = failure(outcome, limit.signal.aborted, deps.timeoutMs);
				failed.push({
					root,
					reason
				});
				deps.onResult?.(`${root}: ${reason}`);
				continue;
			}
			const files = syncedFiles(outcome.stdout);
			if (files !== void 0 && files > 0) {
				updated.push({
					root,
					files
				});
				deps.onResult?.(`${root}: ${files} files synced`);
			}
		} catch (error) {
			if (signal?.aborted) break;
			attempted++;
			const reason = error instanceof Error ? error.message : String(error);
			failed.push({
				root,
				reason
			});
			deps.onResult?.(`${root}: ${reason}`);
		} finally {
			clearTimeout(timer);
		}
	}
	return {
		attempted,
		updated,
		failed
	};
}
/**
* Coalesce a burst of notifications into runs of one job.
*
* The job starts once the window has passed without a *new* run being needed;
* requests that arrive while it runs queue exactly one more, because whatever
* they describe happened after that run began. The job reports its own
* failures; a rejection only ends that run.
*
* @param run - the job.
* @param options - the settle window and the runner's lifetime.
* @returns the handle the notifications call.
*/
function createSettledRunner(run, options) {
	let timer;
	let running = false;
	let again = false;
	const request = () => {
		if (options.signal?.aborted) return;
		if (running) {
			again = true;
			return;
		}
		if (timer !== void 0) return;
		timer = setTimeout(() => {
			timer = void 0;
			running = true;
			run().catch(() => {}).finally(() => {
				running = false;
				if (!again || options.signal?.aborted) return;
				again = false;
				request();
			});
		}, options.delayMs);
		timer.unref();
	};
	options.signal?.addEventListener("abort", () => {
		if (timer !== void 0) clearTimeout(timer);
		timer = void 0;
	}, { once: true });
	return { request };
}
// src/shared.ts
/**
* Routes and wire payloads shared verbatim by the Host routes and the browser
* half (`src/client-prompt.ts`). Browser-safe: constants and types only.
*
* The Host registers each absolute pathname on the composition's web server;
* the page addresses the document-relative form of the same path.
*/
const ROUTES = "/dsh-codegraph";
/** Route reporting whether a Session's project holds an index. */
const STATUS_PATH = `${ROUTES}/status`;
STATUS_PATH.slice(1);
/** Route creating the index of a Session's project. */
const INIT_PATH = `${ROUTES}/init`;
INIT_PATH.slice(1);
// src/index.ts
const name = "dsh-codegraph";
/** Services the plugin reads: agent registry, tool registry, filesystem provider, session directories, and prompt assembly. */
const inject = [
	"agents",
	"tools",
	"fs",
	"workingDirectory",
	"systemPrompt"
];
const Config = Schema.object({
	toolName: Schema.string().default("mcp__codegraph__codegraph_explore").description("Registered name of the CodeGraph exploration tool that unindexed projects lose"),
	serverName: Schema.string().default("codegraph").description("MCP server alias whose \"### MCP server\" instructions unindexed projects lose as well"),
	watch: Schema.boolean().default(true).description("Watch project directories so index changes reach open sessions"),
	codegraphCommand: Schema.string().default("codegraph").description("CodeGraph CLI that creates and syncs the index; an absolute path when the Harness process cannot find it on PATH"),
	syncAfterRound: Schema.boolean().default(true).description("Sync every indexed directory the Harness knows in the background after each conversation round")
});
/** Reason a stale call of the hidden tool receives. */
const HIDDEN_TOOL_REASON = "CodeGraph exploration is unavailable: this project has no .codegraph index.";
/** Burst coalescing before a watcher notification re-reads a project. */
const RESCAN_DELAY_MS = 100;
/** Output kept per stream of a command the init flow runs, for the text that reports a failure. */
const COMMAND_OUTPUT_BYTES = 16384;
/** Grace period a spawned command receives to exit after a termination signal. */
const COMMAND_GRACE_MS = 5e3;
/** Quiet window after a round ends before the background sync starts, so endings that arrive together make one pass. */
const SYNC_SETTLE_MS = 2e3;
/** Time one project directory gets to list its indexes; an unmounted volume must not stall the pass. */
const SYNC_SCAN_TIMEOUT_MS = 5e3;
/** Ceiling for one `codegraph sync`; a run that cannot finish in it is terminated and reported. */
const SYNC_TIMEOUT_MS = 6e5;
/** Request bodies of the routes are tiny JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 65536;
/** Directories under the user's home where user-installed CLIs commonly live. */
const USER_BIN_DIRECTORIES = [
	".local/bin",
	".cargo/bin",
	"go/bin"
];
/** System-wide directories outside the PATH a GUI-launched process inherits. */
const SYSTEM_BIN_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin"];
/** How long a reported record gets to settle; its work is done, so this only bounds a registry slow to mark it. */
const REPORT_SETTLE_WAIT_MS = 5e3;
/** The job a reported sync pass registers as in the host's job list. */
const SYNC_JOB = {
	kind: "codegraph",
	label: "sync indexes"
};
function describe(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Announce CodeGraph indexes per step and hide the exploration tool where no index exists.
*
* The announcement is a durable user-role message, so a compaction that shadows
* it makes the next step announce again. Tool visibility and the server's prompt
* section are decided per agent from its session directory: `tools.restrict` needs the tool to be registered
* already and takes effect from the next tool resolution, so it is applied when
* an agent is created, whenever the tool registry changes, and — through
* `ctx.fs.watch` — whenever a project's directories change.
*
* @param ctx - plugin context; every listener, mask, and watcher is released with it.
* @param config - validated plugin configuration with defaults applied.
*/
function apply(ctx, config) {
	const probe = ctx.fs;
	const toolName = config.toolName;
	const instructionsSection = serverSectionName(config.serverName);
	const lifecycle = new AbortController();
	/** Whether each agent's project holds an index; hides the tool and its server section, and denies stale calls. */
	const indexed = /* @__PURE__ */ new WeakMap();
	/** Live `tools.restrict` disposers, one per masked agent. */
	const masks = /* @__PURE__ */ new Map();
	const syncMask = (agent, hasIndex) => {
		indexed.set(agent, hasIndex);
		const mask = masks.get(agent);
		if (hasIndex) {
			mask?.();
			masks.delete(agent);
			return;
		}
		if (mask !== void 0 || ctx.tools.get(toolName) === void 0) return;
		try {
			masks.set(agent, agent.ctx.tools.restrict({ deny: [toolName] }));
		} catch (error) {
			ctx.logger.warn(`dsh-codegraph: could not hide "${toolName}" for one agent: ${describe(error)}`);
		}
	};
	ctx.tools.guard((exec) => exec.name === toolName && exec.agent !== void 0 && indexed.get(exec.agent) === false ? HIDDEN_TOOL_REASON : void 0);
	ctx.on("system-prompt/assemble", async (_assembly, context, next) => {
		const presented = await next();
		if (context.agent === void 0 || indexed.get(context.agent) !== false) return presented;
		const withoutInstructions = withoutSection(presented, instructionsSection);
		const sections = withoutInstructions.sections.map((section) => section.name === "mcp-resource-servers" ? {
			...section,
			text: withoutResourceServer(section.text, config.serverName)
		} : section);
		return sections.every((section, position) => section === withoutInstructions.sections[position]) ? withoutInstructions : {
			...withoutInstructions,
			sections
		};
	});
	const unscanned = /* @__PURE__ */ new Set();
	const scan = async (cwd, signal) => {
		const control = signal === void 0 ? lifecycle.signal : AbortSignal.any([lifecycle.signal, signal]);
		try {
			const result = await scanIndexes(probe, cwd, control);
			unscanned.delete(cwd);
			return result;
		} catch (error) {
			if (control.aborted) return void 0;
			if (!unscanned.has(cwd)) {
				unscanned.add(cwd);
				ctx.logger.warn(`dsh-codegraph: could not inspect ${JSON.stringify(cwd)}; its tools and context stay as they are until a later scan succeeds: ${describe(error)}`);
			}
			return;
		}
	};
	const projects = /* @__PURE__ */ new Map();
	const pendingWatches = /* @__PURE__ */ new Map();
	const unwatchable = /* @__PURE__ */ new Set();
	const warnedWatchers = /* @__PURE__ */ new Set();
	const closeQuietly = async (close, label) => {
		try {
			await close();
		} catch (error) {
			ctx.logger.warn(`dsh-codegraph: could not close the watcher on ${JSON.stringify(label)}: ${describe(error)}`);
		}
	};
	const closeProject = async (cwd) => {
		const project = projects.get(cwd);
		if (project === void 0) return;
		projects.delete(cwd);
		clearTimeout(project.timer);
		await Promise.all([project.close, ...project.directories.values()].map((close) => closeQuietly(close, cwd)));
	};
	const usedBy = (cwd) => ctx.agents.list().some((agent) => ctx.workingDirectory.get(agent.session) === cwd);
	const pruneProjects = () => {
		for (const cwd of projects.keys()) if (!usedBy(cwd)) closeProject(cwd);
	};
	const changed = (cwd) => {
		const project = projects.get(cwd);
		if (project === void 0 || lifecycle.signal.aborted) return;
		clearTimeout(project.timer);
		project.timer = setTimeout(() => {
			reconcile(cwd);
		}, RESCAN_DELAY_MS);
		project.timer.unref();
	};
	const watchDirectory = async (target, cwd, label) => {
		if (unwatchable.has(label)) return void 0;
		try {
			return await ctx.fs.watch(target, (error) => {
				if (error !== void 0 && !warnedWatchers.has(label)) {
					warnedWatchers.add(label);
					ctx.logger.warn(`dsh-codegraph: watcher on ${JSON.stringify(label)} reported an error: ${describe(error)}`);
				}
				changed(cwd);
			}, lifecycle.signal);
		} catch (error) {
			lifecycle.signal.throwIfAborted();
			unwatchable.add(label);
			ctx.logger.warn(`dsh-codegraph: cannot watch ${JSON.stringify(label)}; index changes there apply when a session takes its next step: ${describe(error)}`);
			return;
		}
	};
	const followSubdirectories = async (project, cwd) => {
		if (lifecycle.signal.aborted || projects.get(cwd) !== project) return;
		const entries = await probe.listDir(project.root, lifecycle.signal);
		if (lifecycle.signal.aborted || projects.get(cwd) !== project) return;
		const present = new Set(entries.filter((entry) => entry.type !== "file").map((entry) => entry.name));
		for (const [name, close] of project.directories) {
			if (present.has(name)) continue;
			project.directories.delete(name);
			closeQuietly(close, join(cwd, name));
		}
		for (const entry of entries) {
			if (entry.type === "file" || project.directories.has(entry.name)) continue;
			const close = await watchDirectory(entry.target, cwd, join(cwd, entry.name));
			if (close === void 0) continue;
			if (lifecycle.signal.aborted || projects.get(cwd) !== project) {
				await closeQuietly(close, cwd);
				return;
			}
			project.directories.set(entry.name, close);
		}
	};
	const watchProject = async (cwd) => {
		if (projects.has(cwd) || unwatchable.has(cwd) || lifecycle.signal.aborted) return;
		let root;
		try {
			root = await probe.resolve(cwd, { signal: lifecycle.signal });
		} catch (error) {
			lifecycle.signal.throwIfAborted();
			return;
		}
		const close = await watchDirectory(root, cwd, cwd);
		if (close === void 0) return;
		if (lifecycle.signal.aborted || !usedBy(cwd)) {
			await closeQuietly(close, cwd);
			return;
		}
		const project = {
			root,
			close,
			directories: /* @__PURE__ */ new Map()
		};
		projects.set(cwd, project);
		try {
			await followSubdirectories(project, cwd);
		} catch (error) {
			if (!lifecycle.signal.aborted) {
				ctx.logger.warn(`dsh-codegraph: stopped watching ${JSON.stringify(cwd)}: ${describe(error)}`);
				await closeProject(cwd);
			}
		}
	};
	const ensureWatched = (cwd) => {
		if (projects.has(cwd) || pendingWatches.has(cwd) || unwatchable.has(cwd)) return;
		const pending = watchProject(cwd).finally(() => {
			pendingWatches.delete(cwd);
		}).catch((error) => {
			ctx.logger.warn(`dsh-codegraph: could not watch ${JSON.stringify(cwd)}: ${describe(error)}`);
		});
		pendingWatches.set(cwd, pending);
	};
	const reconcile = async (cwd) => {
		const project = projects.get(cwd);
		if (project === void 0 || lifecycle.signal.aborted) return;
		try {
			await followSubdirectories(project, cwd);
		} catch (error) {
			if (!lifecycle.signal.aborted) {
				ctx.logger.warn(`dsh-codegraph: stopped watching ${JSON.stringify(cwd)}: ${describe(error)}`);
				await closeProject(cwd);
			}
		}
		refreshAgents();
	};
	let refreshTail = Promise.resolve();
	let refreshQueued = false;
	const refreshAgents = () => {
		if (refreshQueued || lifecycle.signal.aborted) return;
		refreshQueued = true;
		refreshTail = refreshTail.then(async () => {
			refreshQueued = false;
			const scans = /* @__PURE__ */ new Map();
			for (const agent of ctx.agents.list()) {
				const cwd = ctx.workingDirectory.get(agent.session);
				let pending = scans.get(cwd);
				if (pending === void 0) scans.set(cwd, pending = scan(cwd));
				const result = await pending;
				if (lifecycle.signal.aborted) return;
				if (result !== void 0) syncMask(agent, result.indexes.length > 0);
				if (config.watch) ensureWatched(cwd);
			}
		}).catch((error) => {
			refreshQueued = false;
			ctx.logger.warn(`dsh-codegraph: refresh failed: ${describe(error)}`);
		});
	};
	const refreshAgent = async (agent, signal) => {
		const cwd = ctx.workingDirectory.get(agent.session);
		const result = await scan(cwd, signal);
		if (result === void 0 || lifecycle.signal.aborted) return;
		syncMask(agent, result.indexes.length > 0);
		if (config.watch) ensureWatched(cwd);
	};
	/**
	* Locate a CLI for a process that may not have inherited the user's shell PATH.
	*
	* A GUI-launched Harness often lacks the directories user-installed tools
	* live in, so a bare name that the inherited PATH cannot resolve is tried
	* once more against those directories; the matching PATH then reaches the
	* child process too.
	*/
	const resolveCli = async (subprocess, command, signal) => {
		try {
			return {
				executable: await subprocess.resolveExecutable(command, void 0, signal),
				env: {}
			};
		} catch (error) {
			if (isAbsolute(command) || signal?.aborted === true) throw error;
			const home = homedir();
			const inherited = process.env.PATH ?? "";
			const path = [...[...USER_BIN_DIRECTORIES.map((directory) => join(home, directory)), ...SYSTEM_BIN_DIRECTORIES], inherited].filter((entry) => entry.length > 0).join(delimiter);
			try {
				return {
					executable: await subprocess.resolveExecutable(command, { PATH: path }, signal),
					env: { PATH: path }
				};
			} catch {
				throw error;
			}
		}
	};
	/** The sentence that tells the user how to name the CLI when the configured one cannot be found. */
	const cliHint = (reason) => /not found on PATH|not an executable file/u.test(reason) ? " Set codegraphCommand to the absolute path of the CodeGraph CLI." : "";
	/** Start an already resolved program in a directory through the host subprocess seam and keep its output. */
	const startCommand = async (subprocess, argv, cwd, env, signal) => {
		const control = signal === void 0 ? lifecycle.signal : AbortSignal.any([lifecycle.signal, signal]);
		const collect = { maxBytes: COMMAND_OUTPUT_BYTES };
		const handle = subprocess.spawn({
			argv,
			cwd,
			signal: control,
			graceMs: COMMAND_GRACE_MS,
			stdio: {
				stdin: "ignore",
				stdout: collect,
				stderr: collect
			},
			env: {
				...env,
				NO_COLOR: "1"
			}
		});
		const outcome = await handle.done;
		return {
			exitCode: outcome.exitCode,
			signal: outcome.signal,
			stdout: handle.collected.stdout?.readFrom(0).text ?? "",
			stderr: handle.collected.stderr?.readFrom(0).text ?? ""
		};
	};
	/** Run one command of the init flow; `argv[0]` is resolved here, so the flow names the CLI as configured. */
	const runCommand = (subprocess) => async (argv, cwd, signal) => {
		const control = signal === void 0 ? lifecycle.signal : AbortSignal.any([lifecycle.signal, signal]);
		const [command, ...args] = argv;
		if (command === void 0) throw new Error("dsh-codegraph: an empty command was requested");
		const { executable, env } = await resolveCli(subprocess, command, control);
		return startCommand(subprocess, [executable, ...args], cwd, env, signal);
	};
	/**
	* The init route's work: create the index where the session works, keep it
	* out of Git, and let every agent in that project resolve the tool and the
	* announcement again. The answer tells the page whether the index exists now.
	*/
	const createIndex = async (agent, signal) => {
		const subprocess = ctx.get("subprocess");
		if (subprocess === void 0) return {
			ok: false,
			message: "This Harness composition provides no subprocess service."
		};
		const cwd = ctx.workingDirectory.get(agent.session);
		const control = AbortSignal.any([lifecycle.signal, signal]);
		try {
			const ignore = await ctx.fs.resolve(join(cwd, IGNORE_FILE), { signal: control });
			const policy = {
				mode: "workspace-write",
				workspaceRoot: cwd
			};
			const outcome = await initProject({
				run: runCommand(subprocess),
				readIgnore: async () => {
					if (await ctx.fs.stat(ignore, control) === void 0) return void 0;
					return ctx.fs.readText(ignore, control);
				},
				writeIgnore: async (content) => {
					await ctx.fs.writeText(ignore, content, void 0, control, policy);
				}
			}, {
				command: [config.codegraphCommand],
				cwd
			}, control);
			if (outcome.kind !== "created") return {
				ok: false,
				message: renderInitResult(outcome, cwd)
			};
			refreshAgents();
			return { ok: true };
		} catch (error) {
			const reason = describe(error);
			return {
				ok: false,
				message: `${reason}${cliHint(reason)}`
			};
		}
	};
	const warnedSync = /* @__PURE__ */ new Set();
	const warnSync = (key, message) => {
		if (warnedSync.has(key)) return;
		warnedSync.add(key);
		ctx.logger.warn(message);
	};
	/** The host's background-job registry, when the composition provides one; a reported pass registers there to be seen. */
	const jobRegistry = () => {
		const jobs = ctx.get("jobs");
		if (typeof jobs !== "object" || jobs === null) return void 0;
		const { start, wait } = jobs;
		return typeof start === "function" && typeof wait === "function" ? jobs : void 0;
	};
	/**
	* Sync every index under the given projects once and tell `onResult` what became
	* of each. Without a subprocess service or the CLI nothing runs, and that comes
	* back as the failure it is. The result reaches the log and the caller.
	*/
	const syncKnownIndexes = async (projects, signal, onResult) => {
		const subprocess = ctx.get("subprocess");
		if (subprocess === void 0) {
			const reason = "this Harness composition provides no subprocess service.";
			warnSync("subprocess", `dsh-codegraph: ${reason} Indexes are not synced in the background.`);
			return {
				attempted: 0,
				updated: [],
				failed: [{
					root: "",
					reason
				}]
			};
		}
		const roots = await collectSyncRoots(projects, {
			scan: (project, scan) => scanIndexes(probe, project, scan),
			timeoutMs: SYNC_SCAN_TIMEOUT_MS
		}, signal);
		if (roots.length === 0 || signal.aborted) return void 0;
		let cli;
		try {
			cli = await resolveCli(subprocess, config.codegraphCommand, signal);
		} catch (error) {
			if (signal.aborted) return void 0;
			const cause = describe(error);
			const reason = `the CodeGraph CLI could not be started: ${cause}.${cliHint(cause)}`;
			warnSync(`cli:${cause}`, `dsh-codegraph: could not sync indexes in the background: ${reason}`);
			return {
				attempted: 0,
				updated: [],
				failed: [{
					root: config.codegraphCommand,
					reason
				}]
			};
		}
		const report = await syncIndexes(roots, {
			command: cli.executable,
			run: (argv, cwd, control) => startCommand(subprocess, argv, cwd, cli.env, control),
			timeoutMs: SYNC_TIMEOUT_MS,
			onResult
		}, signal);
		if (report.updated.length > 0) ctx.logger.info(`dsh-codegraph: synced ${report.updated.length} of ${report.attempted} index(es) in the background: ` + report.updated.map(({ root, files }) => `${root} (${files} files)`).join(", "));
		for (const { root, reason } of report.failed) warnSync(`sync:${root}:${reason}`, `dsh-codegraph: could not sync the index in ${JSON.stringify(root)}; a session catches it up when it next opens the project: ${reason}`);
		return report;
	};
	/** The agent in whose session the last round ended; a reported pass belongs to that session. */
	let sponsor;
	/** Working directories of the sessions whose rounds ended since a pass last took them; each is synced as its own project. */
	const pendingProjects = /* @__PURE__ */ new Set();
	/**
	* The session a reported pass is shown in: where the last round ended, or
	* that subagent's parent, so that the record lands where the user looks.
	* Undefined when neither is a live agent.
	*/
	const sponsorOf = (agent) => {
		const live = (candidate) => candidate !== void 0 && ctx.agents.get(candidate.id) !== void 0;
		if (agent === void 0) return void 0;
		if (live(agent) && agent.session.header.origin !== "subagent") return agent;
		const parent = agent.session.header.parentSession;
		const guardian = parent === void 0 ? void 0 : ctx.agents.get(parent);
		if (live(guardian)) return guardian;
		return live(agent) ? agent : void 0;
	};
	/**
	* Run one pass, then show what came of it where the Host shows background
	* work. A pass that updated or failed an index leaves a job in the job list
	* of the session whose round ended, with each index's result as its output;
	* a pass that found every index current leaves no record, and so does a pass
	* that failed exactly as the last reported one did. The record wakes no agent.
	* Without a job registry, or without a live session to show it in, only the log
	* tells of it.
	*/
	let reportedFailures;
	const syncAfterRoundEnds = async () => {
		const projects = [...pendingProjects];
		pendingProjects.clear();
		const lines = [];
		const report = await syncKnownIndexes(projects, lifecycle.signal, (line) => {
			lines.push(line);
		});
		if (report === void 0 || lifecycle.signal.aborted || report.updated.length === 0 && report.failed.length === 0) return;
		const jobs = jobRegistry();
		const owner = sponsorOf(sponsor);
		if (jobs === void 0 || owner === void 0) return;
		const failed = report.failed.length > 0;
		const failures = report.failed.map(({ root, reason }) => `${root}: ${reason}`).join("\n");
		if (failed && failures === reportedFailures) return;
		reportedFailures = failed ? failures : void 0;
		const outcome = !failed ? {
			status: "completed",
			detail: `${report.updated.length} of ${report.attempted} indexes updated`
		} : report.attempted === 0 ? {
			status: "failed",
			detail: report.failed[0].reason
		} : {
			status: "failed",
			detail: `${report.failed.length} of ${report.attempted} indexes could not be synced`
		};
		try {
			const id = jobs.start({
				...SYNC_JOB,
				owner: owner.id,
				run: (record) => {
					for (const line of lines) record.append(`${line}\n`);
					return {
						cancel: () => {},
						done: Promise.resolve(outcome)
					};
				}
			});
			jobs.wait(id, REPORT_SETTLE_WAIT_MS, owner.id).catch(() => {});
		} catch (error) {
			warnSync("jobs", `dsh-codegraph: the job list refused to show a background sync result (${describe(error)}).`);
		}
	};
	/** JSON response; both answers are live facts of one Session, so nothing is cached. */
	const sendJson = (res, status, payload) => {
		res.statusCode = status;
		res.setHeader("content-type", "application/json; charset=utf-8");
		res.setHeader("cache-control", "no-store");
		res.end(JSON.stringify(payload));
	};
	/** Refuse a method the route does not serve. */
	const sendMethodNotAllowed = (res, allow) => {
		res.statusCode = 405;
		res.setHeader("allow", allow);
		res.end();
	};
	/** The live agent a request names; a malformed or unknown Session is answered and yields undefined. */
	const agentOf = (res, sessionId) => {
		if (typeof sessionId !== "string" || sessionId === "") {
			sendJson(res, 400, {
				code: "bad-request",
				message: "the request must name one session"
			});
			return;
		}
		const agent = ctx.agents.get(sessionId);
		if (agent === void 0) sendJson(res, 404, {
			code: "not-found",
			message: `no live agent for session ${sessionId}`
		});
		return agent;
	};
	/** Read a small JSON request body; null when it is not JSON or exceeds the ceiling. */
	const readJsonBody = async (req) => {
		const chunks = [];
		let size = 0;
		for await (const chunk of req) {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) {
				req.resume();
				return null;
			}
			chunks.push(chunk);
		}
		try {
			return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
		} catch {
			return null;
		}
	};
	ctx.inject(["webServer", "connection"], (scope) => {
		/** Apply the fence every route starts with; true when the request was answered with a refusal. */
		const rejected = (req, res) => {
			const rejection = scope.connection.requestRejection(req);
			if (rejection === void 0) return false;
			res.statusCode = rejection;
			res.end();
			return true;
		};
		scope.effect(() => scope.webServer.register({
			kind: "exact",
			path: STATUS_PATH,
			handler: async (req, res) => {
				if (rejected(req, res)) return;
				if (req.method !== "GET") {
					sendMethodNotAllowed(res, "GET");
					return;
				}
				const agent = agentOf(res, new URL(String(req.url), "http://localhost").searchParams.get("sessionId"));
				if (agent === void 0) return;
				if (indexed.get(agent) === void 0) await refreshAgent(agent);
				const response = { indexed: indexed.get(agent) === true };
				sendJson(res, 200, response);
			}
		}), `dsh-codegraph: GET ${STATUS_PATH}`);
		scope.effect(() => scope.webServer.register({
			kind: "exact",
			path: INIT_PATH,
			handler: async (req, res) => {
				if (rejected(req, res)) return;
				if (req.method !== "POST") {
					sendMethodNotAllowed(res, "POST");
					return;
				}
				let body;
				try {
					body = await readJsonBody(req);
				} catch {
					return;
				}
				if (body === null) {
					sendJson(res, 400, {
						code: "bad-request",
						message: "the body must be a small JSON object naming \"sessionId\""
					});
					return;
				}
				const agent = agentOf(res, typeof body === "object" && body !== null ? body.sessionId : void 0);
				if (agent === void 0) return;
				const cancel = new AbortController();
				res.on("close", () => {
					if (!res.writableEnded) cancel.abort();
				});
				sendJson(res, 200, await createIndex(agent, cancel.signal));
			}
		}), `dsh-codegraph: POST ${INIT_PATH}`);
	});
	ctx.on("agent/created", async ({ agent, signal }) => {
		await refreshAgent(agent, signal);
	}, { global: true });
	ctx.on("tools/change", refreshAgents, { global: true });
	ctx.on("agent/disposed", ({ agent }) => {
		masks.get(agent)?.();
		masks.delete(agent);
		pruneProjects();
	}, { global: true });
	ctx.on("session/event", (session, event) => {
		if (event.type !== "working-directory/change") return;
		const agent = ctx.agents.list().find((candidate) => candidate.session === session);
		if (agent !== void 0) refreshAgent(agent);
		pruneProjects();
	});
	if (config.syncAfterRound) {
		const syncAfterRound = createSettledRunner(syncAfterRoundEnds, {
			delayMs: SYNC_SETTLE_MS,
			signal: lifecycle.signal
		});
		ctx.on("agent/status", ({ agent, status }) => {
			if (status !== "idle") return;
			sponsor = agent;
			pendingProjects.add(ctx.workingDirectory.get(agent.session));
			syncAfterRound.request();
		}, { global: true });
	}
	ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
		const decision = await next();
		if (decision.kind === "reject" || decision.messages.length === 0 || signal.aborted) return decision;
		const result = await scan(ctx.workingDirectory.get(agent.session), signal);
		signal.throwIfAborted();
		if (result === void 0) return decision;
		syncMask(agent, result.indexes.length > 0);
		const plan = planInjection(result, visibleContextText(agent.session.deriveMessages()));
		if (plan === void 0) return decision;
		const context = createUserMessage({
			content: [{
				type: "text",
				text: plan.text
			}],
			source: {
				kind: SOURCE_KIND,
				form: "snapshot",
				sections: [{
					name: SOURCE_KIND,
					text: plan.text
				}]
			}
		});
		return {
			...decision,
			messages: [...decision.messages, context]
		};
	});
	ctx.effect(() => () => {
		lifecycle.abort(/* @__PURE__ */ new Error("dsh-codegraph disposed"));
		for (const dispose of masks.values()) dispose();
		masks.clear();
		for (const cwd of [...projects.keys()]) closeProject(cwd);
	}, "dsh-codegraph: release tool masks and directory watchers");
	refreshAgents();
}
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map