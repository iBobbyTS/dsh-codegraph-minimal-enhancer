import { join } from "node:path";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import Schema from "@deepseek-ai/schemastery";
// src/codegraph-indexes.ts
/**
* CodeGraph index discovery, rendering, and injection planning.
*
* Host-free at runtime: the filesystem is reached through the small
* {@link DirectoryProbe} surface that the host `ctx.fs` provider satisfies,
* so this logic is testable against an in-memory tree.
*
* @module dsh-codegraph/codegraph-indexes
*/
/** Name of the directory a CodeGraph index lives in. */
const INDEX_DIRECTORY = ".codegraph";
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
const NO_INDEXES_TEXT = "CodeGraph indexes: none. No .codegraph directory was found in this project, so the codegraph_explore tool is unavailable.";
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
async function isDirectory(probe, path, signal) {
	try {
		const target = await probe.resolve(path, { signal });
		return (await probe.stat(target, signal))?.type === "directory";
	} catch (error) {
		signal?.throwIfAborted();
		return false;
	}
}
/**
* Find every CodeGraph index under one project directory: the root itself and
* each direct subdirectory. Deeper nesting is not discovered.
*
* @param probe - host filesystem provider.
* @param cwd - absolute project directory.
* @param signal - cancels the scan.
* @returns the indexed roots in announcement order.
* @throws when the project directory itself cannot be listed, so callers can
*   tell "no index" apart from "unknown".
*/
async function scanIndexes(probe, cwd, signal) {
	signal?.throwIfAborted();
	const root = await probe.resolve(cwd, { signal });
	const [rootIndexed, entries] = await Promise.all([isDirectory(probe, join(cwd, INDEX_DIRECTORY), signal), probe.listDir(root, signal)]);
	signal?.throwIfAborted();
	const names = entries.filter((entry) => entry.type !== "file").map((entry) => entry.name).sort();
	const indexed = await Promise.all(names.map((name) => isDirectory(probe, join(cwd, name, INDEX_DIRECTORY), signal)));
	signal?.throwIfAborted();
	const indexes = [];
	if (rootIndexed) indexes.push("./");
	names.forEach((name, position) => {
		if (indexed[position]) indexes.push(`${name}/`);
	});
	return { indexes };
}
// src/index.ts
/**
* CodeGraph index context for DeepSeek Harness sessions.
*
* Each step announces the CodeGraph indexes under the session's project
* directory (the root plus its direct subdirectories) unless the model-visible
* history already carries the current announcement. A new session, a compacted
* context, and a changed index set therefore each receive it exactly once.
* Projects without any index lose `codegraph_explore` from the agent's tools and
* the server's `### MCP server` instructions from the system prompt; host
* filesystem watchers keep that decision current while sessions stay open.
*
* @module dsh-codegraph
*/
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
	watch: Schema.boolean().default(true).description("Watch project directories so index changes reach open sessions")
});
/** Reason a stale call of the hidden tool receives. */
const HIDDEN_TOOL_REASON = "CodeGraph exploration is unavailable: this project has no .codegraph index.";
/** Burst coalescing before a watcher notification re-reads a project. */
const RESCAN_DELAY_MS = 100;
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