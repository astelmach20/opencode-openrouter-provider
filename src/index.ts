import { Plugin } from "@opencode/plugin"
import { inspectResponse, responseFormat } from "./inspect.js"
import { OpenRouterProviderRpc, type ProviderState } from "./rpc.js"

const MAX_SESSIONS = 1000

function toProviderState(metadata: ProviderState): ProviderState {
  return {
    provider: metadata.provider,
    ...(metadata.previousProvider !== undefined ? { previousProvider: metadata.previousProvider } : {}),
    ...(metadata.switched !== undefined ? { switched: metadata.switched } : {}),
    ...(metadata.generationID !== undefined ? { generationID: metadata.generationID } : {}),
    ...(metadata.model !== undefined ? { model: metadata.model } : {}),
    at: metadata.at,
  }
}

export default Plugin.define({
  id: "openrouter-provider",
  async setup(ctx) {
    const latest = new Map<string, ProviderState>()
    const latestSeq = new Map<string, number>()
    let nextSeq = 0
    let disposed = false

    const setLatest = (sessionID: string, state: ProviderState, seq: number) => {
      latest.delete(sessionID)
      latest.set(sessionID, state)
      latestSeq.delete(sessionID)
      latestSeq.set(sessionID, seq)

      while (latest.size > MAX_SESSIONS) {
        const oldest = latest.keys().next().value
        if (oldest === undefined) break
        latest.delete(oldest)
        latestSeq.delete(oldest)
      }
    }

    const registration = await ctx.rpc.register(OpenRouterProviderRpc, {
      latest: async (input) => {
        const sessionID = (input as { sessionID?: unknown } | undefined)?.sessionID
        if (typeof sessionID !== "string" || sessionID.length === 0) return { found: false }

        const state = latest.get(sessionID)
        if (!state) return { found: false }

        return { found: true, ...toProviderState(state) }
      },
    })

    const record = async (clone: Response, sessionID: string, seq: number) => {
      try {
        const metadata = await inspectResponse(clone)
        if (!metadata || disposed) return

        const recordedSeq = latestSeq.get(sessionID)
        if (recordedSeq !== undefined && seq < recordedSeq) return

        const previous = latest.get(sessionID)
        const sameModel = !previous?.model || !metadata.model || previous.model === metadata.model
        const switched = previous !== undefined && previous.provider !== metadata.provider && sameModel
        const now = Date.now()
        const at = previous !== undefined && now <= previous.at ? previous.at + 1 : now

        const state: ProviderState = {
          provider: metadata.provider,
          ...(switched ? { previousProvider: previous.provider, switched: true } : { switched: false }),
          ...(metadata.generationID !== undefined ? { generationID: metadata.generationID } : {}),
          ...(metadata.model !== undefined ? { model: metadata.model } : {}),
          at,
        }
        setLatest(sessionID, state, seq)
        await registration.events.emit("selected", { sessionID, ...state })
      } catch {
        // Metadata inspection must never affect a model request.
      }
    }

    let hook: { dispose: () => Promise<void> }
    try {
      hook = await ctx.session.hook(
        "http.response",
        (event) => {
          if (event.kind !== "primary" || disposed) return

          const response = event.response
          if (!response.ok || !response.body) return
          if (!responseFormat(response.headers.get("content-type"))) return

          let clone: Response
          try {
            clone = response.clone()
          } catch {
            return
          }

          const seq = ++nextSeq
          // Read only the cloned branch in the background. The hook returns
          // immediately and leaves the response OpenCode consumes untouched.
          void record(clone, event.sessionID, seq)
        },
        { providerID: "openrouter" },
      )
    } catch (error) {
      await registration.dispose()
      throw error
    }

    return async () => {
      disposed = true
      latest.clear()
      latestSeq.clear()
      await hook.dispose()
      await registration.dispose()
    }
  },
})
