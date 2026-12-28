import { afterEach, describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import plugin from "../src/index.js"

type HookEvent = {
  kind?: string
  sessionID: string
  response: Response
}

type Emitted = { name: string; data: Record<string, unknown> }

function createPluginHarness() {
  const state = {
    hookName: undefined as string | undefined,
    hookOptions: undefined as unknown,
    hookCallback: undefined as ((event: HookEvent) => unknown) | undefined,
    hookDisposed: 0,
    rpcDisposed: 0,
    emitted: [] as Emitted[],
    latest: undefined as ((input: unknown) => Promise<unknown>) | undefined,
    rpcDefinition: undefined as unknown,
  }

  const ctx = {
    location: { directory: "C:/project" },
    rpc: {
      register: async (definition: unknown, handlers: { latest: (input: unknown) => Promise<unknown> }) => {
        state.rpcDefinition = definition
        state.latest = handlers.latest
        return {
          events: {
            emit: async (name: string, data: Record<string, unknown>) => {
              state.emitted.push({ name, data })
            },
          },
          dispose: async () => {
            state.rpcDisposed++
          },
        }
      },
    },
    session: {
      hook: async (name: string, callback: (event: HookEvent) => unknown, options?: unknown) => {
        state.hookName = name
        state.hookCallback = callback
        state.hookOptions = options
        return {
          dispose: async () => {
            state.hookDisposed++
          },
        }
      },
    },
  }

  return { ctx, state }
}

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const servers: Server[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  while (servers.length > 0) {
    const server = servers.pop()!
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

async function startMockOpenRouter() {
  const gates = new Map<string, () => void>()
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const provider = url.searchParams.get("provider") ?? "Morph"
    const gateID = url.searchParams.get("gate") ?? "default"
    const generationID = `gen-${gateID}`

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })

    const firstChunk =
      `data: ${JSON.stringify({
        id: generationID,
        object: "chat.completion.chunk",
        model: "deepseek/deepseek-v4.1-flash-1214",
        provider,
        choices: [{ index: 0, delta: { content: "first" } }],
      })}\n\n`
    res.write(firstChunk)

    const release = () => {
      const finalChunk =
        `data: ${JSON.stringify({
          id: generationID,
          object: "chat.completion.chunk",
          model: "deepseek/deepseek-v4.1-flash-1214",
          provider,
          choices: [{ index: 0, delta: { content: " final" } }],
        })}\n\n` + "data: [DONE]\n\n"
      res.end(finalChunk)
    }
    gates.set(gateID, release)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}`,
    release(gateID: string) {
      gates.get(gateID)?.()
      gates.delete(gateID)
    },
  }
}

async function readAll(response: Response): Promise<string> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

async function streamRequest(
  harness: ReturnType<typeof createPluginHarness>,
  baseURL: string,
  input: { sessionID: string; provider: string; gateID: string },
) {
  const response = await fetch(
    `${baseURL}/stream?provider=${encodeURIComponent(input.provider)}&gate=${encodeURIComponent(input.gateID)}`,
  )
  const returned = harness.state.hookCallback?.({
    kind: "primary",
    sessionID: input.sessionID,
    response,
  })
  // The hook must be synchronous and return before the body is completely read.
  expect(returned).toBeUndefined()
  return response
}

describe("server plugin http.response integration", () => {
  test("registers a scoped primary HTTP response hook and RPC contract", async () => {
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    cleanups.push(async () => {
      await cleanup?.()
    })

    expect(harness.state.hookName).toBe("http.response")
    expect(harness.state.hookOptions).toEqual({ providerID: "openrouter" })
    expect(harness.state.rpcDefinition).toMatchObject({
      id: "openrouter-provider",
      methods: { latest: expect.anything() },
      events: { selected: expect.anything() },
    })
    expect(await harness.state.latest?.({ sessionID: "ses_missing" })).toEqual({ found: false })
  })

  test("reports Morph without delaying or changing the original SSE stream", async () => {
    const mock = await startMockOpenRouter()
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    cleanups.push(async () => {
      await cleanup?.()
    })

    const started = performance.now()
    const response = await streamRequest(harness, mock.baseURL, {
      sessionID: "ses_parent",
      provider: "Morph",
      gateID: "morph",
    })
    expect(performance.now() - started).toBeLessThan(2000)

    // The server is holding back the final chunk until we release the gate.
    // Receiving the first chunk and observing the provider before that proves
    // neither the hook nor cloned inspection buffers the full response.
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const first = await reader.read()
    expect(first.done).toBe(false)
    const firstText = decoder.decode(first.value)
    expect(firstText).toContain('"provider":"Morph"')

    await waitFor(() => harness.state.emitted.length === 1)
    const latest = (await harness.state.latest?.({ sessionID: "ses_parent" })) as Record<string, unknown>
    expect(latest).toMatchObject({
      found: true,
      provider: "Morph",
      generationID: "gen-morph",
      model: "deepseek/deepseek-v4.1-flash-1214",
    })
    expect(typeof latest.at).toBe("number")
    expect(harness.state.emitted[0]).toMatchObject({
      name: "selected",
      data: {
        sessionID: "ses_parent",
        provider: "Morph",
        generationID: "gen-morph",
        model: "deepseek/deepseek-v4.1-flash-1214",
      },
    })
    expect(typeof harness.state.emitted[0]!.data.at).toBe("number")

    mock.release("morph")
    let rest = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      rest += decoder.decode(value, { stream: true })
    }
    rest += decoder.decode()

    expect(firstText + rest).toBe(
      `data: ${JSON.stringify({
        id: "gen-morph",
        object: "chat.completion.chunk",
        model: "deepseek/deepseek-v4.1-flash-1214",
        provider: "Morph",
        choices: [{ index: 0, delta: { content: "first" } }],
      })}\n\n` +
        `data: ${JSON.stringify({
          id: "gen-morph",
          object: "chat.completion.chunk",
          model: "deepseek/deepseek-v4.1-flash-1214",
          provider: "Morph",
          choices: [{ index: 0, delta: { content: " final" } }],
        })}\n\n` +
        "data: [DONE]\n\n",
    )
  })

  test("updates live on fallback and keeps sessions independent", async () => {
    const mock = await startMockOpenRouter()
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    cleanups.push(async () => {
      await cleanup?.()
    })

    const firstResponse = await streamRequest(harness, mock.baseURL, {
      sessionID: "ses_parent",
      provider: "Morph",
      gateID: "a1",
    })
    await waitFor(() => harness.state.emitted.length === 1)
    mock.release("a1")
    await readAll(firstResponse)

    const fallback = await streamRequest(harness, mock.baseURL, {
      sessionID: "ses_parent",
      provider: "StepFun",
      gateID: "a2",
    })
    await waitFor(() => harness.state.emitted.length === 2)
    mock.release("a2")
    await readAll(fallback)

    expect(await harness.state.latest?.({ sessionID: "ses_parent" })).toMatchObject({
      found: true,
      provider: "StepFun",
      previousProvider: "Morph",
      switched: true,
      generationID: "gen-a2",
    })

    const child = await streamRequest(harness, mock.baseURL, {
      sessionID: "ses_child",
      provider: "DeepSeek",
      gateID: "b1",
    })
    await waitFor(() => harness.state.emitted.length === 3)
    mock.release("b1")
    await readAll(child)

    expect(await harness.state.latest?.({ sessionID: "ses_child" })).toMatchObject({
      found: true,
      provider: "DeepSeek",
      switched: false,
      generationID: "gen-b1",
    })
    expect(await harness.state.latest?.({ sessionID: "ses_parent" })).toMatchObject({
      found: true,
      provider: "StepFun",
      generationID: "gen-a2",
    })
    expect(harness.state.emitted.map((event) => event.data.sessionID)).toEqual([
      "ses_parent",
      "ses_parent",
      "ses_child",
    ])
  })

  test("ignores non-primary, non-2xx, unsupported, and malformed responses silently", async () => {
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    cleanups.push(async () => {
      await cleanup?.()
    })

    const badRequests: HookEvent[] = [
      {
        kind: "title",
        sessionID: "ses_ignored",
        response: new Response('data: {"provider":"Morph"}\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
      },
      {
        kind: "primary",
        sessionID: "ses_ignored",
        response: new Response('data: {"provider":"Morph"}\n\n', {
          status: 429,
          headers: { "content-type": "text/event-stream" },
        }),
      },
      {
        kind: "primary",
        sessionID: "ses_ignored",
        response: new Response("<html>error</html>", { headers: { "content-type": "text/html" } }),
      },
      {
        kind: "primary",
        sessionID: "ses_ignored",
        response: new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
      },
      {
        kind: "primary",
        sessionID: "ses_ignored",
        response: new Response("data: {broken json\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
      },
      {
        kind: "primary",
        sessionID: "ses_ignored",
        response: new Response("{broken", { headers: { "content-type": "application/json" } }),
      },
    ]

    for (const event of badRequests) {
      expect(harness.state.hookCallback?.(event)).toBeUndefined()
    }
    // Drain originals so their bodies are not left pending.
    await Promise.all(badRequests.map((event) => event.response.text().catch(() => undefined)))

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(harness.state.emitted).toHaveLength(0)
    expect(await harness.state.latest?.({ sessionID: "ses_ignored" })).toEqual({ found: false })
  })

  test("prevents slow out-of-order responses from overwriting newer providers", async () => {
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    cleanups.push(async () => {
      await cleanup?.()
    })

    const encoder = new TextEncoder()
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const slowStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await slowGate
        controller.enqueue(
          encoder.encode('data: {"id":"gen-old","model":"test/model","provider":"OldProvider"}\n\ndata: [DONE]\n\n'),
        )
        controller.close()
      },
    })
    const slowResponse = new Response(slowStream, { headers: { "content-type": "text/event-stream" } })
    const fastResponse = new Response(
      'data: {"id":"gen-new","model":"test/model","provider":"NewProvider"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    )

    harness.state.hookCallback?.({ kind: "primary", sessionID: "ses_race", response: slowResponse })
    harness.state.hookCallback?.({ kind: "primary", sessionID: "ses_race", response: fastResponse })

    await waitFor(() => harness.state.emitted.length === 1)
    expect(await harness.state.latest?.({ sessionID: "ses_race" })).toMatchObject({
      found: true,
      provider: "NewProvider",
      switched: false,
      generationID: "gen-new",
    })

    releaseSlow()
    await Promise.all([slowResponse.text(), fastResponse.text()])
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(harness.state.emitted).toHaveLength(1)
    expect(await harness.state.latest?.({ sessionID: "ses_race" })).toMatchObject({
      found: true,
      provider: "NewProvider",
      switched: false,
      generationID: "gen-new",
    })
  })

  test("does not flag switched when changing to a different model", async () => {
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    cleanups.push(async () => {
      await cleanup?.()
    })

    const first = new Response(
      'data: {"id":"gen-1","model":"anthropic/claude-sonnet-4","provider":"Amazon Bedrock"}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    )
    const second = new Response(
      'data: {"id":"gen-2","model":"qwen/qwen3-coder","provider":"Fireworks"}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    )

    harness.state.hookCallback?.({ kind: "primary", sessionID: "ses_model", response: first })
    await waitFor(() => harness.state.emitted.length === 1)
    const firstAt = harness.state.emitted[0]!.data.at as number

    harness.state.hookCallback?.({ kind: "primary", sessionID: "ses_model", response: second })
    await waitFor(() => harness.state.emitted.length === 2)
    const secondAt = harness.state.emitted[1]!.data.at as number

    await Promise.all([first.text(), second.text()])

    expect(secondAt).toBeGreaterThan(firstAt)
    expect(await harness.state.latest?.({ sessionID: "ses_model" })).toMatchObject({
      found: true,
      provider: "Fireworks",
      switched: false,
      model: "qwen/qwen3-coder",
    })
  })

  test("disposes hook and RPC registrations on cleanup", async () => {
    const harness = createPluginHarness()
    const cleanup = await plugin.setup(harness.ctx as never)
    await cleanup?.()
    expect(harness.state.hookDisposed).toBe(1)
    expect(harness.state.rpcDisposed).toBe(1)
  })
})
