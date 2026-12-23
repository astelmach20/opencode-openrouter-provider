import { Rpc } from "@opencode/plugin/rpc"

export type ProviderState = {
  readonly provider: string
  readonly generationID?: string
  readonly model?: string
  readonly at: number
}

export type LatestOutput = {
  readonly found: boolean
  readonly provider?: string
  readonly generationID?: string
  readonly model?: string
  readonly at?: number
}

export type SelectedEventData = ProviderState & {
  readonly sessionID: string
}

const providerStateProperties = {
  provider: { type: "string" },
  generationID: { type: "string" },
  model: { type: "string" },
  at: { type: "number" },
} as const

export const OpenRouterProviderRpc = Rpc.define({
  id: "openrouter-provider",
  methods: {
    latest: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          found: { type: "boolean" },
          ...providerStateProperties,
        },
        required: ["found"],
        additionalProperties: false,
      },
    },
  },
  events: {
    selected: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          ...providerStateProperties,
        },
        required: ["sessionID", "provider", "at"],
        additionalProperties: false,
      },
    },
  },
})
