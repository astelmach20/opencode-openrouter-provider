export type ProviderMetadata = {
  readonly provider: string
  readonly generationID?: string
  readonly model?: string
}

export type ResponseFormat = "sse" | "json"

type ParseResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false }

function parseJson(text: string): ParseResult {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function extractProvider(value: unknown): ProviderMetadata | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.provider !== "string") return undefined

  const provider = value.provider.trim()
  if (provider.length === 0) return undefined

  const generationID = typeof value.id === "string" && value.id.trim().length > 0 ? value.id : undefined
  const model = typeof value.model === "string" && value.model.trim().length > 0 ? value.model : undefined

  return {
    provider,
    ...(generationID !== undefined ? { generationID } : {}),
    ...(model !== undefined ? { model } : {}),
  }
}

export function responseFormat(contentType: string | null | undefined): ResponseFormat | undefined {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  if (type === "text/event-stream") return "sse"
  if (type === "application/json" || type.endsWith("+json")) return "json"
  return undefined
}

export function createSseProviderParser() {
  let lineBuffer = ""
  let dataBuffer = ""
  let metadata: ProviderMetadata | undefined
  let done = false

  const accept = (value: unknown) => {
    const found = extractProvider(value)
    if (found) metadata = found
  }

  const processLine = (rawLine: string) => {
    if (metadata || done) return

    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line.length === 0) {
      dataBuffer = ""
      return
    }
    if (line.startsWith(":")) return

    const colon = line.indexOf(":")
    if (colon <= 0) return
    if (line.slice(0, colon) !== "data") return

    let value = line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (value.trim().length === 0) return
    if (value.trim() === "[DONE]") {
      done = true
      return
    }

    const standalone = parseJson(value)
    if (standalone.ok) {
      dataBuffer = ""
      accept(standalone.value)
      return
    }

    dataBuffer = dataBuffer.length > 0 ? `${dataBuffer}\n${value}` : value
    const combined = parseJson(dataBuffer)
    if (combined.ok) {
      dataBuffer = ""
      accept(combined.value)
    }
  }

  return {
    get finished(): boolean {
      return done || metadata !== undefined
    },
    push(chunk: string): ProviderMetadata | undefined {
      if (metadata || done) return metadata

      lineBuffer += chunk
      let newline = lineBuffer.indexOf("\n")
      while (newline !== -1) {
        const line = lineBuffer.slice(0, newline)
        lineBuffer = lineBuffer.slice(newline + 1)
        processLine(line)
        if (metadata || done) return metadata
        newline = lineBuffer.indexOf("\n")
      }
      return undefined
    },
    end(): ProviderMetadata | undefined {
      if (!metadata && !done) {
        if (lineBuffer.length > 0) {
          processLine(lineBuffer)
          lineBuffer = ""
        }
        if (!metadata && !done && dataBuffer.length > 0) {
          const parsed = parseJson(dataBuffer)
          if (parsed.ok) accept(parsed.value)
          dataBuffer = ""
        }
      }
      return metadata
    },
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    // A tee branch's cancel promise only settles once the other branch is done,
    // so never await it: cancelling will still discard this branch's buffered
    // chunks while the original response keeps streaming.
    void reader.cancel().catch(() => {})
  } catch {
    // The original response is unaffected when cancelling the cloned branch fails.
  }
  try {
    reader.releaseLock()
  } catch {
    // Ignore release failures; the reader is being discarded.
  }
}

async function readSse(stream: ReadableStream<Uint8Array>): Promise<ProviderMetadata | undefined> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const parser = createSseProviderParser()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        const tail = decoder.decode()
        if (tail.length > 0) parser.push(tail)
        return parser.end()
      }
      if (!value || value.byteLength === 0) continue

      const found = parser.push(decoder.decode(value, { stream: true }))
      if (found) return found
      if (parser.finished) return undefined
    }
  } finally {
    cancelReader(reader)
  }
}

async function readJson(stream: ReadableStream<Uint8Array>): Promise<ProviderMetadata | undefined> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    const parsed = parseJson(text)
    return parsed.ok ? extractProvider(parsed.value) : undefined
  } finally {
    cancelReader(reader)
  }
}

function cancelBody(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) return
  try {
    void stream.cancel().catch(() => {})
  } catch {
    // Ignore cancellation failures while discarding a cloned body.
  }
}

/**
 * Reads only provider metadata from a response body. Callers must pass a cloned
 * response (or a response body they own) so the stream OpenCode consumes is
 * never disturbed. The cloned body is cancelled as soon as the provider is
 * found, or when the content type is not inspectable.
 */
export async function inspectResponse(response: Response): Promise<ProviderMetadata | undefined> {
  const body = response.body
  if (!response.ok || !body) {
    cancelBody(body)
    return undefined
  }

  const format = responseFormat(response.headers.get("content-type"))
  if (!format) {
    cancelBody(body)
    return undefined
  }

  try {
    if (format === "sse") return await readSse(body)
    return await readJson(body)
  } catch {
    return undefined
  }
}
