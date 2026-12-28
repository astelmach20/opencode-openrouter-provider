import { Plugin } from "@opencode/plugin/tui"
import { Show, createEffect, createSignal } from "solid-js"
import { OpenRouterProviderRpc, type ProviderState } from "./rpc.js"

type ProviderMap = Readonly<Record<string, ProviderState>>

const TITLE = "OpenRouter provider"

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

function parseSelected(data: unknown): { sessionID: string; state: ProviderState } | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const sessionID = (data as Record<string, unknown>).sessionID
  if (typeof sessionID !== "string" || sessionID.length === 0) return undefined
  const state = parseProviderState(data)
  if (!state) return undefined
  return { sessionID, state }
}

export default Plugin.define({
  id: "openrouter-provider.tui",
  setup(context) {
    const rpc = context.client.rpc(OpenRouterProviderRpc)
    const [providers, setProviders] = createSignal<ProviderMap>({})
    const location = context.location ?? context.data.location.default()

    const apply = (sessionID: string, state: ProviderState, keepExistingOnTie = false) => {
      setProviders((current) => {
        const existing = current[sessionID]
        if (existing && (existing.at > state.at || (keepExistingOnTie && existing.at === state.at))) return current
        return { ...current, [sessionID]: state }
      })
    }

    const hydrate = async (sessionID: string) => {
      try {
        const result = (await rpc.latest(
          { sessionID },
          { location: { directory: location.directory } },
        )) as { readonly found?: unknown } | undefined
        if (result?.found !== true) return

        const state = parseProviderState(result)
        if (state) apply(sessionID, state, true)
      } catch {
        // Hydration is best-effort; live events still update the badge.
      }
    }

    const matchesLocation = (incoming: { readonly directory?: string; readonly workspaceID?: string } | undefined) => {
      if (!incoming || incoming.directory !== location.directory) return false
      if (incoming.workspaceID && location.workspaceID && incoming.workspaceID !== location.workspaceID) return false
      return true
    }

    const off = rpc.events.on("selected", (event) => {
      if (!matchesLocation(event.location)) return
      const selected = parseSelected(event.data)
      if (!selected) return
      apply(selected.sessionID, selected.state)
    })

    const activeSessionID = (): string | undefined => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const ProviderStatus = (props: { readonly sessionID?: string }) => {
      const sessionID = () => props.sessionID ?? activeSessionID()
      const state = () => {
        const id = sessionID()
        return id ? providers()[id] : undefined
      }

      createEffect(() => {
        const id = sessionID()
        if (id) void hydrate(id)
      })

      return (
        <Show when={context.ui.model.current()?.providerID === "openrouter" ? state() : undefined}>
          {(current) => (
            <text
              fg={current().switched ? context.theme.text.feedback.warning.base : context.theme.text.muted}
            >
              {current().provider}
            </text>
          )}
        </Show>
      )
    }

    const ProviderSidebar = (props: { readonly sessionID: string }) => {
      const state = () => providers()[props.sessionID]

      createEffect(() => {
        if (props.sessionID) void hydrate(props.sessionID)
      })

      return (
        <Show when={context.ui.model.current()?.providerID === "openrouter" ? state() : undefined}>
          {(current) => (
            <box flexDirection="column">
              <text fg={context.theme.text.base}>
                <b>OpenRouter</b>
              </text>
              <text fg={context.theme.text.muted}>{current().provider}</text>
              <Show when={current().switched && current().previousProvider}>
                {(prev) => (
                  <text fg={context.theme.text.feedback.warning.base}>
                    Switched from {prev()}
                  </text>
                )}
              </Show>
            </box>
          )}
        </Show>
      )
    }

    const disposeStatus = context.ui.slot({
      append: "prompt.footer",
      render: (input) => <ProviderStatus sessionID={input.sessionID} />,
    })

    const disposeSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <ProviderSidebar sessionID={input.sessionID} />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "openrouter-provider.show",
          title: "Show OpenRouter provider used",
          description: "Show the upstream OpenRouter provider that served this session's latest request",
          group: "OpenRouter",
          palette: true,
          slash: { name: "provider-used" },
          run: async () => {
            const sessionID = activeSessionID()
            if (!sessionID) {
              context.ui.toast.show({
                message: "Open a session first to see which OpenRouter provider served it.",
                variant: "info",
              })
              return
            }

            await hydrate(sessionID)
            const state = providers()[sessionID]
            if (!state) {
              await context.ui.dialog.alert({
                title: TITLE,
                message: "No OpenRouter provider is recorded for this session yet. Send a prompt with an OpenRouter model first.",
              })
              return
            }

            await context.ui.dialog.alert({
              title: TITLE,
              message: [
                `Provider: ${state.provider}`,
                ...(state.switched && state.previousProvider ? [`Previous: ${state.previousProvider}`] : []),
                `Generation: ${state.generationID ?? "-"}`,
                `Model: ${state.model ?? "-"}`,
                `Time: ${new Date(state.at).toISOString()}`,
              ].join("\n"),
            })
          },
        },
      ],
    }))

    return () => {
      off()
      disposeStatus()
      disposeSidebar()
    }
  },
})
