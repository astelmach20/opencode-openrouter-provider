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

function parseProviderState(value: unknown): ProviderState | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.provider !== "string" || record.provider.trim().length === 0) return undefined
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return undefined

  return {
    provider: record.provider,
    ...(typeof record.previousProvider === "string" && record.previousProvider.length > 0
      ? { previousProvider: record.previousProvider }
      : {}),
    ...(typeof record.switched === "boolean" ? { switched: record.switched } : {}),
    ...(typeof record.generationID === "string" && record.generationID.length > 0
      ? { generationID: record.generationID }
      : {}),
    ...(typeof record.model === "string" && record.model.length > 0 ? { model: record.model } : {}),
    at: record.at,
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
  const Sessions = ctx.GetService("Sessions")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const providers = new Map<string, ProviderState>()
  const hydrated = new Set<string>()
  const hydrating = new Set<string>()

  const apply = (sessionId: string, state: ProviderState, keepExistingOnTie = false) => {
    const existing = providers.get(sessionId)
    if (existing && (existing.at > state.at || (keepExistingOnTie && existing.at === state.at))) return
    providers.set(sessionId, state)
    changed.Fire()
  }

  const hydrateAsync = async (sessionId: string, options?: { force?: boolean; server?: string }) => {
    if (!sessionId || !Server.IsLive()) return
    const force = options?.force === true
    if (!force && (hydrated.has(sessionId) || hydrating.has(sessionId))) return
    hydrating.add(sessionId)
    try {
      const res = await Server.RpcAsync(
        "openrouter-provider",
        "latest",
        { sessionID: sessionId },
        options?.server ? { server: options.server } : undefined,
      )
      hydrated.add(sessionId)
      if (!res.ok || !res.json || res.json.found !== true) return
      const state = parseProviderState(res.json)
      if (state) apply(sessionId, state, true)
    } catch {
      // Best-effort hydration; live RPC events still update the UI.
    } finally {
      hydrating.delete(sessionId)
    }
  }

  const ensureHydrated = (sessionId: string | undefined, server?: string) => {
    if (!sessionId || hydrated.has(sessionId) || hydrating.has(sessionId) || !Server.IsLive()) return
    task.spawn(() => hydrateAsync(sessionId, server ? { server } : undefined))
  }

  Server.OnEvent("rpc.openrouter-provider.selected", { allServers: true }).Connect((event) => {
    const data = event.data as Record<string, unknown> | undefined
    const sessionId = typeof data?.sessionID === "string" ? data.sessionID : undefined
    if (!sessionId) return
    const state = parseProviderState(data)
    if (!state) return
    hydrated.add(sessionId)
    apply(sessionId, state)
  })

  Server.Connected.Connect((connected) => {
    if (!connected) return
    const current = Sessions.Routed()
    if (current?.id) {
      task.spawn(() => hydrateAsync(current.id, { force: true }))
    }
  })

  Sessions.RoutedChanged.Connect((session) => {
    if (session?.id) ensureHydrated(session.id)
  })

  const initial = Sessions.Routed()
  if (initial?.id) ensureHydrated(initial.id)

  ctx.AddSlot({
    id: "header",
    at: "session.header",
    render: (view, props) => {
      const sessionId = props.sessionId
      ensureHydrated(sessionId, props.server)
      const state = sessionId ? providers.get(sessionId) : undefined
      const key = `${sessionId ?? ""}:${state?.provider ?? ""}:${state?.switched ? "1" : "0"}:${props.compact ? "1" : "0"}:${changed.Version()}`
      return view.Memo("header", key, () => {
        if (!state) return null
        const text = props.compact ? state.provider : `OR · ${state.provider}`
        return ui.badge({
          text,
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
      ensureHydrated(sessionId, props.server)
      const state = sessionId ? providers.get(sessionId) : undefined
      const key = `${sessionId ?? ""}:${state?.provider ?? ""}:${state?.switched ? "1" : "0"}:${props.compact ? "1" : "0"}:${changed.Version()}`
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
      await hydrateAsync(session.id, { force: true })
      const state = providers.get(session.id)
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
