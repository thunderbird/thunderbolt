/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Command-line surface for the thunderbolt CLI: version, help text, canonical
 * syntax parsing. No I/O happens here — the caller decides what to do with the
 * result.
 */

import { piThinkingLevels as thinkingLevels } from '../../shared/reasoning-effort.ts'
import type {
  BridgeConfig,
  BridgeProtocol,
  BridgeTransport,
  CommandSyntaxRunConfig,
  CommandSyntaxServeConfig,
  ParsedCommandSyntax,
  ThinkingLevel,
} from './agent/types.ts'
import { defaultCloudUrl } from './auth/config.ts'
import { minContextWindow } from '../../shared/agent-core/compaction.ts'
import { parseContextWindow } from './provider-runtime/context-window.ts'
import { cliVersion } from './version.ts'

export { cliVersion }

const defaultTransport: BridgeTransport = 'wss'

const transports: readonly BridgeTransport[] = ['wss', 'iroh']

/** Default `--port` per bridge protocol — distinct so `acp` and `mcp` bridges
 *  can run side by side without colliding on their defaults. */
const defaultBridgePort: Record<BridgeProtocol, number> = { acp: 8839, mcp: 8840 }

/** Usage text printed by `--help`/`-h`. */
export const helpText = `⚡ thunderbolt v${cliVersion} — a single-binary terminal coding agent.

USAGE
  thunderbolt [options] [prompt]
  thunderbolt agent [options] [prompt]
  thunderbolt config
  thunderbolt login
  thunderbolt logout
  thunderbolt update
  thunderbolt acp serve [options]
  thunderbolt acp --transport <wss|iroh> [--port N] -- <agent-cmd...>
  thunderbolt mcp --transport <wss|iroh> [--port N] -- <server-cmd...>
  thunderbolt acp connect <ticket|nodeid> [-- <local-client-cmd...>]
  thunderbolt mcp connect <ticket|nodeid> [-- <local-client-cmd...>]
  thunderbolt iroh <id | pair | allow <nodeid>>

  With a prompt, runs it once and exits. With no prompt, starts an
  interactive REPL. Provider profiles and account models resolve when the run starts.

SUBCOMMANDS
  agent       run the coding agent (default when omitted)
  config      manage Thunderbolt and provider profiles
  login       authenticate this CLI with your Thunderbolt account in the browser
  logout      revoke and clear the stored Thunderbolt web session; keep or delete local data
  update      replace this release binary with the latest release
  acp serve   expose THIS coding agent, rooted at current directory, as a stdio ACP server
  acp         bridge a local stdio ACP agent over the network the app can reach
  mcp         bridge a local stdio MCP server over the network the app can reach
  iroh        manage the P2P identity / pairing ticket / peer allowlist

TOOLS
  bash      run shell commands
  read      read a file
  write     create or overwrite a file
  edit      replace a span within a file
  webfetch  read a specific HTTP or HTTPS URL

OPTIONS
  -m, --model <id>      per-process model override
      --provider <id>   per-process profile ID or unique provider/label shorthand
      --base-url <url>  per-process OpenAI-compatible base URL override
      --context-window <tokens>
                        per-process OpenAI-compatible context window (default: the
                        profile's saved size, else 128K); sizes automatic compaction
      --api-key <key>   compatibility-only per-process provider key override;
                        command-line keys may appear in shell history or process listings
      --thinking <lvl>  reasoning depth: ${thinkingLevels.join(' | ')} (default: medium)
                        Levels follow model support and may be mapped to a supported level.
                        When off is unsupported (e.g. GLM 5.3), uses medium if available,
                        otherwise the lowest enabled level; reasoning remains on.
  -y, --yolo            start in yolo permission mode (alias:
                        --dangerously-skip-permissions)
      --no-tui          use the plain readline REPL, not the interactive TUI
                        (the TUI is the default when stdout is a terminal)
      --fullscreen      use the alternate screen; native scrollback is unavailable
  -h, --help            show this help and exit
  -v, --version         print the version and exit

INTERACTIVE COMMANDS
  /providers   manage and switch provider profiles
  /models      select a model for the active provider
  /login       authenticate a Thunderbolt account with web login
  /logout      revoke and clear the stored Thunderbolt web session; keep or delete local data
  /permissions choose any permission mode
  /compact [instructions]
               summarize earlier conversation to free up context
               (also runs automatically when the context is nearly full)
  /resume [--all]
               continue an earlier chat from this folder (--all: every chat)
  /sync on|off|status
               sync chats with your account, stop syncing, or show where it stands
               (no argument opens a menu)
  /<skill>     load an enabled skill from your account (not in one-shot runs)
  Shift+Tab    cycle ask → accept-edits → read-only → yolo (TUI only)

BRIDGE OPTIONS (acp / mcp)
      --transport <t>   network transport: ${transports.join(' | ')} (default: ${defaultTransport})
      --port <n>        listen port, wss only (default: acp ${defaultBridgePort.acp}, mcp ${defaultBridgePort.mcp})
      --                everything after this is the stdio command to spawn

IROH TRANSPORT (P2P, end-to-end encrypted)
  thunderbolt iroh id                print the ACP bridge NodeId + connection ticket
  thunderbolt iroh pair              print an ACP ticket to share out-of-band
  thunderbolt iroh allow <nodeid>    trust a peer (the allowlist is the auth gate)
  Only allowlisted peers may drive an iroh bridge; the NodeId is an ed25519 key,
  so the QUIC handshake authenticates and end-to-end encrypts every session.
  iroh id|pair are ACP-only — the MCP bridge has its own NodeId, printed by
  thunderbolt mcp --transport iroh on startup.

ACCOUNT AUTHENTICATION
  thunderbolt login always uses the web device grant. Open the printed link (or scan
  the QR) and approve in the app to bind this CLI to your account. Set
  THUNDERBOLT_CLOUD_URL to a self-hosted backend (default ${defaultCloudUrl}).
  THUNDERBOLT_TOKEN is an environment-managed PAT for direct managed inference and bridges only.
  It cannot be cleared or device-bound by the CLI. Confidential models require web login.

EXAMPLES
  thunderbolt "fix the failing test in utils.ts"
  thunderbolt --thinking high "refactor the auth module"
  thunderbolt --yolo "run the test suite and fix what breaks"
  thunderbolt --provider work-openai --model gpt-custom "review this repository"
  thunderbolt config
  thunderbolt
  thunderbolt --provider local --base-url http://localhost:11434/v1 --model llama3.3 "hello"
  thunderbolt acp --transport wss -- npx @zed-industries/claude-code-acp
  thunderbolt mcp --transport wss --port 9001 -- uvx mcp-server-fetch
  thunderbolt acp --transport iroh -- thunderbolt acp serve   # share THIS agent
  thunderbolt acp --transport iroh -- npx @zed-industries/claude-code-acp
  thunderbolt iroh id
  thunderbolt acp connect endpoint1abc…   # dial a remote iroh bridge

Provider, model, key, and URL flags affect only the current process and are never
persisted. Run thunderbolt in a terminal for first-run setup, or thunderbolt config
to manage saved profiles.`

/** Type guard: is `value` one of the supported {@link ThinkingLevel}s? */
const isThinkingLevel = (value: string): value is ThinkingLevel => (thinkingLevels as readonly string[]).includes(value)

/** Flag/positional state accumulated while scanning argv. */
type Flags = {
  readonly model?: string
  readonly yolo: boolean
  readonly noTui: boolean
  readonly fullscreen: boolean
  readonly thinking: ThinkingLevel
  readonly provider?: string
  readonly baseUrl?: string
  readonly contextWindow?: number
  readonly apiKey?: string
  readonly positionals: readonly string[]
}

const defaultFlags: Flags = {
  yolo: false,
  noTui: false,
  fullscreen: false,
  thinking: 'medium',
  positionals: [],
}

/** Outcome of scanning argv: resolved flags, or a parse error message. */
type ScanResult = { readonly ok: true; readonly flags: Flags } | { readonly ok: false; readonly message: string }

/**
 * Recursively folds the token stream into {@link Flags}. Value-taking flags
 * consume the following token; anything unrecognized becomes a positional.
 */
const scanTokens = (tokens: readonly string[], index: number, flags: Flags): ScanResult => {
  if (index >= tokens.length) return { ok: true, flags }

  const token = tokens[index]
  const next = tokens[index + 1]

  if (token === '--model' || token === '-m') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --model requires a value' }
    return scanTokens(tokens, index + 2, { ...flags, model: next })
  }

  if (token === '--provider') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --provider requires a value' }
    return scanTokens(tokens, index + 2, { ...flags, provider: next })
  }

  if (token === '--base-url') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --base-url requires a value' }
    return scanTokens(tokens, index + 2, { ...flags, baseUrl: next })
  }

  if (token === '--context-window') {
    const contextWindow = next === undefined ? null : parseContextWindow(next)
    if (contextWindow === null) {
      return {
        ok: false,
        message: `thunderbolt: --context-window requires a whole number of tokens, at least ${minContextWindow}`,
      }
    }
    return scanTokens(tokens, index + 2, { ...flags, contextWindow })
  }

  if (token === '--api-key') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --api-key requires a value' }
    return scanTokens(tokens, index + 2, { ...flags, apiKey: next })
  }

  if (token === '--thinking') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --thinking requires a value' }
    if (!isThinkingLevel(next)) {
      return {
        ok: false,
        message: `thunderbolt: invalid --thinking level '${next}' (expected one of: ${thinkingLevels.join(', ')})`,
      }
    }
    return scanTokens(tokens, index + 2, { ...flags, thinking: next })
  }

  if (token === '--yolo' || token === '-y' || token === '--dangerously-skip-permissions') {
    return scanTokens(tokens, index + 1, { ...flags, yolo: true })
  }

  if (token === '--no-tui') {
    return scanTokens(tokens, index + 1, { ...flags, noTui: true })
  }

  if (token === '--fullscreen') {
    return scanTokens(tokens, index + 1, { ...flags, fullscreen: true })
  }

  return scanTokens(tokens, index + 1, { ...flags, positionals: [...flags.positionals, token] })
}

/** Bridge flag state accumulated while scanning the tokens before `--`. */
type BridgeFlags = { readonly transport: BridgeTransport; readonly port: number }

type BridgeScanResult =
  | { readonly ok: true; readonly flags: BridgeFlags }
  | { readonly ok: false; readonly message: string }

/** Type guard: is `value` a supported {@link BridgeTransport}? */
const isTransport = (value: string): value is BridgeTransport => (transports as readonly string[]).includes(value)

/**
 * Folds the bridge flag tokens (everything before the `--` separator) into
 * {@link BridgeFlags}. Only `--transport` and `--port` are recognized; an
 * unknown token is reported as a likely missing `--` before the agent command.
 */
const scanBridgeFlags = (tokens: readonly string[], index: number, flags: BridgeFlags): BridgeScanResult => {
  if (index >= tokens.length) return { ok: true, flags }

  const token = tokens[index]
  const next = tokens[index + 1]

  if (token === '--transport') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --transport requires a value' }
    if (!isTransport(next)) {
      return {
        ok: false,
        message: `thunderbolt: invalid --transport '${next}' (expected one of: ${transports.join(', ')})`,
      }
    }
    return scanBridgeFlags(tokens, index + 2, { ...flags, transport: next })
  }

  if (token === '--port') {
    if (next === undefined) return { ok: false, message: 'thunderbolt: --port requires a value' }
    // Digits-only so `0x10`/`1e3`/` 5 ` don't slip past `Number` coercion.
    if (!/^\d+$/.test(next) || Number(next) > 65535) {
      return { ok: false, message: `thunderbolt: invalid --port '${next}' (expected an integer 0-65535)` }
    }
    return scanBridgeFlags(tokens, index + 2, { ...flags, port: Number(next) })
  }

  return {
    ok: false,
    message: `thunderbolt: unrecognized bridge option '${token}' (did you forget '--' before the command?)`,
  }
}

type ParsedSyntaxKind<Kind extends ParsedCommandSyntax['kind']> = Extract<ParsedCommandSyntax, { kind: Kind }>
type SyntaxParseFailure = ParsedSyntaxKind<'help'> | ParsedSyntaxKind<'error'>

/**
 * Parses an `acp`/`mcp` bridge invocation. Splits the tokens at the first `--`
 * separator: flags before it, the stdio command to spawn after it.
 */
const parseBridgeArgs = (protocol: BridgeProtocol, rest: string[]): ParsedSyntaxKind<'bridge'> | SyntaxParseFailure => {
  const separator = rest.indexOf('--')
  const flagTokens = separator === -1 ? rest : rest.slice(0, separator)
  const command = separator === -1 ? [] : rest.slice(separator + 1)

  if (flagTokens.includes('--help') || flagTokens.includes('-h')) return { kind: 'help' }

  const scan = scanBridgeFlags(flagTokens, 0, { transport: defaultTransport, port: defaultBridgePort[protocol] })
  if (!scan.ok) return { kind: 'error', message: scan.message }

  if (command.length === 0) {
    return {
      kind: 'error',
      message: `thunderbolt ${protocol}: missing agent command (e.g. thunderbolt ${protocol} --transport ${defaultTransport} -- <command...>)`,
    }
  }

  const config: BridgeConfig = { protocol, transport: scan.flags.transport, port: scan.flags.port, command }
  return { kind: 'bridge', config }
}

/**
 * Parses an `acp`/`mcp connect` invocation: dial a remote iroh bridge by ticket
 * or NodeId, optionally spawning a local client after `--`. The first token is
 * the dial target; everything after `--` is the local stdio command.
 */
const parseConnectArgs = (
  protocol: BridgeProtocol,
  rest: string[],
): ParsedSyntaxKind<'connect'> | SyntaxParseFailure => {
  const separator = rest.indexOf('--')
  const before = separator === -1 ? rest : rest.slice(0, separator)
  const command = separator === -1 ? [] : rest.slice(separator + 1)

  if (before.includes('--help') || before.includes('-h')) return { kind: 'help' }

  const target = before[0]
  if (target === undefined) {
    return { kind: 'error', message: `thunderbolt ${protocol} connect: missing <ticket|nodeid> to dial` }
  }
  if (before.length > 1) {
    return {
      kind: 'error',
      message: `thunderbolt ${protocol} connect: unexpected argument '${before[1]}' (did you forget '--' before the command?)`,
    }
  }

  return { kind: 'connect', config: { protocol, target, command } }
}

/** Builds canonical execution fields without resolving provider state. */
const buildCommandExecutionConfig = (flags: Flags, cwd: string): CommandSyntaxServeConfig => ({
  cwd,
  yolo: flags.yolo,
  thinking: flags.thinking,
  selection: {
    providerId: flags.provider,
    model: flags.model,
    apiKey: flags.apiKey,
    baseUrl: flags.baseUrl,
    contextWindow: flags.contextWindow,
  },
})

/**
 * Parses an `acp serve` invocation: run the built-in agent as a stdio ACP
 * server. Reuses the run-flag scanner (`--model`/`--provider`/`--base-url`/
 * `--api-key`/`--thinking`/`--yolo`); `cwd` captures trusted launch directory
 * that scopes every ACP session. Client-supplied cwd values are ignored. No
 * positional prompt is accepted.
 */
const parseServeSyntax = (
  rest: string[],
  cwd: string,
): ParsedSyntaxKind<'acp-serve'> | ParsedSyntaxKind<'version'> | SyntaxParseFailure => {
  if (rest.includes('--help') || rest.includes('-h')) return { kind: 'help' }
  if (rest.includes('--version') || rest.includes('-v')) return { kind: 'version' }

  const scan = scanTokens(rest, 0, defaultFlags)
  if (!scan.ok) return { kind: 'error', message: scan.message }
  if (scan.flags.positionals.length > 0) {
    return { kind: 'error', message: `thunderbolt acp serve: unexpected argument '${scan.flags.positionals[0]}'` }
  }

  const config = buildCommandExecutionConfig(scan.flags, cwd)
  return { kind: 'acp-serve', config }
}

/**
 * Parses a standalone account action. Both actions take no positional arguments.
 */
const parseAccountArgs = (
  action: 'login' | 'logout',
  rest: string[],
): ParsedSyntaxKind<'login'> | ParsedSyntaxKind<'logout'> | SyntaxParseFailure => {
  if (rest.includes('--help') || rest.includes('-h')) return { kind: 'help' }
  if (rest.length > 0) return { kind: 'error', message: `thunderbolt ${action}: unexpected argument '${rest[0]}'` }
  return { kind: action }
}

/**
 * Parses a `thunderbolt iroh` admin invocation into its sub-action
 * (`id` | `pair` | `allow <nodeid>`).
 */
const parseIrohAdminArgs = (rest: string[]): ParsedSyntaxKind<'iroh-admin'> | SyntaxParseFailure => {
  const action = rest[0]
  if (action === undefined || action === '--help' || action === '-h') return { kind: 'help' }
  if (action === 'id') return { kind: 'iroh-admin', action: { kind: 'id' } }
  if (action === 'pair') return { kind: 'iroh-admin', action: { kind: 'pair' } }
  if (action === 'allow') {
    const nodeId = rest[1]
    if (nodeId === undefined) return { kind: 'error', message: 'thunderbolt iroh allow: missing <nodeid>' }
    return { kind: 'iroh-admin', action: { kind: 'allow', nodeId } }
  }
  return {
    kind: 'error',
    message: `thunderbolt iroh: unknown action '${action}' (expected: id | pair | allow <nodeid>)`,
  }
}

/**
 * Parses CLI arguments (already stripped of runtime/script — pass
 * `Bun.argv.slice(2)`) into unresolved canonical syntax. Pure: no I/O, no exits.
 *
 * @param argv - the raw argument tokens
 * @returns a terminal info action (`help`/`version`/`error`), a syntactic run
 *   selection, or a bridge with a {@link BridgeConfig}
 */
export const parseCommandSyntax = (argv: string[], cwd?: string): ParsedCommandSyntax => {
  const subcommand = argv[0]
  if (subcommand === 'login' || subcommand === 'logout') return parseAccountArgs(subcommand, argv.slice(1))
  if (subcommand === 'update') {
    const argument = argv[1]
    if (argument === undefined) return { kind: 'update' }
    if (argument === '--help' || argument === '-h') return { kind: 'help' }
    return { kind: 'error', message: `thunderbolt update: unexpected argument '${argument}'` }
  }
  if (subcommand === 'db') {
    if (argv[1] === 'check' && argv.length === 2) return { kind: 'db-check' }
    return { kind: 'error', message: `thunderbolt db: unknown action '${argv[1] ?? ''}' (expected: check)` }
  }
  if (subcommand === 'config') {
    const argument = argv[1]
    if (argument === undefined) return { kind: 'config' }
    if (argument === '--help' || argument === '-h') return { kind: 'help' }
    return { kind: 'error', message: `thunderbolt config: unexpected argument '${argument}'` }
  }
  if (subcommand === 'iroh') return parseIrohAdminArgs(argv.slice(1))
  if (subcommand === 'acp' || subcommand === 'mcp') {
    if (subcommand === 'acp' && argv[1] === 'serve') {
      return parseServeSyntax(argv.slice(2), cwd ?? process.cwd())
    }
    if (argv[1] === 'connect') return parseConnectArgs(subcommand, argv.slice(2))
    return parseBridgeArgs(subcommand, argv.slice(1))
  }

  if (argv.includes('--help') || argv.includes('-h')) return { kind: 'help' }
  if (argv.includes('--version') || argv.includes('-v')) return { kind: 'version' }

  const tokens = subcommand === 'agent' ? argv.slice(1) : argv
  const scan = scanTokens(tokens, 0, defaultFlags)
  if (!scan.ok) return { kind: 'error', message: scan.message }

  const prompt = scan.flags.positionals.join(' ')
  const base = buildCommandExecutionConfig(scan.flags, cwd ?? process.cwd())
  const config: CommandSyntaxRunConfig =
    prompt.length > 0
      ? { ...base, fullscreen: scan.flags.fullscreen, mode: 'oneshot', prompt }
      : { ...base, fullscreen: scan.flags.fullscreen, mode: 'repl', noTui: scan.flags.noTui }
  return { kind: 'run', config }
}
