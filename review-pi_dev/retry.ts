// Pi extension: retry every failed LLM request sent through the model runtime of pi, for
// every model of every provider, except cancellations and context overflows, which pi
// handles itself. The "llmRetries" setting is the budget in seconds for the sum of the
// delays between the attempts of one request, 111 by default, and 0 turns the extension
// off. As in go-lib-ci, the delay starts at 1 second, grows by 1 second every 3 retries
// up to 7 seconds, stays there for 3 more retries and starts over. The extension replaces
// stream and streamSimple of the runtime instance, which the model registry keeps in a
// field private to TypeScript only: the requests of the agent, compaction and branch
// summary go there, and PI WEB, which ignores provider registrations after its start,
// leaves these methods alone. Events of an attempt reach the agent live: only the first
// "start" is passed on and the error of a failed attempt is not, so the next attempt
// replaces the partial message. Pi modules are imported by name at runtime, so the
// linters need no pi packages and the types below describe only the fields used here.
// cspell:ignore earendil
declare function setTimeout (handler: () => void, ms: number): unknown
declare function clearTimeout (id: unknown): void
interface Signal {
  aborted: boolean
  addEventListener: (type: 'abort', listener: () => void) => void
  removeEventListener: (type: 'abort', listener: () => void) => void
}
interface Model {
  id: string
  api: string
  provider: string
  contextWindow?: number
}
interface Options {
  signal?: Signal
  sessionId?: string
}
interface Message {
  role: 'assistant'
  content: unknown[]
  api: string
  provider: string
  model: string
  usage: unknown
  stopReason: string
  errorMessage?: string
  timestamp: number
}
interface StreamEvent {
  type: string
  reason?: string
  error?: Message
}
interface Stream extends AsyncIterable<StreamEvent> {
  push: (event: StreamEvent) => void
}
type StreamFunction = (model: Model, context: unknown, options?: Options) => Stream
interface Compat {
  createAssistantMessageEventStream: () => Stream
  isContextOverflow: (message: Message, contextWindow?: number) => boolean
}
// The key is the same for every load of this module, so a load after /reload, or in
// another session of PI WEB, which shares one runtime among its sessions, finds the
// interception of an earlier load and joins it instead of intercepting again. Change
// the version once the shape of the hook changes.
const HOOK: unique symbol = Symbol.for('review-pi_dev.retry.runtime.v1')
// How a load recognized a request of its session.
type Claim = 'session' | 'signal'
// A load of any version of this module that joined the interception. Loads of commit
// 9409057 have neither claim nor serve, and each serves every request handed to it.
interface Load {
  request: (base: StreamFunction, model: Model, context: unknown,
    options: Options | undefined) => Stream
  claim?: (options: Options | undefined) => Claim | undefined
  serve?: (base: StreamFunction, model: Model, context: unknown,
    options: Options | undefined, claim: Claim | undefined) => Stream
}
type Owner = Required<Load>
const isOwner = (load: Load): load is Owner =>
  typeof load.claim === 'function' && typeof load.serve === 'function'
// Every version hands a request to the last active load, so that each request has one
// load whatever versions share the runtime, and without one the request goes to the
// runtime without retries.
interface Hook {
  readonly loads: Load[]
}
interface Runtime {
  stream: StreamFunction
  streamSimple: StreamFunction
  [HOOK]?: Hook
}
interface Context {
  modelRegistry: object
  sessionManager: {
    getSessionId: () => string
  }
}
interface PiRetry {
  enabled?: unknown
  provider?: {
    maxRetries?: unknown
  }
}
type Settings = Record<string, unknown>
interface UpdateEvent {
  assistantMessageEvent: object
}
// session_before_compact or session_before_tree.
interface OperationEvent {
  signal?: unknown
}
type Operation = 'compaction' | 'tree'
type Level = 'warning' | 'error'
// The notice of an entry, as PI WEB and the renderer below read it.
interface Notice {
  text: string
  level: Level
  details?: string
}
interface Theme {
  fg: (color: string, text: string) => string
}
type Renderer = (entry: { data?: unknown }, options: { expanded: boolean },
  theme: Theme) => object | undefined
// The part of @earendil-works/pi-tui used by the renderer.
interface Tui {
  Text: new (text: string, paddingX: number, paddingY: number) => object
}
interface Api {
  on: <T>(name: string, handler: (event: T, ctx: Context) => void) => void
  events: {
    emit: (channel: string, data: unknown) => void
  }
  appendEntry: (customType: string, data: unknown) => void
  // Pi has entry renderers since 0.80.4.
  registerEntryRenderer?: (customType: string, renderer: Renderer) => void
}
// Module names are kept in constants, so TypeScript does not look for their types.
const COMPAT = '@earendil-works/pi-ai/compat'
const AGENT = '@earendil-works/pi-coding-agent'
const TUI = '@earendil-works/pi-tui'
const FS = 'node:fs'
const PATH = 'node:path'
const CUSTOM_TYPE = 'llm-retry'
// Lengths in code points: the details stay within the 64 KiB in UTF-8 that PI WEB shows.
const SHORT_LIMIT = 200
const DETAILS_LIMIT = 16000
const DEFAULT_BUDGET = 111
// Backoff of go-lib-ci in seconds.
const INITIAL_DELAY = 1
const DELAY_STEP = 1
const STEP_RETRIES = 3
const MAX_DELAY = 7
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}
// Resolve after the delay or once the request is aborted.
async function sleep (ms: number, signal?: Signal): Promise<void> {
  return await new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done)
  })
}
// The setting is a string from the "env<NAME>" placeholder or a number from JSON.
function budgetOf (value: unknown): number {
  if (value === undefined) return DEFAULT_BUDGET
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d+$/.test(text) ||
    !Number.isSafeInteger(Number(text))) {
    const shown = String(JSON.stringify(value))
    throw new Error(`llmRetries must be a non-negative integer, got ${shown}`)
  }
  return Number(text)
}
// Delay in seconds before the retry with the given number, counted from 1: the delay
// grows by DELAY_STEP every STEP_RETRIES retries up to MAX_DELAY, stays there for one
// more block of retries and then starts over from INITIAL_DELAY.
function delayOf (retry: number): number {
  const cycle = (Math.floor(MAX_DELAY / DELAY_STEP) + 1) * STEP_RETRIES
  const block = Math.floor(((retry - 1) % cycle) / STEP_RETRIES)
  return Math.min(block * DELAY_STEP + INITIAL_DELAY, MAX_DELAY)
}
// Cut the text to the limit in code points, so no surrogate pair is split.
function cut (text: string, limit: number): string {
  let count = 0
  let end = 0
  let head = 0
  // At most limit + 1 points are visited, whatever the length of the text.
  for (const point of text) {
    if (count === limit) return `${text.slice(0, head)}…`
    if (count === limit - 1) head = end
    end += point.length
    count++
  }
  return text
}
// The error squeezed into one line for the text of an entry, control characters
// counted as spaces, so escape sequences of an external program do not reach the TUI.
function shortOf (error: string): string {
  const line = error.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return cut(line === '' ? 'no details' : line, SHORT_LIMIT)
}
// The text without the whitespace between the tokens of JSON, the strings untouched.
function squeezed (text: string): string {
  const parts: string[] = []
  let quoted = false
  let escaped = false
  let from = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') {
      quoted = true
    } else if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      parts.push(text.slice(from, index))
      from = index + 1
    }
  }
  parts.push(text.slice(from))
  return parts.join('')
}
// Pi puts the body of a provider error after its status and cuts a long body, so the JSON
// is laid out only when the text from the first bracket parses whole.
function detailsOf (error: string): string {
  const start = error.search(/[[{]/)
  if (start < 0) return error
  try {
    const candidate = error.slice(start)
    const value = JSON.parse(candidate) as unknown
    // A JSON round trip changes big integers, repeated keys, numeric keys, and the
    // spelling of numbers and strings, so the layout may change only whitespace.
    // Stringify throws on JSON nested deeper than its stack.
    if (squeezed(candidate) !== JSON.stringify(value)) return error
    const json = JSON.stringify(value, null, 2)
    const head = error.slice(0, start)
    return head === '' ? json : `${head}\n${json}`
  } catch {
    return error
  }
}
// The notice of an entry of another shape is skipped instead of breaking the TUI.
function rendererOf (tui: Tui): Renderer {
  return (entry, options, theme) => {
    const notice = (entry.data as { notice?: unknown } | null | undefined)?.notice
    if (typeof notice !== 'object' || notice === null) return undefined
    const { text, level, details } = notice as Record<string, unknown>
    if (typeof text !== 'string' || text === '') return undefined
    const color = level === 'warning' || level === 'error' ? level : 'muted'
    const lines = [theme.fg(color, `${CUSTOM_TYPE}: ${text}`)]
    if (options.expanded && typeof details === 'string' && details !== '') {
      // No spread: the arguments of a call are limited, and the details are not.
      for (const line of details.split(/\r?\n/)) {
        lines.push(theme.fg('dim', line.replace(/(?!\t)\p{Cc}/gu, '')))
      }
    }
    return new tui.Text(lines.join('\n'), 1, 0)
  }
}
// Retries of pi itself would multiply the attempts made here.
function checkPiRetries (value: unknown): void {
  const retry = (typeof value === 'object' && value !== null ? value : {}) as PiRetry
  const limit = retry.provider?.maxRetries
  const multiplied = limit !== undefined && !(typeof limit === 'number' && limit <= 0)
  if (retry.enabled !== false || multiplied) {
    throw new Error('llmRetries needs retry.enabled: false and ' +
      'retry.provider.maxRetries unset or not above 0 in settings.json')
  }
}
// The runtime of the model registry, private to TypeScript only, so a release of pi may
// drop or rename it.
function runtimeOf (registry: object): Runtime {
  const runtime = (registry as { runtime?: Partial<Runtime> }).runtime
  if (typeof runtime?.stream !== 'function' ||
    typeof runtime.streamSimple !== 'function') {
    throw new Error('llmRetries found no runtime with stream and streamSimple in the ' +
      'model registry of pi, so requests are not retried')
  }
  return runtime as Runtime
}
// The hook of the runtime, intercepting its streams by the first load that asks for it.
// The methods of the runtime run with the runtime as this.
function hookOf (runtime: Runtime): Hook {
  const existing = runtime[HOOK]
  if (existing !== undefined) return existing
  const hook: Hook = { loads: [] }
  Object.defineProperty(runtime, HOOK, { value: hook })
  for (const name of ['stream', 'streamSimple'] as const) {
    const method = runtime[name]
    const base: StreamFunction = (model, context, options) =>
      method.call(runtime, model, context, options)
    runtime[name] = (model, context, options) => {
      const load = hook.loads.at(-1)
      return load === undefined
        ? base(model, context, options)
        : load.request(base, model, context, options)
    }
  }
  return hook
}
// Shared state of all requests of one load of the extension: the retry budget and the
// assistant events already handled by the extensions loaded before this one, log.ts
// among them.
class Retries implements Owner {
  readonly compat: Compat
  readonly budget: number
  private readonly pi: Api
  private active = true
  private loads: Load[] | undefined
  private context: Context | undefined
  private session: string | undefined
  private readonly signals = new Map<Operation, WeakSet<object>>()
  private readonly handled = new WeakSet<object>()
  private readonly waiters = new Map<object, () => void>()
  constructor (pi: Api, compat: Compat, budget: number) {
    this.pi = pi
    this.compat = compat
    this.budget = budget
  }

  // Extensions get message events one after another, so once this handler sees an
  // event, the handlers of the extensions loaded earlier are done with it.
  handle (event: object): void {
    this.handled.add(event)
    this.waiters.get(event)?.()
    this.waiters.delete(event)
  }

  // Wait until the event is handled or the timer ends: streams outside the agent loop,
  // like compaction, never become message events.
  async settle (event: object | undefined, timer: Promise<void>): Promise<void> {
    if (event === undefined || this.handled.has(event)) return
    const handled = new Promise<void>((resolve) => this.waiters.set(event, resolve))
    await Promise.race([handled, timer])
    this.waiters.delete(event)
  }

  // The pi of an ended session is stale, so requests finishing later stay silent. A
  // session that ended without session_shutdown leaves its requests to an earlier load.
  notify (data: object): void {
    if (!this.active) return
    try {
      this.pi.events.emit('review:retry', data)
    } catch {
      this.detach()
    }
  }

  record (data: object): void {
    if (!this.active) return
    try {
      this.pi.appendEntry(CUSTOM_TYPE, data)
    } catch {
      // A stale pi or a failed write of the session file must not stop the retries.
    }
  }

  // Join the interception of the runtime of the session as its last active load.
  attach (ctx: Context): void {
    if (!this.active || this.loads !== undefined) return
    const loads = hookOf(runtimeOf(ctx.modelRegistry)).loads
    this.session = ctx.sessionManager.getSessionId()
    this.context = ctx
    this.loads = loads
    loads.push(this)
  }

  // Leave the interception when the session ends: after /reload the runtime is the same,
  // but the pi of this load is stale.
  detach (): void {
    this.active = false
    const index = this.loads?.indexOf(this) ?? -1
    if (index >= 0) this.loads?.splice(index, 1)
  }

  // Pi passes the signal of the event to the requests of the operation, whose session
  // ids are random.
  remember (operation: Operation, signal: unknown): void {
    if (typeof signal !== 'object' || signal === null) return
    const signals = this.signals.get(operation) ?? new WeakSet<object>()
    signals.add(signal)
    this.signals.set(operation, signals)
  }

  // The events at the end of an operation carry no signal. A failed branch summary has
  // no such event, but the weak set does not keep its signal alive.
  forget (operation: Operation): void {
    this.signals.delete(operation)
  }

  // A load whose pi went stale without session_shutdown leaves the interception here.
  // A request with a signal of an operation waits for no message event, whatever its
  // session id.
  claim (options: Options | undefined): Claim | undefined {
    const signal = options?.signal
    let claim: Claim | undefined
    if (signal !== undefined &&
      [...this.signals.values()].some((signals) => signals.has(signal))) {
      claim = 'signal'
    } else if (this.session !== undefined && options?.sessionId === this.session) {
      claim = 'session'
    }
    if (claim === undefined || !this.alive()) return undefined
    return claim
  }

  // The context of a replaced or reloaded session throws on every field.
  private alive (): boolean {
    try {
      this.context?.sessionManager.getSessionId()
    } catch {
      this.detach()
    }
    return this.active
  }

  // The last load of the session of the request serves it, found by the signal of the
  // operation first, and the last active load serves a request without one.
  request (base: StreamFunction, model: Model, context: unknown,
    options: Options | undefined): Stream {
    const claims = [...(this.loads ?? [])].reverse().filter(isOwner)
      .map((load) => ({ load, claim: load.claim(options) }))
    const owner = claims.find(({ claim }) => claim === 'signal') ??
      claims.find(({ claim }) => claim === 'session')
    if (owner !== undefined) {
      return owner.load.serve(base, model, context, options, owner.claim)
    }
    if (this.active) return this.serve(base, model, context, options, undefined)
    // This load went stale and left the interception while it looked for the owner.
    const last = this.loads?.at(-1)
    return last === undefined
      ? base(model, context, options)
      : last.request(base, model, context, options)
  }

  serve (base: StreamFunction, model: Model, context: unknown,
    options: Options | undefined, claim: Claim | undefined): Stream {
    return new RetryingRequest(this, base, model, context, options, claim).start()
  }
}
// One LLM request: its attempts reach the agent through a single stream.
class RetryingRequest {
  private readonly retries: Retries
  private readonly base: StreamFunction
  private readonly model: Model
  private readonly context: unknown
  private readonly options: Options | undefined
  private readonly claim: Claim | undefined
  private readonly stream: Stream
  private started = false
  private last: object | undefined
  constructor (retries: Retries, base: StreamFunction, model: Model, context: unknown,
    options: Options | undefined, claim: Claim | undefined) {
    this.retries = retries
    this.base = base
    this.model = model
    this.context = context
    this.options = options
    this.claim = claim
    this.stream = retries.compat.createAssistantMessageEventStream()
  }

  start (): Stream {
    void this.run().catch((error: unknown) => { this.finish(this.failure(error)) })
    return this.stream
  }

  private async run (): Promise<void> {
    let waited = 0
    for (let retry = 1; ; retry++) {
      const failure = await this.attempt()
      if (failure === undefined) return
      const error = failure.errorMessage ?? 'no details'
      const delay = delayOf(retry)
      if (!this.retryable(failure)) {
        this.finish(failure)
        return
      }
      // Stop once the next delay would push the sum of the delays past the budget.
      if (waited + delay > this.retries.budget) {
        this.record('error', error, retry, delay, waited)
        this.finish(failure)
        return
      }
      const timer = sleep(delay * 1000, this.options?.signal)
      // The notice must follow the events of the failed attempt in the log. Requests
      // recognized by their signal, like compaction, never become message events.
      if (this.claim !== 'signal') await this.retries.settle(this.last, timer)
      if (this.aborted()) {
        this.finish(this.abort(failure))
        return
      }
      this.retries.notify({ error, retry, delay, waited, budget: this.retries.budget })
      this.record('warning', error, retry, delay, waited)
      await timer
      if (this.aborted()) {
        this.finish(this.abort(failure))
        return
      }
      waited += delay
    }
  }

  // Pass the events of one attempt on and return its failure, or undefined when it
  // succeeded. Only the first start reaches the agent, so a later attempt replaces the
  // partial message instead of adding another one.
  private async attempt (): Promise<Message | undefined> {
    try {
      for await (const event of this.base(this.model, this.context, this.options)) {
        if (event.type === 'error') return event.error ?? this.failure('no details')
        if (event.type === 'start') {
          if (this.started) continue
          this.started = true
        } else if (event.type !== 'done') {
          this.last = event
        }
        this.stream.push(event)
        if (event.type === 'done') return undefined
      }
    } catch (error) {
      return this.failure(error)
    }
    return this.failure('stream ended without a result')
  }

  // Only a request recognized by a load writes entries, to the session of that load.
  private record (level: Level, error: string, retry: number, delay: number,
    waited: number): void {
    if (this.claim === undefined) return
    const budget = this.retries.budget
    try {
      const text = String(error)
      const short = shortOf(text)
      const next = level === 'warning'
        ? `, retry ${retry} in ${delay}s, `
        : `, no retry ${retry} in ${delay}s: `
      const left = `${budget - waited}s of ${budget}s budget left`
      const notice: Notice = { text: `${short}${next}${left}`, level }
      const details = cut(detailsOf(text), DETAILS_LIMIT)
      if (details !== short && details !== '') notice.details = details
      this.retries.record({ notice, error, retry, delay, waited, budget })
    } catch {
      // A provider may break the type of errorMessage, and only the entry is lost then.
    }
  }

  private aborted (): boolean {
    return this.options?.signal?.aborted === true
  }

  private retryable (failure: Message): boolean {
    if (this.aborted() || failure.stopReason === 'aborted') return false
    return !this.retries.compat.isContextOverflow(failure, this.model.contextWindow)
  }

  private abort (failure: Message): Message {
    return { ...failure, stopReason: 'aborted', errorMessage: 'Request was aborted' }
  }

  // Error message for a stream that threw instead of reporting its error.
  private failure (error: unknown): Message {
    return {
      role: 'assistant',
      content: [],
      api: this.model.api,
      provider: this.model.provider,
      model: this.model.id,
      usage: ZERO_USAGE,
      stopReason: this.aborted() ? 'aborted' : 'error',
      errorMessage: error instanceof Error ? error.message : String(error),
      timestamp: Date.now()
    }
  }

  private finish (failure: Message): void {
    const reason = failure.stopReason === 'aborted' ? 'aborted' : 'error'
    this.stream.push({ type: 'error', reason, error: failure })
  }
}
// Check the settings and subscribe to the events; kept apart from the imports for tests.
export function install (pi: Api, compat: Compat, settings: Settings, tui?: Tui): void {
  // The renderer shows the entries written earlier with the retries off as well.
  if (tui !== undefined && typeof pi.registerEntryRenderer === 'function') {
    try {
      pi.registerEntryRenderer(CUSTOM_TYPE, rendererOf(tui))
    } catch {
      // Without the renderer the TUI hides the entries, and the retries go on.
    }
  }
  const budget = budgetOf(settings.llmRetries)
  if (budget === 0) return
  checkPiRetries(settings.retry)
  const retries = new Retries(pi, compat, budget)
  pi.on<UpdateEvent>('message_update', (event) => {
    retries.handle(event.assistantMessageEvent)
  })
  pi.on<OperationEvent>('session_before_compact', (event) => {
    retries.remember('compaction', event.signal)
  })
  pi.on<unknown>('session_compact', () => { retries.forget('compaction') })
  pi.on<unknown>('session_compact_failed', () => { retries.forget('compaction') })
  pi.on<OperationEvent>('session_before_tree', (event) => {
    retries.remember('tree', event.signal)
  })
  pi.on<unknown>('session_tree', () => { retries.forget('tree') })
  pi.on<unknown>('session_start', (_event, ctx) => { retries.attach(ctx) })
  pi.on<unknown>('session_shutdown', () => { retries.detach() })
}
export default async function (pi: Api): Promise<void> {
  const compat = await import(COMPAT) as Compat
  const { getAgentDir } = await import(AGENT) as { getAgentDir: () => string }
  const { readFileSync } = await import(FS) as {
    readFileSync: (path: string, encoding: 'utf8') => string
  }
  const { join } = await import(PATH) as { join: (...parts: string[]) => string }
  const text = readFileSync(join(getAgentDir(), 'settings.json'), 'utf8')
  // The entries are written without the TUI module as well.
  const tui = await import(TUI).catch(() => undefined) as Tui | undefined
  install(pi, compat, JSON.parse(text) as Settings, tui)
}
