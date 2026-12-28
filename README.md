# @astelmach20/opencode-openrouter-provider

Fork of [`@itzfaisal/opencode-openrouter-provider`](https://github.com/iTzFaisal/opencode-openrouter-provider) with OpenCode Desktop GUI support (`./gui-experimental`, contract `1.22`), TUI sidebar section, and fallback switch highlighting.

An [OpenCode](https://opencode.ai) V2 plugin that shows which upstream OpenRouter
provider served the current session's latest primary model request, for example
`Morph`.

```
… ctrl+x p commands  Morph
```

It reads only the `provider`, generation `id`, and `model` fields from a cloned
copy of OpenRouter responses. The original response stream is never buffered,
delayed, or replaced, and no prompts, completions, headers, or API keys are
stored or logged.

## Features

- **CLI / TUI**: Live `<provider>` badge in the prompt footer and an **OpenRouter**
  section in the right sidebar (`sidebar.content`), highlighted in warning color
  when an upstream fallback switches providers for the same model.
- **OpenCode Desktop**: Live provider badge in `session.header` and
  `composer.toolbar` with hover tooltip details (provider, fallback switch, model,
  and generation ID). Requests only the minimal `server-rpc` capability.
- Per-session state: tabs and subagent sessions keep their own provider.
- Updates live when a fallback provider serves a later request.
- `/provider-used` slash command and **Show OpenRouter provider used** palette
  command (in both TUI and Desktop) show provider, previous provider on fallback,
  generation ID, model, and timestamp.
- Scoped to `providerID: "openrouter"` and `kind: "primary"` requests; non-2xx,
  malformed, and unsupported responses are ignored silently.
- RPC events are filtered by location so multiple projects/instances do not
  overwrite each other.

State is in memory only and resets when the plugin or server reloads.

## Requirements

- OpenCode V2 (tested with 2.6.7)
- An OpenRouter model configured in OpenCode (any model whose provider ID is
  `openrouter`)

## Install

```sh
opencode plugin add github:astelmach20/opencode-openrouter-provider
```

When using OpenCode Desktop, approve the GUI plugin prompt the first time it
loads (or enable it under **Settings > Extensions > Plugins**).

### From source

1. Clone the repository:

   ```sh
   git clone https://github.com/iTzFaisal/opencode-openrouter-provider.git
   ```

2. Add the absolute path of the clone to `plugins`:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/absolute/path/to/opencode-openrouter-provider"]
   }
   ```

There is no build step. OpenCode loads the TypeScript entrypoints directly
through the `exports` map in `package.json`. The package exports all three
parts, so one `plugins` entry loads both the server hook and the TUI badge:

```json
{
  "type": "module",
  "exports": {
    ".": "./src/index.ts",
    "./tui": "./src/tui.tsx",
    "./rpc": "./src/rpc.ts"
  }
}
```

## Usage

1. Select an `openrouter` model, including ordered-routing aliases.
2. Send a prompt. After the first chunk arrives, the prompt footer shows the
   serving provider, e.g. `Morph`.
3. Send another prompt after a fallback; the badge updates without a restart.
4. Run `/provider-used` to inspect the generation ID, model, and timestamp for
   comparison with [OpenRouter Activity](https://openrouter.ai/activity).

The badge is hidden when the selected model is not from the `openrouter`
provider or when no provider has been recorded for the current session yet.

## How it works

- The server part registers a scoped `http.response` hook for
  `providerID: "openrouter"` primary requests.
- It clones each successful SSE or JSON response, inspects only the clone in
  the background until the first `provider` field is found, then cancels the
  clone branch. The response OpenCode consumes is untouched.
- Provider state is kept in memory per session and exposed through the
  `openrouter-provider` RPC contract (`latest` method and `selected` event).
- The TUI part subscribes to live events, hydrates state on session changes,
  and renders the badge in `prompt.footer`.

## Troubleshooting

- **Badge is missing:** confirm the selected model's provider is `openrouter`
  and send a prompt in the session. For debugging, run `opencode --standalone
  --print-logs` and look for `loading plugin` lines.
- **Provider did not update:** old state is kept on failed, malformed, or
  unsupported responses; send another successful prompt.
- **After updating the plugin:** run `/reload` or restart OpenCode if the old
  version is still loaded.

## Development

```sh
npm install
bun test
npm run typecheck
npm pack --dry-run
```

Tests cover SSE parsing across chunk boundaries and keepalives, non-streaming
JSON, malformed/error responses, reader cancellation, clone/original stream
integrity, and the server hook/RPC flow against a local mock OpenRouter SSE
server (including non-blocking first chunk delivery, live fallback updates, and
per-session isolation).

### Releasing

Run the checks, bump the version, and publish from a logged-in machine:

```sh
npm run typecheck
bun test
npm version patch
npm publish
git push --follow-tags
```

## License

MIT
