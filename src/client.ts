/**
 * Browser half of dsh-codegraph: offering to create a missing index.
 *
 * The Host registers the session command `codegraph-init` for exactly the
 * sessions whose project has no index, so its presence in a session's command
 * list is the one fact this half needs. A session-scoped entry inside the
 * composer card asks the Host on every visit of a blank session — the "new
 * session" page — and once per page of a conversation that has started; while
 * the command is offered and
 * the user has not muted the project, one frame-wide `shell.overlay` entry
 * asks whether to create the index, closes itself after ten seconds, and runs
 * the command on "yes" — the command row in the conversation reports the
 * outcome, and the Host restores the tool and the announcement by itself.
 *
 * @module dsh-codegraph/client
 */

import { createElement as h, Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createPromptSource, type MuteStorage, type Notice, type PromptSource } from './client-prompt.ts'

/** Locale namespace of every visible string here; the dictionaries register under it. */
export const NS = 'dsh-codegraph'
/** Full-opacity hold before a prompt fades; a choice needs longer than a notice. */
const PROMPT_HOLD_MS = 10_000
/** Hold of a settled outcome, which offers no choice. */
const OUTCOME_HOLD_MS = 4_000
/** Fade duration, kept equal to the stylesheet's. */
const FADE_MS = 1_000
/** Identifies this package's stylesheet tag, the way the Host's own bundles mark theirs. */
const CSS_TAG = 'dsh-codegraph/prompt'

interface Translate {
  (key: string, params?: Record<string, string | number>): string
}

/** Injected face of the overlay entry. */
interface PromptProps {
  readonly t: Translate
  readonly useNotice: <T>(selector: (notice: Notice | null) => T) => T
  readonly confirm: PromptSource['confirm']
  readonly decline: () => void
  readonly mute: () => void
  readonly dismiss: () => void
}

/** Standard seats and injected face of the session-scoped trigger entry. */
interface TriggerProps {
  readonly sessionId: string
  /** The Session snapshot fields the trigger reads; the Host's snapshot carries more. */
  readonly useSession: <T>(selector: (session: { readonly openState: string; readonly blank: boolean }) => T) => T
  readonly useSessions: <T>(selector: (list: { readonly byId: Readonly<Record<string, { readonly cwd?: string }>> }) => T) => T
  readonly check: PromptSource['check']
}

interface SlotEntry {
  readonly name: string
  readonly id: string
  readonly locale?: string
  readonly inject?: (...args: never[]) => Record<string, unknown>
}

/** The Client services this half uses, named by the `inject` declaration. */
interface ClientContext {
  readonly slots: {
    inject(key: string, callback: () => () => void): () => void
    register(entry: SlotEntry, component: (props: never) => ReactNode): () => void
  }
  readonly locale: { register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void }
  readonly remote: { readonly commands: Parameters<typeof createPromptSource>[0] }
  effect(callback: () => () => void, label?: string): () => void
}

// `remote` grants access to its namespace properties; `remote.commands` waits for the Host's command Remote.
export const inject = ['slots', 'locale', 'remote', 'remote.commands']

const DICTIONARIES: Record<string, Record<string, string>> = {
  en: {
    'prompt.title': 'This project has no CodeGraph index yet. Create one in its root?',
    'prompt.project': 'Project: {path}',
    'prompt.create': 'Yes',
    'prompt.decline': 'No',
    'prompt.mute': "No, don't ask again",
    'prompt.creating': 'Creating the CodeGraph index…',
    'prompt.created': 'CodeGraph index created. The agent can query it from its next step.',
    'prompt.failed': 'The CodeGraph index was not created: {message}',
  },
  zh: {
    'prompt.title': '当前项目还没有 CodeGraph 索引，要在项目根目录创建吗？',
    'prompt.project': '项目：{path}',
    'prompt.create': '是',
    'prompt.decline': '否',
    'prompt.mute': '否，不再提醒',
    'prompt.creating': '正在创建 CodeGraph 索引…',
    'prompt.created': 'CodeGraph 索引已创建，agent 从下一步起可以查询它。',
    'prompt.failed': 'CodeGraph 索引未创建：{message}',
  },
}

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
`

function WarningIcon(): ReactNode {
  return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', 'aria-hidden': true },
    h('path', { d: 'M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z', stroke: 'currentColor' }),
    h('path', { d: 'M8 4.29199V9.79199', stroke: 'currentColor' }),
    h('path', { d: 'M8 10.708V11.708', stroke: 'currentColor' }))
}

function SuccessIcon(): ReactNode {
  return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', 'aria-hidden': true },
    h('circle', { cx: 8, cy: 8, r: 6.5, stroke: 'currentColor' }),
    h('path', { d: 'M4.5 8L7 10.5L11.5 6', stroke: 'currentColor', strokeLinejoin: 'round' }))
}

/**
 * The frame-wide prompt: a question with three choices, then the outcome of the
 * chosen creation, each held and faded like the Host's own toast. It closes
 * itself after the hold and stays open while the keyboard focus is inside it.
 */
function InitPrompt({ t, useNotice, confirm, decline, mute, dismiss }: PromptProps): ReactNode {
  const notice = useNotice(current => current)
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    if (notice === null || notice.kind === 'creating' || focused) return
    const hold = notice.kind === 'prompt' ? PROMPT_HOLD_MS : OUTCOME_HOLD_MS
    const timer = setTimeout(dismiss, hold + FADE_MS)
    return () => { clearTimeout(timer) }
  }, [notice, focused, dismiss])
  if (notice === null) return null

  const hold = notice.kind === 'prompt' ? PROMPT_HOLD_MS : OUTCOME_HOLD_MS
  const button = (label: string, tone: 'primary' | 'outline', onClick: () => void): ReactNode =>
    h('button', { type: 'button', className: `dsh-codegraph-button dsh-codegraph-button-${tone}`, onClick }, label)
  const project = (path: string): ReactNode =>
    h('span', { className: 'dsh-codegraph-toast-project', title: path }, t('prompt.project', { path }))
  let icon: ReactNode
  let iconClassName = 'dsh-codegraph-toast-icon'
  let text: ReactNode
  switch (notice.kind) {
    case 'prompt':
      icon = h(WarningIcon)
      text = h(Fragment, null,
        h('span', { className: 'dsh-codegraph-toast-text' }, t('prompt.title')),
        project(notice.project),
        h('span', { className: 'dsh-codegraph-toast-actions', role: 'group', 'aria-label': t('prompt.title') },
          button(t('prompt.create'), 'primary', () => { void confirm() }),
          button(t('prompt.decline'), 'outline', decline),
          button(t('prompt.mute'), 'outline', mute)))
      break
    case 'creating':
      icon = h(WarningIcon)
      text = h(Fragment, null, t('prompt.creating'), project(notice.project))
      break
    case 'created':
      icon = h(SuccessIcon)
      iconClassName += ' success'
      text = t('prompt.created')
      break
    default:
      icon = h(WarningIcon)
      text = t('prompt.failed', { message: notice.message })
  }

  return createPortal(
    h('div', {
      className: 'dsh-codegraph-toast',
      role: 'alert',
      style: { '--dsh-codegraph-hold': `${hold}ms` } as CSSProperties,
      onFocus: () => { setFocused(true) },
      onBlur: () => { setFocused(false) },
    },
      h('span', { className: iconClassName, 'aria-hidden': true }, icon),
      h('span', { className: 'dsh-codegraph-toast-body' }, text)),
    document.body,
  )
}

/**
 * Session-scoped trigger under the composer: on each visit of a Session — the
 * entry mounts again when the user comes back to it — ask the Host whether to
 * prompt for it once the Host has opened it. It renders nothing.
 */
function PromptTrigger({ sessionId, useSession, useSessions, check }: TriggerProps): null {
  const open = useSession(session => session.openState === 'open')
  // "New session" reuses the blank Session of its project, so the blank flag, not
  // a fresh Session id, is what tells a return to the new-session page apart.
  const blank = useSession(session => session.blank)
  const cwd = useSessions(list => list.byId[sessionId]?.cwd)
  // One ask per visit: the Host re-synchronizing the event stream, or the first
  // prompt turning the Session into a conversation, must not ask again.
  const visited = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!open || visited.current === sessionId) return
    visited.current = sessionId
    check(sessionId, cwd, blank)
  }, [sessionId, open, cwd, blank, check])
  return null
}

/**
 * Register the dictionaries, the frame-wide prompt, and its session trigger.
 *
 * @param ctx - browser services named by the `inject` declaration.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'dsh-codegraph: dictionaries')
  // One stylesheet per page, marked like the Host's own bundles mark theirs; a second
  // activation of this package reuses the tag instead of stacking another copy.
  ctx.effect(() => {
    if (document.querySelector(`style[data-plugin-css="${CSS_TAG}"]`) !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-codegraph'
    tag.dataset.pluginCss = CSS_TAG
    tag.textContent = STYLES
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dsh-codegraph: prompt styles')
  const storage: MuteStorage | undefined = typeof localStorage === 'undefined' ? undefined : localStorage
  const prompt = createPromptSource(ctx.remote.commands, storage)
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'codegraph.init-prompt', locale: NS,
    inject: () => ({
      hooks: { notice: prompt.observable },
      confirm: prompt.confirm,
      decline: prompt.decline,
      mute: prompt.mute,
      dismiss: prompt.decline,
    }),
  }, InitPrompt)), 'dsh-codegraph: index prompt')
  // The overlay hole of the composer card renders with every bound Session, in the blank
  // "new session" state as much as inside a conversation; the entry itself draws nothing.
  ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'codegraph.init-prompt-trigger',
    inject: () => ({ check: prompt.check }),
  }, PromptTrigger)), 'dsh-codegraph: index prompt trigger')
}
