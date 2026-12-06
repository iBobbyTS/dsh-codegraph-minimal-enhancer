window.__ModuleLoader__.load({ id: "dsh-codegraph", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
let react = require("react");
let react_dom = require("react-dom");
// src/shared.ts
/**
* Routes and wire payloads shared verbatim by the Host routes and the browser
* half (`src/client-prompt.ts`). Browser-safe: constants and types only.
*
* The Host registers each absolute pathname on the composition's web server;
* the page addresses the document-relative form of the same path.
*/
const ROUTES = "/dsh-codegraph";
/** Document-relative form of {@link STATUS_PATH}. */
const STATUS_ROUTE = `${ROUTES}/status`.slice(1);
/** Document-relative form of {@link INIT_PATH}. */
const INIT_ROUTE = `${ROUTES}/init`.slice(1);
// src/client-prompt.ts
/**
* Decision logic of the browser prompt that offers to create a missing index.
*
* Free of React and DOM globals: the two Host routes and the mute memory are
* reached through small injected surfaces, so the decisions are testable in
* Node. `src/client.ts` renders what this module publishes.
*
* @module dsh-codegraph/client-prompt
*/
/** Storage key of the projects the user asked not to be reminded about. */
const MUTE_KEY = "dsh-codegraph.mutedProjects";
const LOG_PREFIX = "[dsh-codegraph]";
const isRecord = (value) => typeof value === "object" && value !== null;
/**
* Call the plugin's two routes on the Host's web server.
*
* The page is same-origin with the Host, so its requests carry the login
* credential every Host call carries and pass the same Host/Origin fence. A
* refused or malformed answer lands in the error branch; only a network
* failure rejects, which the prompt reports as an unreachable Harness.
*
* @param fetcher - the page's `fetch`.
* @returns the routes as typed methods.
*/
function createHttpRemote(fetcher = (input, init) => fetch(input, init)) {
	const call = async (route, init, accept) => {
		const response = await fetcher(route, init);
		if (!response.ok) return {
			ok: false,
			error: {
				code: `http/${response.status}`,
				message: await response.text()
			}
		};
		let value;
		try {
			value = await response.json();
		} catch {
			value = void 0;
		}
		const accepted = accept(value);
		return accepted === void 0 ? {
			ok: false,
			error: {
				code: "dsh-codegraph/bad-response",
				message: `unexpected answer from ${route}`
			}
		} : {
			ok: true,
			value: accepted
		};
	};
	return {
		status: (sessionId) => call(`${STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, { headers: { accept: "application/json" } }, (value) => isRecord(value) && typeof value.indexed === "boolean" ? { indexed: value.indexed } : void 0),
		init: (sessionId) => call(INIT_ROUTE, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sessionId })
		}, (value) => {
			if (!isRecord(value) || typeof value.ok !== "boolean") return void 0;
			const text = typeof value.message === "string" ? value.message : void 0;
			return text === void 0 ? { ok: value.ok } : {
				ok: value.ok,
				message: text
			};
		})
	};
}
/** Projects the user asked not to be reminded about; an unreadable store reads as none. */
function mutedProjects(storage) {
	let raw;
	try {
		raw = storage?.getItem("dsh-codegraph.mutedProjects") ?? null;
	} catch {
		return [];
	}
	try {
		const parsed = JSON.parse(raw ?? "[]");
		return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : [];
	} catch {
		return [];
	}
}
function muteProject(storage, project) {
	if (storage === void 0) return;
	try {
		storage.setItem(MUTE_KEY, JSON.stringify([.../* @__PURE__ */ new Set([...mutedProjects(storage), project])]));
	} catch (error) {
		console.error(LOG_PREFIX, "could not remember the muted project", error);
	}
}
/** Await a route call; only a local assembly fault rejects, which leaves the outcome unknown. */
async function settle(call) {
	try {
		return await call();
	} catch (error) {
		console.error(LOG_PREFIX, "route call failed before reaching the Harness", error);
		return;
	}
}
/**
* Create the prompt state for one plugin activation.
*
* The Host's answer about the project already encodes whether an index is
* missing, so no filesystem fact is duplicated here. A blank session — the
* "new session" page, which the Host reuses for every "new session" of a
* project — is asked on every visit; a conversation that has started is asked
* once per activation. A muted project, a failed status call, or an indexed
* project publishes nothing.
*
* @param remote - the plugin's two Host routes.
* @param storage - where the muted projects persist; undefined disables muting.
* @returns the observable notice and the actions the entries call.
*/
function createPromptSource(remote, storage) {
	let notice = null;
	let seq = 0;
	const listeners = /* @__PURE__ */ new Set();
	/** Session whose prompt or creation is on screen; a repeated visit of it changes nothing. */
	let shownFor;
	/** Sessions already asked; once one has started it is not asked again on this page. */
	const asked = /* @__PURE__ */ new Set();
	const publish = (next) => {
		if (next?.kind === "prompt") shownFor = next.sessionId;
		else if (next?.kind !== "creating") shownFor = void 0;
		notice = next;
		for (const listener of listeners) listener();
	};
	const check = (sessionId, cwd, blank) => {
		if (shownFor === sessionId || !blank && asked.has(sessionId)) return;
		asked.add(sessionId);
		const project = cwd ?? sessionId;
		if (mutedProjects(storage).includes(project)) return;
		settle(() => remote.status(sessionId)).then((status) => {
			if (status === void 0 || !status.ok) {
				console.error(LOG_PREFIX, `could not read the index state of session ${sessionId}; no index prompt is shown`, status === void 0 ? void 0 : status.error);
				return;
			}
			if (status.value.indexed) return;
			publish({
				kind: "prompt",
				seq: ++seq,
				sessionId,
				project
			});
		});
	};
	const decline = () => {
		publish(null);
	};
	const mute = () => {
		if (notice?.kind === "prompt") muteProject(storage, notice.project);
		publish(null);
	};
	const confirm = async () => {
		if (notice?.kind !== "prompt") return;
		const { sessionId, project } = notice;
		publish({
			kind: "creating",
			seq: ++seq,
			project
		});
		const created = await settle(() => remote.init(sessionId));
		if (created === void 0) publish({
			kind: "failed",
			seq: ++seq,
			message: "the Harness could not be reached"
		});
		else if (!created.ok) publish({
			kind: "failed",
			seq: ++seq,
			message: `${created.error.code}: ${created.error.message}`
		});
		else if (!created.value.ok) publish({
			kind: "failed",
			seq: ++seq,
			message: created.value.message ?? "the Host reported an error"
		});
		else publish({
			kind: "created",
			seq: ++seq
		});
	};
	return {
		observable: {
			getSnapshot: () => notice,
			subscribe: (listener) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			}
		},
		check,
		confirm,
		decline,
		mute
	};
}
// src/client.ts
/**
* Browser half of dsh-codegraph: offering to create a missing index.
*
* The Host serves two routes of this plugin for exactly the sessions whose
* project has no index — one reports that fact, the other creates the index —
* so no filesystem fact is duplicated here. A session-scoped entry inside the
* composer card asks the Host on every visit of a blank session — the "new
* session" page — and once per page of a conversation that has started; while
* the project lacks an index and the user has not muted it, one frame-wide
* `shell.overlay` entry asks whether to create the index, closes itself after
* ten seconds, and calls the init route on "yes"; the Host restores the tool
* and the announcement by itself.
*
* @module dsh-codegraph/client
*/
/** Locale namespace of every visible string here; the dictionaries register under it. */
const NS = "dsh-codegraph";
/** Full-opacity hold before a prompt fades; a choice needs longer than a notice. */
const PROMPT_HOLD_MS = 1e4;
/** Hold of a settled outcome, which offers no choice. */
const OUTCOME_HOLD_MS = 4e3;
/** Fade duration, kept equal to the stylesheet's. */
const FADE_MS = 1e3;
/** Identifies this package's stylesheet tag, the way the Host's own bundles mark theirs. */
const CSS_TAG = "dsh-codegraph/prompt";
const inject = ["slots", "locale"];
const DICTIONARIES = {
	en: {
		"prompt.title": "This project has no CodeGraph index yet. Create one in its root?",
		"prompt.project": "Project: {path}",
		"prompt.create": "Yes",
		"prompt.decline": "No",
		"prompt.mute": "No, don't ask again",
		"prompt.creating": "Creating the CodeGraph index…",
		"prompt.created": "CodeGraph index created. The agent can query it from its next step.",
		"prompt.failed": "The CodeGraph index was not created: {message}"
	},
	zh: {
		"prompt.title": "当前项目还没有 CodeGraph 索引，要在项目根目录创建吗？",
		"prompt.project": "项目：{path}",
		"prompt.create": "是",
		"prompt.decline": "否",
		"prompt.mute": "否，不再提醒",
		"prompt.creating": "正在创建 CodeGraph 索引…",
		"prompt.created": "CodeGraph 索引已创建，agent 从下一步起可以查询它。",
		"prompt.failed": "CodeGraph 索引未创建：{message}"
	}
};
/** Copied from the Host's toast primitive, under this package's own class names. */
const STYLES = `
.dsh-codegraph-toast {
  position: fixed;
  top: 40px;
  left: 50%;
  z-index: 1100;
  pointer-events: none;
  display: flex;
  align-items: center;
  gap: 10px;
  width: max-content;
  max-width: min(720px, calc(100vw - 48px));
  padding: 12px 12px 12px 16px;
  box-sizing: border-box;
  flex-wrap: wrap;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-toast-bg);
  color: var(--dsw-alias-toast-label);
  font-size: 14px;
  line-height: 22px;
  box-shadow: var(--dsw-shadow-lv3);
  transform: translateX(-50%);
  animation:
    dsh-codegraph-toast-in 160ms ease-out,
    dsh-codegraph-toast-fade 1000ms ease var(--dsh-codegraph-hold, 10000ms) forwards;
}

/* A reader who moves focus into the prompt keeps it until they leave again. */
.dsh-codegraph-toast:focus-within {
  animation-play-state: paused;
}

.dsh-codegraph-toast-icon {
  display: grid;
  place-items: center;
  flex: none;
  color: var(--dsw-alias-state-warn-label);
}

.dsh-codegraph-toast-icon.success {
  color: var(--dsw-alias-state-success-primary);
}

.dsh-codegraph-toast-body {
  min-width: 0;
  flex: 1 1 240px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 12px;
}

.dsh-codegraph-toast-text {
  min-width: 0;
}

/* The three choices are compact controls in the Host's own button geometry
   (Button primitive, small size), placed after the sentence. */
.dsh-codegraph-toast-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  margin-left: auto;
  order: 2;
  pointer-events: auto;
}

.dsh-codegraph-button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.dsh-codegraph-button:focus-visible {
  outline: 2px solid var(--dsw-alias-toast-action);
  outline-offset: 2px;
}

.dsh-codegraph-button:active:not(:disabled) {
  transform: translateY(0.5px);
}

.dsh-codegraph-button-primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}

.dsh-codegraph-button-outline {
  background: transparent;
  color: var(--dsw-alias-toast-label);
  /* The toast surface is dark in both themes, so the stroke derives from its label
     rather than from the theme's light-surface border. */
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) color-mix(in srgb, var(--dsw-alias-toast-label) 40%, transparent);
}

@media (hover: hover) {
  .dsh-codegraph-button-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }

  .dsh-codegraph-button-outline:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-toast-label) 12%, transparent);
  }
}

.dsh-codegraph-toast-project {
  flex-basis: 100%;
  order: 3;
  font-size: 12px;
  line-height: 18px;
  opacity: 0.8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@keyframes dsh-codegraph-toast-in {
  from {
    opacity: 0;
    transform: translate(-50%, -6px);
  }

  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}

@keyframes dsh-codegraph-toast-fade {
  to {
    opacity: 0;
    visibility: hidden;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsh-codegraph-toast {
    animation: dsh-codegraph-toast-fade 1000ms ease var(--dsh-codegraph-hold, 10000ms) forwards;
  }
}
`;
function WarningIcon() {
	return (0, react.createElement)("svg", {
		viewBox: "0 0 16 16",
		width: 16,
		height: 16,
		fill: "none",
		"aria-hidden": true
	}, (0, react.createElement)("path", {
		d: "M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z",
		stroke: "currentColor"
	}), (0, react.createElement)("path", {
		d: "M8 4.29199V9.79199",
		stroke: "currentColor"
	}), (0, react.createElement)("path", {
		d: "M8 10.708V11.708",
		stroke: "currentColor"
	}));
}
function SuccessIcon() {
	return (0, react.createElement)("svg", {
		viewBox: "0 0 16 16",
		width: 16,
		height: 16,
		fill: "none",
		"aria-hidden": true
	}, (0, react.createElement)("circle", {
		cx: 8,
		cy: 8,
		r: 6.5,
		stroke: "currentColor"
	}), (0, react.createElement)("path", {
		d: "M4.5 8L7 10.5L11.5 6",
		stroke: "currentColor",
		strokeLinejoin: "round"
	}));
}
/**
* The frame-wide prompt: a question with three choices, then the outcome of the
* chosen creation, each held and faded like the Host's own toast. It closes
* itself after the hold and stays open while the keyboard focus is inside it.
*/
function InitPrompt({ t, useNotice, confirm, decline, mute, dismiss }) {
	const notice = useNotice((current) => current);
	const [focused, setFocused] = (0, react.useState)(false);
	(0, react.useEffect)(() => {
		if (notice === null || notice.kind === "creating" || focused) return;
		const hold = notice.kind === "prompt" ? PROMPT_HOLD_MS : OUTCOME_HOLD_MS;
		const timer = setTimeout(dismiss, hold + FADE_MS);
		return () => {
			clearTimeout(timer);
		};
	}, [
		notice,
		focused,
		dismiss
	]);
	if (notice === null) return null;
	const hold = notice.kind === "prompt" ? PROMPT_HOLD_MS : OUTCOME_HOLD_MS;
	const button = (label, tone, onClick) => (0, react.createElement)("button", {
		type: "button",
		className: `dsh-codegraph-button dsh-codegraph-button-${tone}`,
		onClick
	}, label);
	const project = (path) => (0, react.createElement)("span", {
		className: "dsh-codegraph-toast-project",
		title: path
	}, t("prompt.project", { path }));
	let icon;
	let iconClassName = "dsh-codegraph-toast-icon";
	let text;
	switch (notice.kind) {
		case "prompt":
			icon = (0, react.createElement)(WarningIcon);
			text = (0, react.createElement)(react.Fragment, null, (0, react.createElement)("span", { className: "dsh-codegraph-toast-text" }, t("prompt.title")), project(notice.project), (0, react.createElement)("span", {
				className: "dsh-codegraph-toast-actions",
				role: "group",
				"aria-label": t("prompt.title")
			}, button(t("prompt.create"), "primary", () => {
				confirm();
			}), button(t("prompt.decline"), "outline", decline), button(t("prompt.mute"), "outline", mute)));
			break;
		case "creating":
			icon = (0, react.createElement)(WarningIcon);
			text = (0, react.createElement)(react.Fragment, null, t("prompt.creating"), project(notice.project));
			break;
		case "created":
			icon = (0, react.createElement)(SuccessIcon);
			iconClassName += " success";
			text = t("prompt.created");
			break;
		default:
			icon = (0, react.createElement)(WarningIcon);
			text = t("prompt.failed", { message: notice.message });
	}
	return (0, react_dom.createPortal)((0, react.createElement)("div", {
		className: "dsh-codegraph-toast",
		role: "alert",
		style: { "--dsh-codegraph-hold": `${hold}ms` },
		onFocus: () => {
			setFocused(true);
		},
		onBlur: () => {
			setFocused(false);
		}
	}, (0, react.createElement)("span", {
		className: iconClassName,
		"aria-hidden": true
	}, icon), (0, react.createElement)("span", { className: "dsh-codegraph-toast-body" }, text)), document.body);
}
/**
* Session-scoped trigger under the composer: on each visit of a Session — the
* entry mounts again when the user comes back to it — ask the Host whether to
* prompt for it once the Host has opened it. It renders nothing.
*/
function PromptTrigger({ sessionId, useSession, useSessions, check }) {
	const open = useSession((session) => session.openState === "open");
	const blank = useSession((session) => session.blank);
	const cwd = useSessions((list) => list.byId[sessionId]?.cwd);
	const visited = (0, react.useRef)(void 0);
	(0, react.useEffect)(() => {
		if (!open || visited.current === sessionId) return;
		visited.current = sessionId;
		check(sessionId, cwd, blank);
	}, [
		sessionId,
		open,
		cwd,
		blank,
		check
	]);
	return null;
}
/**
* Register the dictionaries, the frame-wide prompt, and its session trigger.
*
* @param ctx - browser services named by the `inject` declaration.
*/
function apply(ctx) {
	ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), "dsh-codegraph: dictionaries");
	ctx.effect(() => {
		if (document.querySelector(`style[data-plugin-css="${CSS_TAG}"]`) !== null) return () => {};
		const tag = document.createElement("style");
		tag.dataset.plugin = "dsh-codegraph";
		tag.dataset.pluginCss = CSS_TAG;
		tag.textContent = STYLES;
		document.head.appendChild(tag);
		return () => {
			tag.remove();
		};
	}, "dsh-codegraph: prompt styles");
	const storage = typeof localStorage === "undefined" ? void 0 : localStorage;
	const prompt = createPromptSource(createHttpRemote(), storage);
	ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
		name: "shell.overlay",
		id: "codegraph.init-prompt",
		locale: NS,
		inject: () => ({
			hooks: { notice: prompt.observable },
			confirm: prompt.confirm,
			decline: prompt.decline,
			mute: prompt.mute,
			dismiss: prompt.decline
		})
	}, InitPrompt)), "dsh-codegraph: index prompt");
	ctx.effect(() => ctx.slots.inject("conversation.input.overlay", () => ctx.slots.register({
		name: "conversation.input.overlay",
		id: "codegraph.init-prompt-trigger",
		inject: () => ({ check: prompt.check })
	}, PromptTrigger)), "dsh-codegraph: index prompt trigger");
}
exports.NS = NS;
exports.apply = apply;
exports.inject = inject;

return module.exports; } });
//# sourceMappingURL=client.js.map