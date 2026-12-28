import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  createSseProviderParser,
  extractProvider,
  inspectResponse,
  type ProviderMetadata,
} from "../src/inspect.js"

const fixture = readFileSync(new URL("./fixtures/openrouter-sse.txt", import.meta.url), "utf8")
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const expectedMorph: ProviderMetadata = {
  provider: "Morph",
  generationID: "gen-abc",
  model: "deepseek/deepseek-v4.1-flash-1214",
}

function streamFrom(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

function sseResponse(body: string | ReadableStream<Uint8Array>, status = 200): Response {
  return new Response(typeof body === "string" ? body : body, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

describe("SSE provider parser", () => {
  test("extracts provider, generation ID, and model from a single chunk", () => {
    const parser = createSseProviderParser()
    expect(parser.push(fixture)).toEqual(expectedMorph)
    expect(parser.end()).toEqual(expectedMorph)
    expect(parser.finished).toBe(true)
  })

  test("finds the provider across arbitrary chunk boundaries", () => {
    for (let split = 0; split <= fixture.length; split++) {
      const parser = createSseProviderParser()
      let found = parser.push(fixture.slice(0, split))
      if (!found) found = parser.push(fixture.slice(split))
      if (!found) found = parser.end()
      expect(found).toEqual(expectedMorph)
    }

    const parser = createSseProviderParser()
    let found: ProviderMetadata | undefined
    for (const character of fixture) {
      found ??= parser.push(character)
      if (found) break
    }
    expect(found).toEqual(expectedMorph)
  })

  test("handles comments, keepalives, CRLF, and events before the provider", () => {
    const body = [
      ": keepalive\r\n",
      "event: message\r\n",
      "id: 1\r\n",
      'data: {"choices":[{"delta":{"content":"hi"}}]}\r\n',
      "\r\n",
      "retry: 1000\r\n",
      "\r\n",
      'data: {"id":"gen-2","model":"deepseek/deepseek-v4.1-flash-1214","provider":"StepFun"}\r\n',
      "\r\n",
      "data: [DONE]\r\n\r\n",
    ].join("")

    const parser = createSseProviderParser()
    let found: ProviderMetadata | undefined
    for (let offset = 0; offset < body.length; offset += 3) {
      found ??= parser.push(body.slice(offset, offset + 3))
    }
    found ??= parser.end()
    expect(found).toEqual({
      provider: "StepFun",
      generationID: "gen-2",
      model: "deepseek/deepseek-v4.1-flash-1214",
    })
  })

  test("handles multi-line data fields and spaces after the colon", () => {
    const parser = createSseProviderParser()
    expect(parser.push("data: {\"id\":\"gen-3\",\n")).toBeUndefined()
    expect(parser.push("data: \"provider\":\"Morph\"}\n\n")).toEqual({
      provider: "Morph",
      generationID: "gen-3",
    })
    expect(parser.finished).toBe(true)
  })

  test("recovers from malformed data lines before a valid provider line", () => {
    const parser = createSseProviderParser()
    expect(parser.push("data: {not json\n")).toBeUndefined()
    expect(parser.push('data: {"provider":"DeepSeek"}\n\n')).toEqual({ provider: "DeepSeek" })
  })

  test("stops at [DONE] and returns no provider", () => {
    const parser = createSseProviderParser()
    expect(parser.push("data: [DONE]\n\n")).toBeUndefined()
    expect(parser.finished).toBe(true)
    expect(parser.push('data: {"provider":"Morph"}\n\n')).toBeUndefined()
    expect(parser.end()).toBeUndefined()
  })

  test("ignores non-string and empty provider values", () => {
    expect(extractProvider({ provider: 123 })).toBeUndefined()
    expect(extractProvider({ provider: "   " })).toBeUndefined()
    expect(extractProvider({ provider: null })).toBeUndefined()
    expect(extractProvider({ id: "gen-1" })).toBeUndefined()
    expect(extractProvider(null)).toBeUndefined()
    expect(extractProvider([])).toBeUndefined()

    const parser = createSseProviderParser()
    expect(parser.push('data: {"provider":42}\n\n')).toBeUndefined()
    expect(parser.push('data: {"id":"gen-4","provider":"Morph"}\n\n')).toEqual({
      provider: "Morph",
      generationID: "gen-4",
    })
  })

  test("extracts nested Responses API provider metadata and trims fields", () => {
    expect(
      extractProvider({
        type: "response.created",
        response: {
          id: " resp-123 ",
          model: " anthropic/claude-sonnet-4 ",
          provider: " Amazon Bedrock ",
        },
      }),
    ).toEqual({
      provider: "Amazon Bedrock",
      generationID: "resp-123",
      model: "anthropic/claude-sonnet-4",
    })
  })

  test("caps inspection on huge provider-less SSE streams and cancels the reader", async () => {
    let cancelled = false
    const chunk = encoder.encode(`data: {"choices":[{"delta":{"content":"${"x".repeat(16384)}"}}]}\n\n`)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    await expect(inspectResponse(sseResponse(stream))).resolves.toBeUndefined()
    expect(cancelled).toBe(true)
  })
})

describe("inspectResponse", () => {
  test("reads a streamed SSE response", async () => {
    const response = sseResponse(streamFrom([fixture.slice(0, 40), fixture.slice(40)]))
    await expect(inspectResponse(response)).resolves.toEqual(expectedMorph)
  })

  test("reads a non-streaming JSON response", async () => {
    const response = new Response(
      JSON.stringify({
        id: "gen-json",
        model: "deepseek/deepseek-v4.1-flash-1214",
        provider: "SiliconFlow",
        choices: [],
      }),
      { headers: { "content-type": "application/json" } },
    )
    await expect(inspectResponse(response)).resolves.toEqual({
      provider: "SiliconFlow",
      generationID: "gen-json",
      model: "deepseek/deepseek-v4.1-flash-1214",
    })
  })

  test("accepts +json content types", async () => {
    const response = new Response('{"id":"gen-5","provider":"Morph"}', {
      headers: { "content-type": "application/vnd.openrouter+json; charset=utf-8" },
    })
    await expect(inspectResponse(response)).resolves.toEqual({
      provider: "Morph",
      generationID: "gen-5",
    })
  })

  test("returns no metadata for malformed, empty, error, and non-SSE bodies", async () => {
    const cases: Response[] = [
      sseResponse("data: {broken\n\ndata: [DONE]\n\n"),
      sseResponse(""),
      sseResponse("data: [DONE]\n\n"),
      sseResponse('data: {"choices":[]}\n\n'),
      new Response("<html>bad gateway</html>", { headers: { "content-type": "text/html" } }),
      new Response("<html>bad gateway</html>", { headers: { "content-type": "text/event-stream" } }),
      new Response("{broken", { headers: { "content-type": "application/json" } }),
      new Response('{"choices":[]}', { headers: { "content-type": "application/json" } }),
      new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
      sseResponse('data: {"provider":"Morph"}\n\n', 429),
      sseResponse('data: {"provider":"Morph"}\n\n', 500),
    ]

    for (const response of cases) {
      await expect(inspectResponse(response)).resolves.toBeUndefined()
    }
  })

  test("cancels the inspected reader as soon as the provider is found", async () => {
    const chunk = encoder.encode('data: {"id":"gen-cancel","provider":"Morph"}\n\n')
    let pulls = 0
    let cancelled = false

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++
          if (pulls === 1) controller.enqueue(chunk)
          // Leave the stream open so only cancellation ends inspection.
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )

    const response = sseResponse(stream)
    await expect(inspectResponse(response)).resolves.toEqual({
      provider: "Morph",
      generationID: "gen-cancel",
    })
    expect(cancelled).toBe(true)
    expect(pulls).toBe(1)
  })

  test("cancels the cloned branch when the content type is not inspectable", async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true
      },
    })
    const response = new Response(stream, { headers: { "content-type": "text/html" } })

    await expect(inspectResponse(response)).resolves.toBeUndefined()
    expect(cancelled).toBe(true)
  })

  test("inspecting a clone leaves the original response byte-for-byte unchanged", async () => {
    const chunks = [
      ": keepalive\n\n",
      'data: {"id":"gen-clone","provider":"Morph","choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"id":"gen-clone","choices":[{"delta":{"content":" world"}}]}\n\n',
      "data: [DONE]\n\n",
      "sentinel-final-chunk",
    ]
    const original = sseResponse(streamFrom(chunks))
    const clone = original.clone()

    await expect(inspectResponse(clone)).resolves.toEqual({
      provider: "Morph",
      generationID: "gen-clone",
    })

    const reader = original.body!.getReader()
    const received: string[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received.push(decoder.decode(value, { stream: true }))
    }
    received.push(decoder.decode())
    expect(received.join("")).toBe(chunks.join(""))
  })

  test("cloned inspection does not wait for later stream chunks", async () => {
    const encoderLocal = new TextEncoder()
    let releaseSecond!: () => void
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    let pulls = 0
    const source = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          pulls++
          if (pulls === 1) {
            controller.enqueue(
              encoderLocal.encode('data: {"id":"gen-live","provider":"Morph","choices":[{"delta":{"content":"first"}}]}\n\n'),
            )
            return
          }
          await secondGate
          controller.enqueue(encoderLocal.encode("data: [DONE]\n\n"))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )

    const original = sseResponse(source)
    const clone = original.clone()
    const metadata = await inspectResponse(clone)
    expect(metadata).toEqual({ provider: "Morph", generationID: "gen-live" })

    const reader = original.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value)).toContain('"provider":"Morph"')

    releaseSecond()
    let rest = ""
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      rest += decoder.decode(value, { stream: true })
    }
    rest += decoder.decode()
    expect(rest).toContain("data: [DONE]")
  })
})
