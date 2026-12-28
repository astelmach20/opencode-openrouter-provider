import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type ProviderState = {
  provider: string
  previousProvider?: string
  switched?: boolean
  generationID?: string
  model?: string
  at: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unwrapRpcOutput(json: unknown): Record<string, unknown> | undefined {
  if (!isRecord(json)) return undefined
  if ("output" in json) {
    return isRecord(json.output) ? json.output : undefined
  }
  if (isRecord(json.data) && "output" in json.data) {
    return isRecord(json.data.output) ? json.data.output : undefined
  }
  return json
}

function unwrapEventData(payload: unknown): Record<string, unknown> | undefined {
  if (!isRecord(payload)) return undefined
  if (typeof payload.sessionID === "string") return payload
  if (isRecord(payload.data)) return payload.data
  return payload
}

function parseProviderState(value: unknown): ProviderState | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.provider !== "string" || value.provider.trim().length === 0) return undefined
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return undefined

  return {
    provider: value.provider.trim(),
    ...(typeof value.previousProvider === "string" && value.previousProvider.trim().length > 0
      ? { previousProvider: value.previousProvider.trim() }
      : {}),
    ...(typeof value.switched === "boolean" ? { switched: value.switched } : {}),
    ...(typeof value.generationID === "string" && value.generationID.trim().length > 0
      ? { generationID: value.generationID.trim() }
      : {}),
    ...(typeof value.model === "string" && value.model.trim().length > 0 ? { model: value.model.trim() } : {}),
    at: value.at,
  }
}

function formatTooltip(state: ProviderState): string {
  const parts = [`OpenRouter provider: ${state.provider}`]
  if (state.switched && state.previousProvider) {
    parts.push(`Switched from ${state.previousProvider}`)
  }
  if (state.model) {
    parts.push(`Model: ${state.model}`)
  }
  if (state.generationID) {
    parts.push(`Generation: ${state.generationID}`)
  }
  return parts.join(" · ")
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Sessions = ctx.GetService("Sessions")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const providers = new Map<string, ProviderState>()
  const sessionProviders = new Map<string, string | undefined>()
  const hydrated = new Set<string>()
  const hydrating = new Set<string>()
  let disposed = false

  ctx.Disposing.Connect(() => {
    disposed = true
  })

  const resolveServer = (server?: string) => server ?? Servers.Current() ?? "local"
  const keyFor = (serverId: string, sessionId: string) => `${serverId}:${sessionId}`

  const isSessionOpenRouter = (sessionId: string, serverId: string): boolean => {
    const session = Sessions.Get(sessionId, serverId)
    if (!session?.providerId) return true
    return session.providerId === "openrouter"
  }

  const apply = (serverId: string, sessionId: string, state: ProviderState, keepExistingOnTie = false) => {
    if (disposed) return
    const key = keyFor(serverId, sessionId)
    const existing = providers.get(key)
    if (existing && (existing.at > state.at || (keepExistingOnTie && existing.at === state.at))) return
    providers.set(key, state)
    changed.Fire()
  }

  const hydrateAsync = async (
    sessionId: string,
    options?: { force?: boolean; server?: string; directory?: string },
  ) => {
    if (disposed || !sessionId || !Server.IsLive()) return
    const serverId = resolveServer(options?.server)
    const key = keyFor(serverId, sessionId)
    const force = options?.force === true
    if (!force && (hydrated.has(key) || hydrating.has(key))) return

    const session = Sessions.Get(sessionId, serverId)
    const directory = options?.directory ?? session?.directory

    hydrating.add(key)
    try {
      const res = await Server.RpcAsync(
        "openrouter-provider",
        "latest",
        { sessionID: sessionId },
        {
          server: serverId,
          ...(directory ? { directory } : {}),
        },
      )
      if (disposed || !res.ok) return
      const output = unwrapRpcOutput(res.json)
      if (!output) return
      hydrated.add(key)
      if (output.found !== true) {
        if (force && providers.delete(key)) {
          changed.Fire()
        }
        return
      }
      const state = parseProviderState(output)
      if (state) apply(serverId, sessionId, state, true)
    } catch {
      // Best-effort hydration; live RPC events still update the UI.
    } finally {
      hydrating.delete(key)
    }
  }

  const ensureHydrated = (sessionId: string | undefined, server?: string, directory?: string) => {
    if (disposed || !sessionId || !Server.IsLive()) return
    const serverId = resolveServer(server)
    if (!isSessionOpenRouter(sessionId, serverId)) return
    const key = keyFor(serverId, sessionId)
    if (hydrated.has(key) || hydrating.has(key)) return
    task.spawn(() => hydrateAsync(sessionId, { server: serverId, directory }))
  }

  Server.OnEvent("rpc.openrouter-provider.selected", { allServers: true }).Connect((event) => {
    if (disposed) return
    const data = unwrapEventData(event.data)
    const sessionId = typeof data?.sessionID === "string" ? data.sessionID : undefined
    if (!sessionId) return
    const state = parseProviderState(data)
    if (!state) return
    const serverId = resolveServer(event.serverId)
    hydrated.add(keyFor(serverId, sessionId))
    apply(serverId, sessionId, state)
  })

  Server.Connected.Connect((connected) => {
    if (disposed || !connected) return
    hydrated.clear()
    const current = Sessions.Routed()
    if (current?.id) {
      task.spawn(() =>
        hydrateAsync(current.id, { force: true, server: current.serverId, directory: current.directory }),
      )
    }
  })

  Sessions.Changed.Connect((session) => {
    if (disposed) return
    const key = keyFor(session.serverId, session.id)
    const prevProviderId = sessionProviders.get(key)
    if (prevProviderId === session.providerId) return
    sessionProviders.set(key, session.providerId)
    if (session.providerId === "openrouter") {
      ensureHydrated(session.id, session.serverId, session.directory)
    }
    if (providers.has(key)) {
      changed.Fire()
    }
  })

  Sessions.RoutedChanged.Connect((session) => {
    if (session?.id) ensureHydrated(session.id, session.serverId, session.directory)
  })

  const initial = Sessions.Routed()
  if (initial?.id) ensureHydrated(initial.id, initial.serverId, initial.directory)

  ctx.AddSlot({
    id: "header",
    at: "session.header",
    render: (view, props) => {
      const sessionId = props.sessionId
      const serverId = resolveServer(props.server)
      ensureHydrated(sessionId, serverId, props.directory)
      const visible = sessionId ? isSessionOpenRouter(sessionId, serverId) : false
      const state = visible && sessionId ? providers.get(keyFor(serverId, sessionId)) : undefined
      const key = `${serverId}:${sessionId ?? ""}:${visible ? "1" : "0"}:${state?.provider ?? ""}:${state?.previousProvider ?? ""}:${state?.switched ? "1" : "0"}:${props.compact ? "1" : "0"}:${changed.Version()}`
      return view.Memo("header", key, () => {
        if (!state) return null
        const label =
          state.switched && state.previousProvider && !props.compact
            ? `OR · ${state.previousProvider} → ${state.provider}`
            : props.compact
              ? state.provider
              : `OR · ${state.provider}`
        return ui.badge({
          text: label,
          variant: state.switched ? "warning" : "subtle",
          mono: true,
          help: formatTooltip(state),
        })
      })
    },
  })

  ctx.AddSlot({
    id: "composer-toolbar",
    at: "composer.toolbar",
    render: (view, props) => {
      const sessionId = props.sessionId
      const serverId = resolveServer(props.server)
      ensureHydrated(sessionId, serverId, props.directory)
      const visible = sessionId ? isSessionOpenRouter(sessionId, serverId) : false
      const state = visible && sessionId ? providers.get(keyFor(serverId, sessionId)) : undefined
      const key = `${serverId}:${sessionId ?? ""}:${visible ? "1" : "0"}:${state?.provider ?? ""}:${state?.switched ? "1" : "0"}:${props.compact ? "1" : "0"}:${changed.Version()}`
      return view.Memo("composer-toolbar", key, () => {
        if (!state) return null
        return ui.badge({
          text: state.provider,
          variant: state.switched ? "warning" : "subtle",
          mono: true,
          help: formatTooltip(state),
        })
      })
    },
  })

  ctx.AddCommand({
    id: "show",
    title: "Show OpenRouter provider used",
    slash: { name: "provider-used" },
    run: async () => {
      const session = Sessions.Routed()
      if (!session?.id) {
        Toast.Info("OpenRouter provider", "Open a session first to see which OpenRouter provider served it.")
        return
      }
      await hydrateAsync(session.id, { force: true, server: session.serverId, directory: session.directory })
      const state = providers.get(keyFor(session.serverId, session.id))
      if (!state) {
        await Dialog.AlertAsync({
          title: "OpenRouter provider",
          body: "No OpenRouter provider is recorded for this session yet. Send a prompt with an OpenRouter model first.",
        })
        return
      }
      const lines = [
        `Provider: ${state.provider}`,
        ...(state.switched && state.previousProvider ? [`Previous: ${state.previousProvider}`] : []),
        `Generation: ${state.generationID ?? "-"}`,
        `Model: ${state.model ?? "-"}`,
        `Time: ${new Date(state.at).toISOString()}`,
      ]
      await Dialog.AlertAsync({
        title: "OpenRouter provider",
        body: lines.join("\n"),
      })
    },
  })
})
