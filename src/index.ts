import { Plugin } from "@opencode/plugin"
import { inspectResponse, responseFormat } from "./inspect.js"
import { OpenRouterProviderRpc, type ProviderState } from "./rpc.js"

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
    let disposed = false

    const registration = await ctx.rpc.register(OpenRouterProviderRpc, {
      latest: async (input) => {
        const sessionID = (input as { sessionID?: unknown } | undefined)?.sessionID
        if (typeof sessionID !== "string") return { found: false }

        const state = latest.get(sessionID)
        if (!state) return { found: false }

        return { found: true, ...toProviderState(state) }
      },
    })

    const record = async (clone: Response, sessionID: string) => {
      try {
        const metadata = await inspectResponse(clone)
        if (!metadata || disposed) return

        const previous = latest.get(sessionID)
        const sameModel = !previous?.model || !metadata.model || previous.model === metadata.model
        const switched = previous !== undefined && previous.provider !== metadata.provider && sameModel
        const state: ProviderState = {
          provider: metadata.provider,
          ...(switched ? { previousProvider: previous.provider, switched: true } : { switched: false }),
          ...(metadata.generationID !== undefined ? { generationID: metadata.generationID } : {}),
          ...(metadata.model !== undefined ? { model: metadata.model } : {}),
          at: Date.now(),
        }
        latest.set(sessionID, state)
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

          // Read only the cloned branch in the background. The hook returns
          // immediately and leaves the response OpenCode consumes untouched.
          void record(clone, event.sessionID)
        },
        { providerID: "openrouter" },
      )
    } catch (error) {
      await registration.dispose()
      throw error
    }

    return async () => {
      disposed = true
      await hook.dispose()
      await registration.dispose()
    }
  },
})
