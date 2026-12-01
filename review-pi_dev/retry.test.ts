// Tests of retry.ts with a fake pi, model runtime and timers, without LLM requests:
// node --test review-pi_dev/retry.test.ts
// cspell:ignore mboom
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { install } from './retry.ts'
type Pi = Parameters<typeof install>[0]
type Compat = Parameters<typeof install>[1]
type Tui = NonNullable<Parameters<typeof install>[3]>
interface Failure {
  role: 'assistant'
  stopReason: string
  errorMessage: string
}
interface Event {
  type: string
  reason?: string
  delta?: string
  error?: Failure
}
interface Model {
  id: string
  api: string
  provider: string
  contextWindow?: number
}
interface Notice {
  error: string
  retry: number
  delay: number
  waited: number
  budget: number
}
interface Entry {
  notice: { text: string, level: string, details?: string }
  error: string
  retry: number
  delay: number
  waited: number
  budget: number
}
interface Call {
  kind: string
  model: Model
  context: unknown
  options: unknown
}
type Handler = (event: unknown, ctx: unknown) => void
type Renderer = (entry: { data?: unknown }, options: { expanded: boolean },
  theme: { fg: (color: string, text: string) => string }) => unknown
// Another copy of the module, as a load after /reload imports it anew, kept in a
// constant, so TypeScript does not look for it.
const COPY = './retry.ts?copy'
const terminal = (event: Event): boolean =>
  event.type === 'done' || event.type === 'error'
// Stream that ends after its terminal event, like the event streams of pi.
class FakeStream implements AsyncIterable<Event> {
  private readonly queue: Event[] = []
  private wake: (() => void) | undefined
  private closed = false
  push (event: Event): void {
    if (this.closed) return
    this.closed = terminal(event)
    this.queue.push(event)
    this.wake?.()
    this.wake = undefined
  }

  async * [Symbol.asyncIterator] (): AsyncGenerator<Event> {
    for (;;) {
      const event = this.queue.shift()
      if (event === undefined) {
        await new Promise<void>((resolve) => { this.wake = resolve })
        continue
      }
      yield event
      if (terminal(event)) return
    }
  }
}
const compat = {
  createAssistantMessageEventStream: () => new FakeStream(),
  isContextOverflow: (message: Failure) => message.errorMessage === 'overflow'
} as unknown as Compat
const failed = (errorMessage: string, stopReason = 'error'): Event[] => [
  { type: 'start' },
  { type: 'text_delta', delta: errorMessage },
  {
    type: 'error',
    reason: stopReason === 'aborted' ? 'aborted' : 'error',
    error: { role: 'assistant', stopReason, errorMessage }
  }
]
// A request that fails before it is sent, as an unknown provider in pi does.
const rejected = (errorMessage: string): Event[] => [{
  type: 'error',
  reason: 'error',
  error: { role: 'assistant', stopReason: 'error', errorMessage }
}]
const succeeded = (): Event[] => [
  { type: 'start' },
  { type: 'text_delta', delta: 'answer' },
  { type: 'done', reason: 'stop' }
]
function streamOf (events: Event[]): FakeStream {
  const stream = new FakeStream()
  for (const event of events) stream.push(event)
  return stream
}
const modelOf = (provider: string, api = 'openai-completions'): Model =>
  ({ id: `${provider}-${api}`, api, provider, contextWindow: 1000 })
// Model runtime with its methods on the prototype, as ModelRuntime of pi has them: its
// streams fail with the given outcomes and then succeed, and complete goes through this.
class FakeRuntime {
  readonly calls: Call[] = []
  readonly outcomes: Event[][]
  constructor (outcomes: Event[][] = []) {
    this.outcomes = outcomes
  }

  stream (model: Model, context: unknown, options?: unknown): FakeStream {
    return this.run('stream', model, context, options)
  }

  streamSimple (model: Model, context: unknown, options?: unknown): FakeStream {
    return this.run('streamSimple', model, context, options)
  }

  complete (model: Model, context: unknown, options?: unknown): FakeStream {
    return this.stream(model, context, options)
  }

  private run (kind: string, model: Model, context: unknown,
    options: unknown): FakeStream {
    this.calls.push({ kind, model, context, options })
    return streamOf(this.outcomes.shift() ?? succeeded())
  }
}
// Context of the handlers of a load, which throws once its pi is stale, as in pi.
class FakeContext {
  private readonly pi: FakePi
  constructor (pi: FakePi) {
    this.pi = pi
  }

  get modelRegistry (): object {
    return this.pi.registry
  }

  get sessionManager (): { getSessionId: () => string } {
    if (this.pi.stale) throw new Error('This extension ctx is stale')
    return { getSessionId: () => this.pi.id }
  }
}
// Pi of one load of the extension in its own session, whose model registry holds the
// runtime.
class FakePi {
  readonly handlers = new Map<string, Handler[]>()
  readonly notices: Notice[] = []
  readonly entries: Entry[] = []
  readonly renderers = new Map<string, Renderer>()
  readonly id: string
  registry: object
  stale = false
  failing = false
  readonly events = {
    emit: (channel: string, data: unknown): void => {
      if (this.stale) throw new Error('This extension ctx is stale')
      assert.equal(channel, 'review:retry')
      this.notices.push(data as Notice)
    }
  }

  constructor (runtime: unknown, id = randomUUID()) {
    this.id = id
    this.registry = { runtime }
  }

  on (name: string, handler: Handler): void {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler])
  }

  appendEntry (customType: string, data: unknown): void {
    if (this.stale) throw new Error('This extension ctx is stale')
    if (this.failing) throw new Error('no space left on device')
    assert.equal(customType, 'llm-retry')
    this.entries.push(data as Entry)
  }

  registerEntryRenderer (customType: string, renderer: Renderer): void {
    this.renderers.set(customType, renderer)
  }

  sendMessage (): void {
    throw new Error('the extension must not send messages')
  }

  sendUserMessage (): void {
    throw new Error('the extension must not send user messages')
  }

  fire (name: string, event: unknown = { type: name }): void {
    const ctx = new FakeContext(this)
    for (const handler of this.handlers.get(name) ?? []) handler(event, ctx)
  }
}
const settings = (llmRetries?: unknown): Record<string, unknown> =>
  ({ llmRetries, retry: { enabled: false, provider: { maxRetries: 0 } } })
// Install the extension for a session that uses the runtime.
function started (runtime: FakeRuntime, llmRetries?: unknown): FakePi {
  const pi = new FakePi(runtime)
  install(pi as unknown as Pi, compat, settings(llmRetries))
  pi.fire('session_start')
  return pi
}
const tick = async (): Promise<void> => {
  await new Promise((resolve) => setImmediate(resolve))
}
// Read the stream to its end, moving the fake clock on while it waits.
async function collect (stream: AsyncIterable<Event>): Promise<Event[]> {
  const events: Event[] = []
  const reading = (async () => {
    for await (const event of stream) events.push(event)
    return true
  })()
  for (let step = 0; !await Promise.race([reading, tick().then(() => false)]); step++) {
    if (step > 10000) throw new Error('the stream never ended')
    mock.timers.tick(1000)
  }
  return events
}
const ask = async (runtime: FakeRuntime, context: unknown = {}): Promise<Event[]> =>
  await collect(runtime.streamSimple(modelOf('omni'), context))
const HOOK = Symbol.for('review-pi_dev.retry.runtime.v1')
type Base = (model: Model, context: unknown, options?: unknown) => FakeStream
interface Load {
  request: (base: Base, model: Model, context: unknown, options?: unknown) => FakeStream
}
const loadsOf = (runtime: FakeRuntime): Load[] =>
  (runtime as unknown as Record<symbol, { loads: Load[] }>)[HOOK].loads
// Intercept the streams of the runtime as commit 9409057 does.
function intercept9409057 (runtime: FakeRuntime): Load[] {
  const hook = { loads: [] as Load[] }
  Object.defineProperty(runtime, HOOK, { value: hook })
  for (const name of ['stream', 'streamSimple'] as const) {
    const base: Base = runtime[name].bind(runtime)
    runtime[name] = (model: Model, context: unknown, options?: unknown): FakeStream => {
      const load = hook.loads.at(-1)
      return load === undefined
        ? base(model, context, options)
        : load.request(base, model, context, options)
    }
  }
  return hook.loads
}
// A load of commit 9409057 knows nothing of sessions and serves every request handed to
// it, here with the given number of retries and without delays.
function load9409057 (retries: number): Load & { served: number } {
  const load: Load & { served: number } = {
    served: 0,
    request: (base, model, context, options) => {
      load.served++
      const stream = new FakeStream()
      void (async () => {
        for (let attempt = 0; ; attempt++) {
          const events: Event[] = []
          for await (const event of base(model, context, options)) events.push(event)
          if (events.at(-1)?.type === 'done' || attempt === retries) {
            for (const event of events) stream.push(event)
            return
          }
        }
      })()
      return stream
    }
  }
  return load
}
mock.timers.enable({ apis: ['setTimeout'] })
test('retries streamSimple of the runtime with the arguments as they are', async () => {
  const runtime = new FakeRuntime([failed('boom')])
  const pi = started(runtime)
  const model = modelOf('codex', 'openai-codex-responses')
  const context = { messages: [] }
  const options = {
    apiKey: 'key',
    headers: { 'x-test': '1' },
    signal: new AbortController().signal
  }
  const events = await collect(runtime.streamSimple(model, context, options))
  assert.deepEqual(events.map((event) => event.type),
    ['start', 'text_delta', 'text_delta', 'done'])
  assert.equal(runtime.calls.length, 2)
  for (const call of runtime.calls) {
    assert.equal(call.kind, 'streamSimple')
    assert.equal(call.model, model)
    assert.equal(call.context, context)
    assert.equal(call.options, options)
  }
  assert.deepEqual(pi.notices,
    [{ error: 'boom', retry: 1, delay: 1, waited: 0, budget: 111 }])
})
test('retries stream of the runtime and the methods calling it', async () => {
  const runtime = new FakeRuntime([failed('a'), succeeded(), failed('b')])
  const pi = started(runtime)
  const options = { apiKey: 'key' }
  assert.equal((await collect(runtime.stream(modelOf('omni'), {}, options))).at(-1)?.type,
    'done')
  assert.equal((await collect(runtime.complete(modelOf('omni'), {}))).at(-1)?.type,
    'done')
  assert.deepEqual(runtime.calls.map((call) => call.kind),
    ['stream', 'stream', 'stream', 'stream'])
  assert.equal(runtime.calls[0].options, options)
  assert.deepEqual(pi.notices.map((notice) => notice.error), ['a', 'b'])
})
test('retries a request that fails before it is sent', async () => {
  const runtime = new FakeRuntime([rejected('Unknown provider: omni')])
  const pi = started(runtime)
  const events = await ask(runtime)
  assert.deepEqual(events.map((event) => event.type), ['start', 'text_delta', 'done'])
  assert.equal(runtime.calls.length, 2)
  assert.deepEqual(pi.notices.map((notice) => notice.error), ['Unknown provider: omni'])
})
test('a load without session_start leaves the runtime alone', () => {
  const runtime = new FakeRuntime()
  install(new FakePi(runtime) as unknown as Pi, compat, settings())
  assert.equal(Object.hasOwn(runtime, 'stream'), false)
  assert.equal(Object.hasOwn(runtime, 'streamSimple'), false)
})
test('later loads join the interception of the runtime instead of repeating it',
  async () => {
    const runtime = new FakeRuntime(Array.from({ length: 10 }, () => failed('boom')))
    const first = started(runtime, 3)
    const { stream, streamSimple } = runtime
    assert.equal(Object.hasOwn(runtime, 'streamSimple'), true)
    const second = started(runtime, 3)
    second.fire('session_start')
    assert.equal(runtime.stream, stream)
    assert.equal(runtime.streamSimple, streamSimple)
    assert.equal((await ask(runtime)).at(-1)?.type, 'error')
    assert.equal(runtime.calls.length, 4)
    assert.equal(first.notices.length, 0)
    assert.equal(second.notices.length, 3)
  })
test('a load of another copy of the module joins the same interception', async () => {
  const copy = await import(COPY) as { install: typeof install }
  const runtime = new FakeRuntime([failed('a'), succeeded(), failed('b')])
  const first = started(runtime)
  const { streamSimple } = runtime
  const second = new FakePi(runtime)
  copy.install(second as unknown as Pi, compat, settings())
  second.fire('session_start')
  assert.equal(runtime.streamSimple, streamSimple)
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  second.fire('session_shutdown')
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 4)
  assert.deepEqual(second.notices.map((notice) => notice.error), ['a'])
  assert.deepEqual(first.notices.map((notice) => notice.error), ['b'])
})
test('session_shutdown hands the requests to the previous active load', async () => {
  const runtime = new FakeRuntime([failed('a'), succeeded(), failed('b'), failed('c')])
  const first = started(runtime)
  const second = started(runtime)
  second.fire('session_shutdown')
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  assert.deepEqual(first.notices.map((notice) => notice.error), ['a'])
  first.fire('session_shutdown')
  const events = await ask(runtime)
  assert.equal(events.at(-1)?.type, 'error')
  assert.equal(events.at(-1)?.error?.errorMessage, 'b')
  assert.equal(runtime.calls.length, 3)
  assert.equal(second.notices.length, 0)
  assert.equal(first.notices.length, 1)
  const third = started(runtime)
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  assert.deepEqual(third.notices.map((notice) => notice.error), ['c'])
})
test('a request keeps its load when the session ends during the request', async () => {
  const outcome = failed('a')
  const runtime = new FakeRuntime([outcome, failed('b')])
  const first = started(runtime)
  const second = started(runtime)
  const stream = runtime.streamSimple(modelOf('omni'), {})
  await tick()
  second.fire('message_update', { assistantMessageEvent: outcome[1] })
  await tick()
  assert.equal(second.notices.length, 1)
  second.fire('session_shutdown')
  assert.equal((await collect(stream)).at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 3)
  assert.equal(second.notices.length, 1)
  assert.equal(first.notices.length, 0)
})
test('a load whose pi went stale leaves the requests to the previous one', async () => {
  const runtime = new FakeRuntime([failed('a'), succeeded(), failed('c')])
  const first = started(runtime)
  const second = started(runtime)
  second.stale = true
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 2)
  assert.equal(first.notices.length, 0)
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  assert.deepEqual(first.notices.map((notice) => notice.error), ['c'])
})
test('session_start fails without a runtime with streams in the model registry', () => {
  for (const registry of [{}, { runtime: null }, { runtime: { stream: () => {} } }]) {
    const pi = new FakePi(undefined)
    pi.registry = registry
    install(pi as unknown as Pi, compat, settings())
    assert.throws(() => { pi.fire('session_start') }, /no runtime with stream/)
  }
})
test('spends the default budget of 111 seconds on the sum of the delays', async () => {
  const runtime = new FakeRuntime(Array.from({ length: 40 }, () => failed('boom')))
  const pi = started(runtime)
  const events = await ask(runtime)
  assert.deepEqual(pi.notices.map((notice) => notice.delay), [1, 1, 1, 2, 2, 2, 3, 3, 3,
    4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 7, 7, 7, 7, 1, 1, 1, 2])
  assert.deepEqual(pi.notices.map((notice) => notice.retry),
    Array.from({ length: 28 }, (_, index) => index + 1))
  assert.equal(pi.notices.at(-1)?.waited, 108)
  assert.equal(runtime.calls.length, 29)
  assert.equal(events.filter((event) => event.type === 'start').length, 1)
  assert.equal(events.filter(terminal).length, 1)
  const last = events.at(-1)
  assert.equal(last?.type, 'error')
  assert.equal(last?.reason, 'error')
  assert.equal(last?.error?.errorMessage, 'boom')
})
test('stops before a delay that would pass the budget', async () => {
  const cases: Array<[unknown, number]> = [[3, 3], ['4', 3], [5, 4]]
  for (const [budget, retries] of cases) {
    const runtime = new FakeRuntime(Array.from({ length: 10 }, () => failed('boom')))
    const pi = started(runtime, budget)
    const events = await ask(runtime)
    assert.equal(pi.notices.length, retries)
    assert.equal(runtime.calls.length, retries + 1)
    assert.equal(events.at(-1)?.type, 'error')
  }
})
test('passes overflows and cancellations on without retries', async () => {
  const cases: Array<[Event[], string]> = [
    [failed('overflow'), 'error'],
    [failed('stopped', 'aborted'), 'aborted']
  ]
  for (const [outcome, reason] of cases) {
    const runtime = new FakeRuntime([outcome])
    const pi = started(runtime)
    const events = await ask(runtime)
    assert.equal(runtime.calls.length, 1)
    assert.equal(pi.notices.length, 0)
    assert.equal(events.at(-1)?.reason, reason)
  }
})
test('a cancellation ends the wait before the next attempt', async () => {
  const runtime = new FakeRuntime([failed('boom'), failed('boom')])
  const pi = started(runtime)
  const controller = new AbortController()
  const stream = runtime.streamSimple(modelOf('omni'), {}, { signal: controller.signal })
  await tick()
  controller.abort()
  const events = await collect(stream)
  assert.equal(runtime.calls.length, 1)
  assert.equal(pi.notices.length, 0)
  const last = events.at(-1)
  assert.equal(last?.reason, 'aborted')
  assert.equal(last?.error?.errorMessage, 'Request was aborted')
})
test('parallel requests keep their own budget and counters', async () => {
  const runtime = new FakeRuntime()
  const x = {}
  const y = {}
  const outcomes = new Map<unknown, Event[][]>([
    [x, [failed('x'), failed('x')]],
    [y, [failed('y')]]
  ])
  runtime.streamSimple = (_model, context) =>
    streamOf(outcomes.get(context)?.shift() ?? succeeded())
  const pi = started(runtime)
  await Promise.all([ask(runtime, x), ask(runtime, y)])
  const counters = (error: string): number[][] => pi.notices
    .filter((notice) => notice.error === error)
    .map((notice) => [notice.retry, notice.waited])
  assert.deepEqual(counters('x'), [[1, 0], [2, 1]])
  assert.deepEqual(counters('y'), [[1, 0]])
})
test('the notice follows message_update of the failed attempt', async () => {
  const outcome = failed('boom')
  const runtime = new FakeRuntime([outcome])
  const pi = started(runtime)
  const stream = runtime.streamSimple(modelOf('omni'), {})
  await tick()
  assert.equal(pi.notices.length, 0)
  pi.fire('message_update', { assistantMessageEvent: outcome[1] })
  await tick()
  assert.equal(pi.notices.length, 1)
  const events = await collect(stream)
  assert.equal(events.at(-1)?.type, 'done')
})
test('works without listeners of review:retry, as without log.ts', async () => {
  const runtime = new FakeRuntime([failed('boom')])
  const pi = started(runtime)
  pi.events.emit = () => {}
  assert.equal((await ask(runtime)).at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 2)
})
test('llmRetries 0 turns the extension off and invalid settings fail', () => {
  const off = new FakePi(new FakeRuntime())
  install(off as unknown as Pi, compat, { llmRetries: 0 })
  assert.equal(off.handlers.size, 0)
  for (const value of [-1, 1.5, '1.5', '', null, true]) {
    assert.throws(() => {
      install(new FakePi(new FakeRuntime()) as unknown as Pi, compat, settings(value))
    }, /llmRetries must be a non-negative integer/)
  }
  for (const retry of [undefined, { enabled: true },
    { enabled: false, provider: { maxRetries: 2 } }]) {
    assert.throws(() => {
      install(new FakePi(new FakeRuntime()) as unknown as Pi, compat,
        { llmRetries: 5, retry })
    }, /retry\.enabled: false/)
  }
})
test('a request with a session id goes to the load of that session', async () => {
  const outcome = failed('a')
  const runtime = new FakeRuntime([outcome])
  const first = started(runtime)
  const second = started(runtime)
  const stream = runtime.streamSimple(modelOf('omni'), {}, { sessionId: first.id })
  await tick()
  second.fire('message_update', { assistantMessageEvent: outcome[1] })
  await tick()
  assert.equal(first.notices.length, 0)
  first.fire('message_update', { assistantMessageEvent: outcome[1] })
  await tick()
  assert.deepEqual(first.notices.map((notice) => notice.error), ['a'])
  assert.equal(runtime.calls.length, 1)
  assert.equal((await collect(stream)).at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 2)
  assert.equal(second.notices.length, 0)
})
test('a request with the signal of a compaction or branch summary goes to its load',
  async () => {
    const operations = [
      ['session_before_compact', 'session_compact'],
      ['session_before_compact', 'session_compact_failed'],
      ['session_before_tree', 'session_tree']
    ]
    for (const [before, after] of operations) {
      for (const owned of ['random', 'first', 'second']) {
        const runtime = new FakeRuntime([failed('a'), succeeded(), failed('a'),
          succeeded(), failed('b')])
        const first = started(runtime)
        const second = started(runtime)
        const { signal } = new AbortController()
        first.fire(before, { type: before, signal })
        const sessionId = { random: randomUUID(), first: first.id, second: second.id }
        const options = { sessionId: sessionId[owned as keyof typeof sessionId], signal }
        const stream = runtime.streamSimple(modelOf('omni'), {}, options)
        await tick()
        // The notice follows the failure without message_update, before the delay ends.
        assert.deepEqual(first.notices.map((notice) => notice.error), ['a'])
        assert.equal(runtime.calls.length, 1)
        assert.equal((await collect(stream)).at(-1)?.type, 'done')
        // The operation makes more requests before its end event, all of one load.
        const again = runtime.streamSimple(modelOf('omni'), {}, options)
        assert.equal((await collect(again)).at(-1)?.type, 'done')
        assert.deepEqual(first.notices.map((notice) => notice.error), ['a', 'a'])
        first.fire(after)
        const late = runtime.streamSimple(modelOf('omni'), {}, { signal })
        assert.equal((await collect(late)).at(-1)?.type, 'done')
        assert.deepEqual(first.notices.map((notice) => notice.error), ['a', 'a'])
        assert.deepEqual(second.notices.map((notice) => notice.error), ['b'])
      }
    }
  })
test('of loads of one session the last serves a request with its id', async () => {
  const runtime = new FakeRuntime([failed('a')])
  const first = started(runtime)
  // The same session connected twice has one id in both loads.
  const second = new FakePi(runtime, first.id)
  install(second as unknown as Pi, compat, settings())
  second.fire('session_start')
  const options = { sessionId: first.id }
  const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 2)
  assert.deepEqual(second.notices.map((notice) => notice.error), ['a'])
  assert.equal(first.notices.length, 0)
})
test('of loads of one session the last serves a request with a signal', async () => {
  for (const before of ['session_before_compact', 'session_before_tree']) {
    for (const owned of ['random', 'session']) {
      const runtime = new FakeRuntime([failed('a')])
      const first = started(runtime)
      const second = new FakePi(runtime, first.id)
      install(second as unknown as Pi, compat, settings())
      second.fire('session_start')
      const { signal } = new AbortController()
      // Both loads of the session get the event and remember the same signal.
      first.fire(before, { type: before, signal })
      second.fire(before, { type: before, signal })
      const sessionId = owned === 'random' ? randomUUID() : first.id
      const options = { sessionId, signal }
      const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
      assert.equal(events.at(-1)?.type, 'done')
      assert.equal(runtime.calls.length, 2)
      assert.deepEqual(second.notices.map((notice) => notice.error), ['a'])
      assert.equal(first.notices.length, 0)
    }
  }
})
test('a request without an owner goes to the last active load', async () => {
  const runtime = new FakeRuntime([failed('a'), succeeded(), failed('b'), succeeded(),
    failed('c'), succeeded(), failed('d')])
  const first = started(runtime)
  const off = new FakePi(runtime)
  install(off as unknown as Pi, compat, settings(0))
  off.fire('session_start')
  const second = started(runtime)
  const compaction = new AbortController().signal
  first.fire('session_before_compact',
    { type: 'session_before_compact', signal: compaction })
  const requests = [undefined, { sessionId: randomUUID() },
    { signal: new AbortController().signal }, { sessionId: off.id }]
  for (const options of requests) {
    const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
    assert.equal(events.at(-1)?.type, 'done')
  }
  assert.deepEqual(second.notices.map((notice) => notice.error), ['a', 'b', 'c', 'd'])
  assert.equal(first.notices.length, 0)
})
test('a request spends the budget of the load of its session', async () => {
  const runtime = new FakeRuntime(Array.from({ length: 10 }, () => failed('boom')))
  const first = started(runtime, 3)
  const second = started(runtime, 111)
  const options = { sessionId: first.id }
  const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
  assert.equal(events.at(-1)?.type, 'error')
  assert.equal(runtime.calls.length, 4)
  assert.deepEqual(first.notices.map((notice) => notice.budget), [3, 3, 3])
  assert.equal(second.notices.length, 0)
})
test('a request of an ended session goes to the last active load', async () => {
  for (const last of [false, true]) {
    for (const stale of [false, true]) {
      const runtime = new FakeRuntime([failed('a')])
      const first = started(runtime)
      const second = started(runtime)
      const [owner, other] = last ? [second, first] : [first, second]
      if (stale) owner.stale = true
      else owner.fire('session_shutdown')
      const options = { sessionId: owner.id }
      const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
      assert.equal(events.at(-1)?.type, 'done')
      assert.equal(runtime.calls.length, 2)
      assert.equal(owner.notices.length, 0)
      assert.deepEqual(other.notices.map((notice) => notice.error), ['a'])
    }
  }
})
test('a load of another copy of the module serves the requests of its session',
  async () => {
    const copy = await import(COPY) as { install: typeof install }
    const runtime = new FakeRuntime([failed('a')])
    const first = new FakePi(runtime)
    copy.install(first as unknown as Pi, compat, settings())
    first.fire('session_start')
    const second = started(runtime)
    const options = { sessionId: first.id }
    const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
    assert.equal(events.at(-1)?.type, 'done')
    assert.deepEqual(first.notices.map((notice) => notice.error), ['a'])
    assert.equal(second.notices.length, 0)
  })
test('the interception of commit 9409057 and new loads serve a request once',
  async () => {
    const failures = (): Event[][] => Array.from({ length: 10 }, () => failed('boom'))
    // The old interception comes first, and new loads join it: the last of them gets
    // the request of the first one from the old interception.
    const before = new FakeRuntime(failures())
    const old = load9409057(1)
    intercept9409057(before).push(old)
    const { streamSimple } = before
    const first = started(before, 3)
    const last = started(before)
    assert.equal(before.streamSimple, streamSimple)
    const options = { sessionId: first.id }
    const events = await collect(before.streamSimple(modelOf('omni'), {}, options))
    assert.equal(events.at(-1)?.type, 'error')
    assert.equal(before.calls.length, 4)
    assert.equal(first.notices.length, 3)
    assert.equal(last.notices.length, 0)
    assert.equal(old.served, 0)
    // A new load comes first, and a load of the old commit joins its interception.
    const after = new FakeRuntime(failures())
    const early = started(after, 3)
    const joined = load9409057(1)
    loadsOf(after).push(joined)
    const own = { sessionId: early.id }
    const served = await collect(after.streamSimple(modelOf('omni'), {}, own))
    assert.equal(served.at(-1)?.type, 'error')
    assert.equal(after.calls.length, 2)
    assert.equal(joined.served, 1)
    assert.equal(early.notices.length, 0)
  })
// Text that pi-tui would wrap and print, here kept as it is.
class FakeText {
  readonly text: string
  constructor (text: string, paddingX: number, paddingY: number) {
    assert.deepEqual([paddingX, paddingY], [1, 0])
    this.text = text
  }
}
const tui = { Text: FakeText } as unknown as Tui
const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` }
// Ask as the agent of the session of the load does.
async function own (runtime: FakeRuntime, pi: FakePi, context = {}): Promise<Event[]> {
  const options = { sessionId: pi.id }
  return await collect(runtime.streamSimple(modelOf('omni'), context, options))
}
// The renderer of the entries, as pi gets it.
function rendererOf (): Renderer {
  const pi = new FakePi(new FakeRuntime())
  install(pi as unknown as Pi, compat, settings(1), tui)
  const render = pi.renderers.get('llm-retry')
  assert.notEqual(render, undefined)
  return render as Renderer
}
// The entry of a single failure with the given text, read from a fresh load.
async function entryOf (errorMessage: string): Promise<Entry> {
  const runtime = new FakeRuntime([failed(errorMessage)])
  const pi = started(runtime)
  assert.equal((await own(runtime, pi)).at(-1)?.type, 'done')
  assert.equal(pi.entries.length, 1)
  assert.equal(pi.entries[0].error, errorMessage)
  return pi.entries[0]
}
test('writes an entry to the session of a request for every failure with a retry',
  async () => {
    const runtime = new FakeRuntime([failed('boom'), failed('boom'), failed('boom')])
    const pi = started(runtime)
    assert.equal((await own(runtime, pi)).at(-1)?.type, 'done')
    assert.deepEqual(pi.entries, [0, 1, 2].map((waited) => ({
      notice: {
        text: `boom, retry ${waited + 1} in 1s, ${111 - waited}s of 111s budget left`,
        level: 'warning'
      },
      error: 'boom',
      retry: waited + 1,
      delay: 1,
      waited,
      budget: 111
    })))
    assert.deepEqual(pi.notices, pi.entries.map((entry) => ({
      error: entry.error,
      retry: entry.retry,
      delay: entry.delay,
      waited: entry.waited,
      budget: entry.budget
    })))
  })
test('writes 28 warnings with the default budget and an error before pi gets it',
  async () => {
    const runtime = new FakeRuntime(Array.from({ length: 40 }, () => failed('boom')))
    const pi = started(runtime)
    const stream = runtime.streamSimple(modelOf('omni'), {}, { sessionId: pi.id })
    let written = -1
    const events = await collect((async function * () {
      for await (const event of stream) {
        if (event.type === 'error') written = pi.entries.length
        yield event
      }
    })())
    assert.equal(runtime.calls.length, 29)
    assert.equal(events.at(-1)?.error?.errorMessage, 'boom')
    assert.equal(written, 29)
    assert.deepEqual(pi.entries.slice(0, 28).map((entry) => entry.notice.level),
      Array.from({ length: 28 }, () => 'warning'))
    assert.deepEqual(pi.entries.at(-1), {
      notice: { text: 'boom, no retry 29 in 2s: 1s of 111s budget left', level: 'error' },
      error: 'boom',
      retry: 29,
      delay: 2,
      waited: 110,
      budget: 111
    })
    assert.equal(pi.notices.length, 28)
  })
test('writes no entries for cancellations, overflows and requests without an owner',
  async () => {
    for (const outcome of [failed('overflow'), failed('stopped', 'aborted')]) {
      const runtime = new FakeRuntime([failed('boom'), outcome])
      const pi = started(runtime)
      assert.notEqual((await own(runtime, pi)).at(-1)?.type, 'done')
      assert.deepEqual(pi.entries.map((entry) => entry.notice.level), ['warning'])
      const first = new FakeRuntime([outcome])
      const alone = started(first)
      await own(first, alone)
      assert.equal(alone.entries.length, 0)
    }
    // A cancellation before the entry and another one during the delay after it.
    for (const update of [false, true]) {
      const outcome = failed('boom')
      const runtime = new FakeRuntime([outcome, failed('boom')])
      const pi = started(runtime)
      const controller = new AbortController()
      const options = { sessionId: pi.id, signal: controller.signal }
      const stream = runtime.streamSimple(modelOf('omni'), {}, options)
      await tick()
      if (update) pi.fire('message_update', { assistantMessageEvent: outcome[1] })
      await tick()
      controller.abort()
      assert.equal((await collect(stream)).at(-1)?.reason, 'aborted')
      assert.equal(pi.entries.length, update ? 1 : 0)
    }
    // Requests without an owner and a request of an ended session.
    const runtime = new FakeRuntime([failed('a'), succeeded(), failed('b'), succeeded(),
      failed('c'), succeeded(), failed('d')])
    const ended = started(runtime)
    ended.fire('session_shutdown')
    const first = started(runtime)
    const second = started(runtime)
    const requests = [undefined, { sessionId: randomUUID() },
      { signal: new AbortController().signal }, { sessionId: ended.id }]
    for (const options of requests) {
      const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
      assert.equal(events.at(-1)?.type, 'done')
    }
    assert.equal(second.notices.length, 4)
    for (const pi of [ended, first, second]) assert.equal(pi.entries.length, 0)
  })
test('no error entry for a cancellation or an overflow once the budget is spent',
  async () => {
    for (const outcome of [failed('overflow'), failed('stopped', 'aborted')]) {
      const runtime = new FakeRuntime([failed('boom'), outcome])
      const pi = started(runtime, 1)
      assert.notEqual((await own(runtime, pi)).at(-1)?.type, 'done')
      assert.equal(runtime.calls.length, 2)
      assert.deepEqual(pi.entries.map((entry) => entry.notice.level), ['warning'])
    }
  })
test('a load of commit 9409057 leaves no entries once it is last in the interception',
  async () => {
    const failures = (): Event[][] => Array.from({ length: 10 }, () => failed('boom'))
    const before = new FakeRuntime(failures())
    intercept9409057(before).push(load9409057(1))
    const first = started(before, 3)
    started(before)
    assert.equal((await own(before, first)).at(-1)?.type, 'error')
    assert.deepEqual(first.entries.map((entry) => entry.notice.level),
      ['warning', 'warning', 'warning', 'error'])
    const after = new FakeRuntime(failures())
    const early = started(after, 3)
    loadsOf(after).push(load9409057(1))
    assert.equal((await own(after, early)).at(-1)?.type, 'error')
    assert.equal(early.entries.length, 0)
  })
test('the entry goes to the session that owns the request among two loads',
  async () => {
    const runtime = new FakeRuntime([failed('a'), succeeded(), failed('b')])
    const first = started(runtime)
    const second = started(runtime)
    assert.equal((await own(runtime, first)).at(-1)?.type, 'done')
    assert.deepEqual(first.entries.map((entry) => entry.error), ['a'])
    const { signal } = new AbortController()
    first.fire('session_before_compact', { type: 'session_before_compact', signal })
    const options = { sessionId: randomUUID(), signal }
    const events = await collect(runtime.streamSimple(modelOf('omni'), {}, options))
    assert.equal(events.at(-1)?.type, 'done')
    assert.deepEqual(first.entries.map((entry) => entry.error), ['a', 'b'])
    assert.equal(second.entries.length, 0)
  })
test('the entry comes before the delay ends', async () => {
  // After message_update for the agent, at once for a signal and an early failure.
  for (const kind of ['agent', 'signal', 'rejected']) {
    const outcome = kind === 'rejected' ? rejected('boom') : failed('boom')
    const runtime = new FakeRuntime([outcome])
    const pi = started(runtime)
    const { signal } = new AbortController()
    pi.fire('session_before_tree', { type: 'session_before_tree', signal })
    const options = kind === 'signal' ? { signal } : { sessionId: pi.id }
    const stream = runtime.streamSimple(modelOf('omni'), {}, options)
    await tick()
    assert.equal(pi.entries.length, kind === 'agent' ? 0 : 1)
    pi.fire('message_update', { assistantMessageEvent: outcome.at(1) ?? {} })
    await tick()
    assert.equal(pi.entries.length, 1)
    assert.equal(runtime.calls.length, 1)
    assert.equal((await collect(stream)).at(-1)?.type, 'done')
  }
})
test('keeps the context of the model as it is', async () => {
  const runtime = new FakeRuntime([failed('a'), failed('b')])
  const pi = started(runtime)
  const context = { messages: [{ role: 'user', content: 'hi' }] }
  const copy: unknown = JSON.parse(JSON.stringify(context))
  assert.equal((await own(runtime, pi, context)).at(-1)?.type, 'done')
  assert.equal(pi.entries.length, 2)
  assert.equal(pi.handlers.has('context'), false)
  assert.equal(runtime.calls.length, 3)
  for (const call of runtime.calls) assert.equal(call.context, context)
  assert.deepEqual(context, copy)
})
test('installs and writes entries whatever happens to the renderer', async () => {
  const missing = new FakePi(new FakeRuntime([failed('a')]))
  Object.assign(missing, { registerEntryRenderer: undefined })
  const broken = new FakePi(new FakeRuntime([failed('b')]))
  broken.registerEntryRenderer = () => { throw new Error('no renderers') }
  const without = new FakePi(new FakeRuntime([failed('c')]))
  const loads = [[missing, tui], [broken, tui], [without, undefined]] as const
  for (const [pi, loaded] of loads) {
    install(pi as unknown as Pi, compat, settings(), loaded)
    pi.fire('session_start')
    const runtime = (pi.registry as { runtime: FakeRuntime }).runtime
    assert.equal((await own(runtime, pi)).at(-1)?.type, 'done')
    assert.equal(pi.entries.length, 1)
    assert.equal(pi.renderers.size, 0)
  }
})
test('a failed entry keeps the retries and review:retry', async () => {
  const runtime = new FakeRuntime([failed('a'), failed('b')])
  const pi = started(runtime)
  pi.failing = true
  assert.equal((await own(runtime, pi)).at(-1)?.type, 'done')
  assert.equal(runtime.calls.length, 3)
  assert.deepEqual(pi.notices.map((notice) => notice.error), ['a', 'b'])
  const last = new FakeRuntime(Array.from({ length: 5 }, () => failed('c')))
  const spent = started(last, 1)
  spent.failing = true
  assert.equal((await own(last, spent)).at(-1)?.error?.errorMessage, 'c')
  assert.equal(last.calls.length, 2)
  assert.equal(spent.entries.length, 0)
  // Error messages out of their type still give entries and retries.
  const odd = new FakeRuntime([failed(42 as unknown as string),
    failed({ code: 500 } as unknown as string)])
  const typed = started(odd)
  assert.equal((await own(odd, typed)).at(-1)?.type, 'done')
  assert.equal(odd.calls.length, 3)
  assert.equal(typed.notices.length, 2)
  assert.deepEqual(typed.entries.map((entry) => entry.notice.text), [
    '42, retry 1 in 1s, 111s of 111s budget left',
    '[object Object], retry 2 in 1s, 110s of 111s budget left'
  ])
})
test('squeezes the error into one short line and keeps it whole in the details',
  async () => {
    const lines = await entryOf('line one\n  line two\tend\n')
    assert.equal(lines.notice.text,
      'line one line two end, retry 1 in 1s, 111s of 111s budget left')
    assert.equal(lines.notice.details, 'line one\n  line two\tend\n')
    const long = await entryOf('x'.repeat(300))
    assert.equal(long.notice.text.split(',')[0], `${'x'.repeat(199)}…`)
    assert.equal(long.notice.details, 'x'.repeat(300))
    const wide = await entryOf('😀'.repeat(300))
    assert.equal(wide.notice.text.split(',')[0], `${'😀'.repeat(199)}…`)
    const huge = await entryOf('y'.repeat(20000))
    assert.equal(huge.notice.details, `${'y'.repeat(15999)}…`)
    const short = await entryOf('boom')
    assert.equal('details' in short.notice, false)
    const empty = await entryOf('')
    assert.equal(empty.notice.text, 'no details, retry 1 in 1s, 111s of 111s budget left')
    assert.equal('details' in empty.notice, false)
    const blank = await entryOf(' \n\t')
    assert.equal(blank.notice.text, 'no details, retry 1 in 1s, 111s of 111s budget left')
    assert.equal(blank.notice.details, ' \n\t')
  })
test('lays out JSON in the details once it parses whole', async () => {
  const cases = [
    ['{"error":{"message":"bad","code":400}}',
      '{\n  "error": {\n    "message": "bad",\n    "code": 400\n  }\n}'],
    [' {"a":1}', ' \n{\n  "a": 1\n}'],
    ['400: {"error":"bad"}', '400: \n{\n  "error": "bad"\n}'],
    ['429 {"error":"slow"}', '429 \n{\n  "error": "slow"\n}'],
    ['Provider failed: [{"a":1}]', 'Provider failed: \n[\n  {\n    "a": 1\n  }\n]']
  ]
  for (const [error, details] of cases) {
    const entry = await entryOf(error)
    assert.equal(entry.notice.details, details)
    assert.equal(entry.notice.text,
      `${error.trim()}, retry 1 in 1s, 111s of 111s budget left`)
  }
  const spaced = await entryOf('429  {"error":"busy"}')
  assert.equal(spaced.notice.details, '429  \n{\n  "error": "busy"\n}')
  assert.equal(spaced.notice.text.split(',')[0], '429 {"error":"busy"}')
})
test('leaves the details as they are unless the layout changes only whitespace',
  async () => {
    const errors = ['429 {"id":9007199254740993}', '{"n":1e400}', '{"2":1,"1":2}',
      '{"a":1,"a":2}', '{"v":1.0}', '{"s":"\\u00e9"}']
    for (const error of errors) {
      const entry = await entryOf(error)
      assert.equal('details' in entry.notice, false, error)
      assert.equal(entry.notice.text.split(', retry')[0], error)
    }
    const multiline = '429\n{\n  "id": 9007199254740993\n}'
    assert.equal((await entryOf(multiline)).notice.details, multiline)
    const quoted = await entryOf('{ "a" : "x \\" y\\\\", "b" : [ 1 , 2 ] }')
    assert.equal(quoted.notice.details,
      '{\n  "a": "x \\" y\\\\",\n  "b": [\n    1,\n    2\n  ]\n}')
  })
test('leaves the details as they are unless JSON parses whole', async () => {
  const cut = `400: {"error":"${'x'.repeat(3990)}... [truncated 25 chars]`
  assert.equal((await entryOf(cut)).notice.details, cut)
  for (const error of ['400 {"a":1} retry later', 'failed [code 7]', '"quoted"', '42']) {
    assert.equal('details' in (await entryOf(error)).notice, false)
  }
  // Nesting too deep for the stack leaves the error as it is, or laid out in full.
  const deep = `${'['.repeat(100000)}${']'.repeat(100000)}`
  const details = (await entryOf(deep)).notice.details ?? ''
  assert.equal(Array.from(details).length, 16000)
})
test('control characters of the error stay out of the line of the TUI', async () => {
  const error = '\u001b[31mboom\u001b[0m'
  const entry = await entryOf(error)
  assert.equal(entry.notice.text,
    '[31mboom [0m, retry 1 in 1s, 111s of 111s budget left')
  assert.equal(entry.notice.details, error)
  assert.equal(entry.error, error)
  const render = rendererOf()
  const data = { notice: { text: 't', level: 'warning', details: 'a\u001b[2Kb\tc' } }
  const text = (render({ data }, { expanded: true }, theme) as FakeText).text
  assert.equal(text, '<warning>llm-retry: t</warning>\n<dim>a[2Kb\tc</dim>')
})
test('renders details of any number of lines', () => {
  const details = Array.from({ length: 200000 }, () => 'line').join('\n')
  const data = { notice: { text: 't', level: 'warning', details } }
  const text = (rendererOf()({ data }, { expanded: true }, theme) as FakeText).text
  assert.equal(text.split('\n').length, 200001)
})
test('a very long error is cut by code points', async () => {
  const plain = await entryOf('z'.repeat(3000000))
  assert.equal(plain.notice.text.split(',')[0], `${'z'.repeat(199)}…`)
  assert.equal(plain.notice.details, `${'z'.repeat(15999)}…`)
  const wide = await entryOf('😀'.repeat(2000000))
  assert.equal(wide.notice.text.split(',')[0], `${'😀'.repeat(199)}…`)
  assert.equal(wide.notice.details, `${'😀'.repeat(15999)}…`)
})
test('renders an entry as one line and its details once expanded', async () => {
  const pi = new FakePi(new FakeRuntime([failed('a'), failed('a')]))
  install(pi as unknown as Pi, compat, settings(1), tui)
  pi.fire('session_start')
  const runtime = (pi.registry as { runtime: FakeRuntime }).runtime
  assert.equal((await own(runtime, pi)).at(-1)?.type, 'error')
  const render = pi.renderers.get('llm-retry')
  assert.notEqual(render, undefined)
  const textOf = (data: unknown, expanded: boolean): string | undefined =>
    (render?.({ data }, { expanded }, theme) as FakeText | undefined)?.text
  const [warning, error] = pi.entries
  assert.equal(textOf(warning, false),
    '<warning>llm-retry: a, retry 1 in 1s, 1s of 1s budget left</warning>')
  assert.equal(textOf(error, true),
    '<error>llm-retry: a, no retry 2 in 1s: 0s of 1s budget left</error>')
  const details = { notice: { text: 't', level: 'warning', details: 'one\ntwo' } }
  assert.equal(textOf(details, false), '<warning>llm-retry: t</warning>')
  assert.equal(textOf(details, true),
    '<warning>llm-retry: t</warning>\n<dim>one</dim>\n<dim>two</dim>')
  const crlf = { notice: { text: 't', level: 'warning', details: 'one\r\ntwo\nthree' } }
  assert.equal(textOf(crlf, true),
    '<warning>llm-retry: t</warning>\n<dim>one</dim>\n<dim>two</dim>\n<dim>three</dim>')
  assert.equal(textOf(crlf, false), '<warning>llm-retry: t</warning>')
  assert.equal(textOf({ notice: { text: 't' } }, true), '<muted>llm-retry: t</muted>')
  for (const data of [undefined, null, 'text', {}, { notice: null }, { notice: 'x' },
    { notice: { text: '' } }, { notice: { text: 5 } }]) {
    assert.equal(textOf(data, true), undefined)
  }
  const off = new FakePi(new FakeRuntime())
  install(off as unknown as Pi, compat, { llmRetries: 0 }, tui)
  assert.equal(off.handlers.size, 0)
  assert.equal(off.renderers.size, 1)
})
