# infinitecampus-mcp

MCP server for Infinite Campus (Campus Parent portal). Single-account config; linked districts are auto-discovered via CUPS SSO after primary login. Stdio transport, 20 tools across academics, daily life, documents, messaging, and a credential/district healthcheck.

## Commands

```bash
npm run build        # tsc → dist/ + esbuild bundle → dist/bundle.js
npm run bundle       # esbuild only (skip tsc)
npm run dev          # node --env-file=.env dist/index.js (requires built dist/)
npm test             # tsc typecheck + vitest run (all tests)
npm run test:watch   # vitest in watch mode
```

`dist/` is gitignored; CI rebuilds it and npm publish ships it via the `files` array in `package.json`. Rebuild locally before publishing or verifying end-to-end.

## Tool naming

All tools are prefixed `ic_` (e.g. `ic_list_grades`, `ic_get_schedule`). Every per-student tool takes `district` as its first arg; use `ic_list_districts` to get valid names.

## Response shape (`view`)

`src/view.ts` holds this server's rung vocabulary (`compact` | `full`, defaulting
to **compact**) through `createViewKit` (compact strips media URLs, full is
untouched) from `@chrischall/mcp-utils`. **All 18 read tools** (`readOnlyHint: true`) take
`view` and answer through `viewResponse`; `ic_download_document` does not — it is
a write (`destructiveHint`) whose response is a receipt with nothing to strip.
It delivers by route: local + no `inline` → the confined disk write
(`client.download`, unchanged); hosted (`isHostedEnv`) or `inline: true` →
`client.fetchDocument` (same origin fence, timeout and 50 MB cap, no disk) and
`deliverFile` from `@chrischall/mcp-utils/export` with NO disk route, so a
hosted runner never writes a file nobody can open: a signed blob link
(`documents/<uuid>/<name>`), else inline ≤ 10 MiB, else `too_large`.
`ic_list_assignments` alone also honours `brief` (its own `createViewKit` with
`brief`, over `IC_VIEWS`): one line per assignment, `<assignmentName> —
<due date | no date> — <missing|ok>`, built with mcp-utils' `briefLine` /
`briefDate` (the due date is the calendar date in the user's zone,
`MCP_USER_TZ` → host zone; IC stores a 11:59 pm local due time as the next UTC
morning). Names are teacher-written, so the lines ride in the untrusted-data
envelope as `data: string[]` (`briefResult`). A line starting with `-- ` is a
note, not an item: nothing matched is exactly `["-- none"]`, an unreadable
payload is `-- error: …`, and a name that itself starts with `-- ` or `\` gets
one leading `\`.

## Context-group hints (`_meta.mint`)

Every `registerTool` carries `_meta: schoolMeta(intent, extra?)` (`src/mint.ts`,
`mintMeta('school')` from `@chrischall/mcp-utils/mint`, the shared mcp-host
contract); `tests/mint-hints.test.ts` holds this server's intent table over the
advertised list. `ic_healthcheck` takes its hint through the mcp-utils
registrar's own `_meta` option. `ic_list_assignments`' `student` enum is built ONCE at start
(`buildStudentLabels`, bounded, all-or-nothing: a partial enum would refuse the
students it left out).

**Compact here strips media URLs and does nothing else.** That is the whole
projection, and the restraint is the point: this repo holds no captured Infinite
Campus payload and no documented field list, so nothing here can honestly say
which of IC's fields matter. A media strip is SUBTRACTIVE, so it cannot punch a
hole in a record by failing to know about a field — the failure an invented
field list would risk, where a half-filled record reads as a verified answer.
When a real payload can be captured, a field projection belongs beside it.

**There is no `raw` rung.** It is in the fleet vocabulary but not in `IC_VIEWS`,
so the *schema* rejects `view: "raw"` rather than the handler silently aliasing
it to something else. A tool must never advertise a rung it does not honour.

`view` is read off `rawArgs`, never off the parsed args, and never reaches
Infinite Campus: each handler still does `argsSchema.parse(rawArgs)` (zod strips
unknown keys) and builds its URL from named fields. Nothing in `src/` spreads
raw args into a request — `tests/view.test.ts` asserts it on the recorded
`ICClient.request` calls, which is how two sibling repos leaked it.

## Architecture

```
src/
  index.ts             # MCP server entry — loadDotenvSafely + runMcp (both from
                       #   @chrischall/mcp-utils): registers all tools, stdio transport, graceful shutdown
  auth.ts              # resolveAuth(): two-path priority (env vars → fetchproxy fallback). Pattern A template
  config.ts            # loadAccount() — IC_* env loader over mcp-utils readEnvVar.
                       #   IC_BASE_URL+IC_DISTRICT required;
                       #   IC_USERNAME+IC_PASSWORD optional (both or neither — partial = error)
  session-cache.ts     # createSessionCache() — the on-disk session cache for the
                       #   PRIMARY district ($MCP_DATA_DIR/.infinitecampus-mcp/
                       #   session-<district>.json, 0600), bound to a salted digest of
                       #   (baseUrl, username, password). Fetchproxy mode declines: no
                       #   identity to bind to, so a restored record could be another
                       #   account's session at the same instance
  client.ts            # ICClient — one CookieSessionManager (mcp-utils/session) per district,
                       #   lazy single-flight login, 401 replay via withSession, CUPS
                       #   linked-district discovery, download(). Accepts preloaded cookies
  tools/
    _shared.ts         # findStudent, featureDisabled, checkFeatureDisabled, is404,
                       #   toArray — shared 404/feature-flag helpers (tools return
                       #   results via mcp-utils' textResult directly)
    districts.ts       # ic_list_districts
    students.ts        # ic_list_students
    schedule.ts        # ic_get_schedule
    assignments.ts     # ic_list_assignments
    grades.ts          # ic_list_grades
    recent_grades.ts   # ic_list_recent_grades (default 14d window)
    attendance.ts      # ic_list_attendance (per-course summary)
    attendance_events.ts # ic_list_attendance_events
    calendar.ts        # ic_list_school_days
    behavior.ts        # ic_list_behavior (FeatureDisabled-aware)
    foodservice.ts     # ic_list_food_service (FeatureDisabled-aware)
    messages.ts        # ic_list_messages, ic_get_message
    documents.ts       # ic_list_documents, ic_download_document
    teachers.ts        # ic_list_teachers
    assessments.ts     # ic_list_assessments
    fees.ts            # ic_list_fees
    features.ts        # ic_get_features
tests/                 # vitest — mirrors src/ layout; mocks ICClient.request / .download
docs/endpoints.md      # IC endpoint inventory (discovered vs. shipped)
```

Each `tools/*.ts` exports `register<Domain>Tools(server, client)`. Tool schemas use the `argsSchema = z.object({...})` const pattern. SDK v2 takes a zod SCHEMA as `inputSchema`, not the raw shape v1 wanted, so a read tool re-wraps: `inputSchema: z.object({ ...argsSchema.shape, view: viewArg() })`, while a write tool — which has no `view` to add — passes the const straight through (`inputSchema: downloadArgs`, src/tools/documents.ts:75). Either way the handler runs `argsSchema.parse(rawArgs)` — single source of truth that also stays safe when handlers are invoked from unit tests outside the MCP request path. `view` deliberately lives outside `argsSchema`, so the parse that feeds the URL cannot see it.

## Environment

```
IC_BASE_URL=https://campus.<district>.k12.example.us  # https only, required (both auth paths)
IC_DISTRICT=<appName>                                 # district appName path segment, required (both auth paths)
IC_USERNAME=<parent username>                         # optional (set with IC_PASSWORD for password login)
IC_PASSWORD=<parent password>                         # optional (set with IC_USERNAME for password login)
IC_SESSION_CACHE=false                                # optional. Disable the on-disk session cache (default on)
IC_SESSION_FILE=<path>                                # optional. Cache path; defaults to
                                                      #   $MCP_DATA_DIR/.infinitecampus-mcp/session-<district>.json
IC_NAME=<friendly name>                               # optional, defaults to IC_DISTRICT
IC_DOWNLOAD_DIR=<absolute path>                       # optional. The only directory ic_download_document
                                                      #   writes into; defaults to ~/Downloads
IC_DISABLE_FETCHPROXY=1                               # optional, "1|true|yes|on" → skip fetchproxy fallback
```

`loadAccount()` trims whitespace and treats blanks, the literals `undefined`/`null`, and unsubstituted `${FOO}` placeholders as missing (via mcp-utils' `readEnvVar`) — protects against MCP hosts passing `.mcp.json` env blocks through unexpanded. `.env` is loaded at process start by `loadDotenvSafely` (mcp-utils; forces dotenv's `quiet: true` since stdout is reserved for JSON-RPC). Partial creds (one of IC_USERNAME/IC_PASSWORD set without the other) are treated as a user mistake and throw rather than falling through to fetchproxy — masking typos would be worse than failing loudly.

Linked districts (parent has kids in 2+ IC instances under the same SSO) are added dynamically by `ICClient.discoverLinkedDistricts()` after primary login — no extra config. For truly separate credentials, run two MCP instances. In fetchproxy mode, discovery runs lazily on the first primary-district request (since `login()` is skipped).

## Auth resolution (Pattern A template)

`src/auth.ts` is the canonical "browser-bootstrap + Node-direct" shape used across our MCP family (ofw-mcp, resy-mcp, opentable-mcp, zola-mcp, signupgenius-mcp, …). Two paths, priority order:

1. **Env-var credentials** (`IC_USERNAME` + `IC_PASSWORD` + `IC_BASE_URL` + `IC_DISTRICT`) → `loadAccount()` returns a full Account; `ICClient.login()` POSTs to `verify.jsp` exactly as before. Unchanged from pre-fetchproxy behavior.
2. **fetchproxy fallback** → `@fetchproxy/bootstrap` opens a one-shot WebSocket bridge to the extension, reads `JSESSIONID` (HttpOnly, via `chrome.cookies.get`) + `XSRF-TOKEN` from a signed-in IC portal tab, closes the bridge. The client gets pre-loaded cookies in place of running `verify.jsp`. All subsequent IC calls go out via plain Node `fetch()` — fetchproxy is NOT in the request hot path. Bridge errors are classified via `@chrischall/mcp-utils/fetchproxy` (`classifyBridgeError` / `FetchproxyBridgeDownError`) into actionable messages.

CUPS linked-district token-minting still happens entirely in Node — it just needs the primary district's cookies, which the lift supplies. On a 401 or TTL expiry in fetchproxy mode the client **re-lifts** the browser session rather than attempting `verify.jsp` with empty creds; only when the browser session is itself dead does it surface an actionable error. No restart is required. Every primary mint runs `discoverLinkedDistricts` — in fetchproxy mode from `login()`'s lift branch, in env mode from `mintSessionCookie()` — so a linked district that loses its session is re-seeded by the primary's renewal.

`@fetchproxy/bootstrap` is mocked at the module boundary in `tests/auth.test.ts`. Existing tool tests don't import it — they exercise `ICClient` directly.

## Testing

Tests live under `tests/` mirroring `src/`. Run with `npm test`. No real API calls — `ICClient.request` (and `ICClient.download` for `documents`) are mocked via `vi.spyOn`.

`vitest.config.ts` enforces **100% lines/functions/branches/statements** on `src/**` excluding `src/index.ts` (the stdio entry point). Adding a new tool or branch requires tests to keep CI green.

Most tool tests mock `server.registerTool` and call the captured handler directly — fast, and fine for a handler's own logic. **`tests/view.test.ts` does not**: it drives real tools through `createTestHarness` (`@chrischall/mcp-utils/test`) and the client RPC path, because a handler test cannot see whether a tool was WIRED. That is not a hypothetical: eventbrite-mcp shipped `viewResponse` unit-tested and green while 14 of its 26 tools never called it. The audit block at the end of that file reads the advertised `tools/list` schema and asserts the tool count (19) and that every `readOnlyHint` tool declares `view` — so a tool added without it fails the suite rather than the next caller.

## Plugin / Marketplace / Registry

```
.claude-plugin/plugin.json       # Claude Code plugin manifest (skill + .mcp.json ref)
.claude-plugin/marketplace.json  # Marketplace catalog entry
.mcp.json                        # Plugin-runtime MCP server config (npx -y the published package; a git-source install has no dist/)
manifest.json                    # MCPB / DXT bundle manifest (user_config + tool catalog)
server.json                      # modelcontextprotocol/registry entry
mint.yaml                        # mcp-host hosting manifest (env / egress / state for registration)
skills/ic/SKILL.md               # Claude Code skill — when/how to use the tools (packaged .skill file, zipped in Release workflow)
```

None of these are part of the MCP runtime — they exist for distribution (Claude Code plugin marketplace, MCPB, MCP Registry, ClawHub).

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

## Publishing constraints

The MCP Registry's [server.schema.json](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json) caps `server.json`'s `description` at **100 characters**. Values over that fail `mcp-publisher publish` with HTTP 422 (`validation failed: expected length <= 100, location: body.description`). The other description fields (`manifest.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`) have no published length constraint and can stay longer.

Sanity-check before committing a description change:

```bash
jq -r '.description | length' server.json
```

## Versioning

The version string lives in several files, **all kept in sync by release-please** — don't edit them by hand:

1. `package.json` → `"version"` + `package-lock.json` (the `node` release-type updates both)
2. `src/index.ts` → `version: '…'` on the `COMMON` const, marked `// x-release-please-version` (extra-file)
3. `manifest.json` → `"version"` (extra-file)
4. `server.json` → top-level `"version"` and `packages[*].version` (extra-files)
5. `.claude-plugin/plugin.json` → `"version"` (extra-file)
6. `.claude-plugin/marketplace.json` → `metadata.version` and `plugins[*].version` (extra-files)

(See `release-please-config.json` → `extra-files`.) `tests/version-sync.test.ts` enforces that every `x-release-please-version` annotation in `src/` matches `package.json` — add that marker to any new version-bearing constant.

### Release flow

Commits land on `main` via PR. release-please (`.github/workflows/release-please.yml`) opens or updates a `chore(main): release X.Y.Z` PR whenever Conventional-Commit messages (`feat:`, `fix:`, etc.) accumulate. Merging the release PR creates the tag and a GitHub Release; the `publish` job then packs `.mcpb` + `.skill`, publishes to npm with provenance, and pushes to the MCP Registry.

### Important

Do NOT manually bump versions or create tags unless the user explicitly asks. release-please owns versioning.

## Gotchas

- **ESM + NodeNext**: imports must use `.js` extensions even for `.ts` source files (e.g. `import { loadAccount } from './config.js'`).
- **stdio transport**: the server logs to **stderr only** — stdout is reserved for JSON-RPC. `dotenv` is loaded with `quiet: true` for the same reason; any extra stdout output corrupts the stream.
- **Per-district session managers**: `ICClient` keeps one `CookieSessionManager` (from `@chrischall/mcp-utils/session`) per district (cookie header + XSRF token). The manager single-flights concurrent logins, replays a 401'd request exactly once via `withSession`, and caches the permanent fetchproxy no-creds error (`AuthFailedError.permanent`). Linked-district sessions are minted by CUPS discovery and installed into the linked district's manager via `seed()` (fresh `maxAgeMs` clock; detaches any in-flight linked login so a late resolution can't overwrite the seed). The linked manager's `login` re-auths through the primary (which re-runs discovery + re-seeds) and returns its `current` session.
- **Session TTL**: 5h (`SESSION_TTL_MS`), passed as the manager's `maxAgeMs` — `ensure()` proactively invalidates and re-logs-in a session older than the TTL (single-flight, so a stale burst coalesces onto ONE re-login). On 401 for a linked district, `detectExpiredSession` invalidates the primary + all sibling linked sessions so the re-login rediscovers via CUPS. The re-login-failed branch of `withSession` is surfaced via the `onReplayLoginError` hook (rethrows the actionable login error instead of a generic `SessionExpiredError`).
- **Login auth state**: `verify.jsp` returns 200 with `<AUTHENTICATION>state</AUTHENTICATION>` — `password-error`, `account-locked`, etc. The body is parsed and surfaced as an `AuthFailedError` with the reason, not a generic failure.
- **Cookie jar**: IC's login response sends ~20 Set-Cookie headers including deletion markers (`Max-Age=0`). `parseSetCookies` filters those out and dedupes by name — sending both delete and set forms (e.g. `appName=`) makes IC reject the request with "conflicting app name values".
- **FeatureDisabled**: many districts disable modules (behavior, food service, assessments). Tools probe `checkFeatureDisabled` against the per-structure `displayOptions` allow-list first, then fall through with an `is404` backstop — both paths return `{warning: 'FeatureDisabled', feature, district, data: []}` instead of throwing.
- **Features cache**: `getFeatures` caches per `(district, structureID)` for the session TTL — flags rarely change mid-session.
- **`ic_download_document`** is the only write/IO tool (writes to disk on a local install; hosted, it returns a blob link and writes nothing). Writes are confined to `IC_DOWNLOAD_DIR` (default `~/Downloads`; relative `destinationPath`s resolve against it): the parent is realpath'd and must sit inside it, a symlinked destination is refused even with `overwrite` — re-enforced at open time with `O_NOFOLLOW`, since a link can be planted while the document is fetched — and the write uses `O_EXCL` unless `overwrite: true` (fleet-audit#145, #212). Containment is mcp-utils `assertPathWithinRoots` on the real parent, and the write is mcp-utils `writeFileSafe` (mode 0600). It also pre-flights directory destinations, a missing parent dir and existing files — all before any request. Supports absolute URLs as well as relative `/campus/...` paths, but the resolved URL must be **https on the district's own origin** — anything else is refused with `DocumentOriginNotAllowed` before any request, because the fetch carries the parent's IC session cookies and `documentId` is model-controlled (fleet-audit#144).
- **Endpoint discovery**: paths are derived from `schwartzpub/ic_parent_api` (Python). When IC ships portal updates, check that repo first. `docs/endpoints.md` tracks every discovered endpoint and whether it's shipped.
