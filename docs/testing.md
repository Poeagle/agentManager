# Testing

Agents uses three isolated test layers. None of them reads or writes the
normal `~/.agentmanager` or `~/.agentmanager-dev` databases.

## Commands

```bash
npm test                 # server + dashboard unit/integration tests
npm run test:coverage    # same tests with enforced coverage thresholds
npm run test:e2e         # Chromium end-to-end tests
npm run test:all         # coverage + production builds + E2E
npm --prefix dashboard run check:account-usage  # lint and type-check the usage report and account test fixtures
npm run test:regression:accounts      # includes check:account-usage
npm run test:regression:conversation  # targeted Claude and Codex conversation regressions
```

Use `npm --prefix server run test:watch` or
`npm --prefix dashboard run test:watch` while developing one package.
For a single dashboard case, pass the filter directly to its Vitest script:

```bash
npm --prefix dashboard test -- tests/ProjectViewNavigation.test.tsx -t 'case name'
```

Run Chromium and a production build sequentially when they share one worktree
and host resources. In standalone knowledge fixtures, use the startup key
initialization in `scripts/start-e2e-server.mjs` as the reference. Initializing
SQLite alone does not set up archive encryption.

Coverage reports include the full production TypeScript source (apart from
generated agent data and the browser entrypoint), including currently untested
files. The enforced percentages are repository-wide regression floors, not a
claim that only a hand-picked subset has high coverage.

`npm run install:all` installs the three lockfile dependency trees with development dependencies. `npm run test:e2e` installs missing local test dependencies and the Chromium version required by the locked Playwright package. The browser cache is reused on later runs. CI installs the Linux browser system libraries before running the same test command.

### Dependencies in a test worktree

Run browser tests from the task worktree with its own lockfile installs. A
`dashboard/node_modules` link to another checkout can resolve Mermaid's
`dist/mermaid.min.js` outside Vite's allowed files and return HTTP 403, even
when the page and the optimized imports load. Vite's separate optimizer cache
does not change file access.

Use the project install commands. They check for linked directories before
cleaning dependencies. Direct `npm ci` (including `--prefix`) bypasses the
check and can empty the link target before running any lifecycle scripts.

From the task worktree, inspect the existing directory with
`ls -ld dashboard/node_modules`. If you created it as a link, remove only the
link with `unlink dashboard/node_modules`. Then install and verify the local copy:

```bash
npm run install:dashboard
node -p "require('node:fs').realpathSync('dashboard/node_modules/mermaid/dist/mermaid.min.js')"
npm run test:e2e -- e2e/mermaid-rendering.spec.ts
```

The printed Mermaid path should be inside this worktree's
`dashboard/node_modules`. The normal E2E launcher provisions missing
test dependencies. When preparing the entire worktree in advance, use
`npm run install:all`. If npm reports blocked install scripts and the server
cannot load a native module, run the required package script under the host's
install policy before starting the browser test. Keep Vite's file access
restrictions in place.

## Layers

- `server/tests`: Vitest unit and Fastify route integration tests. Each suite
  creates a unique SQLite database under the OS temporary directory and closes
  it after the test.
- `dashboard/tests`: Vitest + jsdom + Testing Library tests for UI behavior,
  API payloads, themes and keyboard interaction.
- `e2e`: Playwright runs Fastify and Vite on ports 43110/43111 by default. The API
  launcher reserves `.test-data/e2e` for its fake home and database. It places
  uploads, agent data and bridge sockets in a separate per-run directory outside
  Git and removes both directories after the API exits. Concurrent runs use
  separate worktrees and distinct `E2E_API_PORT` / `E2E_UI_PORT` values.

## Session recovery coverage

The initial critical suite verifies:

- Claude/Codex process recognition and native UUID parsing;
- rejection of ambiguous Claude log matches and Codex rollout identities;
- SQLite migration and durable app-session to native-conversation storage;
- authenticated, per-user agent navigation state persistence;
- automatic-resume API payloads and circuit-breaker signaling;
- full browser restoration of project views and managed conversations after localStorage is
  cleared twice.

Tests that require real Claude/OpenAI credentials are intentionally excluded
from CI. Runtime CLI behavior is represented by deterministic identity fixtures;
credentialed smoke tests remain an optional manual pre-release check.

## Adding tests

Keep tests deterministic and isolated. Never point a test at a developer DB,
reuse the production ports, or depend on an installed/authenticated AI CLI.
Bug fixes should add a regression test at the lowest useful layer, plus an E2E
case only when the behavior crosses server/browser boundaries.

E2E accepts `E2E_API_PORT` / `E2E_UI_PORT` overrides. Its Vite optimizer cache is
kept under the worktree's `dashboard/.test-data/node_modules/`, separated by UI
port. Keeping the optimizer cache local prevents worktrees from reusing stale
modules and loading two React runtimes in lazy editors.
Scope `VITE_CACHE_DIR` to the UI process when running an isolated server. The
config tests exercise both the default and the explicit override.
On loaded hosts, `npm --prefix dashboard run test:coverage -- --maxWorkers=2`
limits concurrency while running the complete component suite and thresholds.

### Targeted delivery checks

- For phone IME changes, run the creation and chat cases in `compact-workspace.spec.ts` and `conversation-streaming.spec.ts`. Browser automation checks marked text, focus, commit handling and explicit submission. Verify the native candidate list on an iPhone using the nine-key Pinyin keyboard. Compare the same search field in Safari and the Home Screen app, then check agent naming and chat. If only the Home Screen app is affected, save drafts and compare before and after closing it from the app switcher and reopening it on the same build. Record the build and the result separately from automated tests.

- For Mermaid rendering changes, run `npm run test:e2e -- e2e/mermaid-rendering.spec.ts`. Add the original failing source to `e2e/mermaid-examples.ts` with the expected visible node, arrow or message counts. The gallery checks both themes and the conversation at 320, 390 and 1280 px. Review the corresponding SVG and PNG files in the Playwright output for spacing, unnecessary bends and label ownership. Add a focused assertion for each new failure before changing the renderer.
  - For routing changes, check LR, RL, TB and BT in `preserves the endpoints of complex routes`. Verify endpoint identities, separate arrowheads, label ownership and rounded turns. Run `e2e/diagram-api.spec.ts` to compare the exported diagram with chat.
  - For forks and returns, run `npm --prefix dashboard test -- tests/MermaidElk.test.ts`. The unit suite checks every subset of two or more continuing arms in forks with 2–8 arms. The browser suite generates graphs with varying depths, terminal branches and feedback. Inspect the actual stroke on each side of a card. The retry example checks both left ports, clearance, straight forward arrows and rounded bends in the exported SVG. Vite should serve the local Mermaid adapter as source and prebundle only the underlying ELK engine. When changing the alias, rerun the central branch regression with the same dependency cache and check the adapter in the served module graph.
  - At 390 × 844, `Mermaid gallery fits` records median node font sizes in `*-390-fonts.json` using the displayed SVG transform. Check the displayed size and weight in both themes. Wide phone flowcharts scroll within the reading column at their natural scale. Verify that both ends are reachable, node tracing preserves the scroll position, and the full-image preview supports detail zoom.

- Channel binding changes use `PlatformAiPanel.test.tsx` for the administrator selecting another account and the delegated member bound to their own account. `channel-workspace.test.ts` checks server enforcement, and `platform-ai.spec.ts` exercises the member's actual Channels entry.
- Codex quota or reset changes run the account regression entry in [Codex regressions](codex-regressions.md#执行入口). In `workspace-header-accounts.spec.ts`, assert the brief Provider readout and card count after one redemption, then assert the two-decimal account window when the brief snapshot is unavailable. `usage-periods.spec.ts` also checks detail precision at desktop and mobile widths.
- Shared conversation toolbar changes run `conversation-scheduled-card.spec.ts` for Projects and `platform-ai.spec.ts` for Channels. Check the displayed actions on one row after refresh. At 390 px, Projects retains sharing and scheduling, and Channels retains search, deliverables, outline, scheduling and settings. The Channels cases also check clipping with long daily usage.
- Attachment changes run `ConversationQuestionAttachments.test.tsx` and `conversation-attachments.spec.ts`. Check four outcomes separately. An unreadable drop shows a local read error before any upload request. A network error after a successful read offers a retry and the uploaded bytes match after the source disappears. A pasted attachment reaches the same composer. For a desktop WeCom drag-and-drop report, verify direct drag, paste, and a saved local copy with the same file on the affected client and deployed page. Record the deployed revision, client and browser version, whether a request started, and the browser error name if available. Keep paths and contents out of the receipt. Browser fixtures cover the application behavior. Real-client drag remains pending when the affected client or file is unavailable. The upload can be verified in the composer without sending a message.
- Preview-window changes run `document-preview.spec.ts`, `directory-preview.spec.ts`, the HTML and Mermaid preview checks in `mermaid-rendering.spec.ts`, the channel image check in `platform-ai.spec.ts`, and `tab-share-links.spec.ts`. Check the same image through a file link and the file workspace. Verify that maximizing increases the available canvas, the button and `F` both work, restoring returns a docked preview to its side panel, and close and original download work on a narrow viewport.

### Process isolation and cleanup

The Vitest setup and the E2E launcher set
`AGENTMANAGER_MANAGE_CODEX_ENGINES=false` before the server reads its runtime
configuration. Tests that exercise Engine lifecycle should use a fixture executable
or fake protocol server and explicitly own the processes they start. When a
fixture exercises native conversation cleanup, initialize the account-usage schema
for its database and stop the collection worker before closing and removing it.

Register teardown at startup. Keep the process handle, PID, or service unit
name and the test-only socket or port. On success, failure, timeout, or runner
termination, stop the owned processes and wait for them to exit before deleting
their temporary directories. Verify that the PID or unit is gone and that the
listener has been released. Apply the same check to detached processes, process
groups and transient service units, including those created for manual
verification. Check explicitly owned test databases, accounts, sessions and
external fixtures after the processes exit. Record cleanup gaps before delivery. The E2E
launcher uses an isolated database. Use `seedConversation` for pre-existing rows and a simulated engine for managed launch and recovery. Playwright requests a
graceful shutdown on Unix so the API can close its helpers and checkpoint SQLite.

Integration tests with uploads or screenshots must put attachments outside all
Git worktrees and project directories. The test database helper and E2E launcher
check inherited `TMPDIR` and can use `/tmp` outside Git on Unix. Give standalone
fixtures the same boundary when they derive attachment storage from a database path.

For startup comparisons, place the fake home and data directory side by side.
Clone the fixture database using SQLite backup or checkpoint its WAL before
copying the main file. Check that every run sees the same fixture rows before
comparing timings. Tests for Codex runtime status should model both the session
history and the verifiable process returned by the adapter. A session with no
confirmed process may remain `unknown`.

The E2E Vite server disables file watching and hot updates. Finish editing the
worktree before running browser tests so the served modules come from one
source revision. The regular development server still watches files. If Vite
reports `EMFILE` on Linux, check both the process file limit (`ulimit -n`) and
the per-user `fs.inotify.max_user_instances` limit. If an isolated run needs to
exercise hot reload and its Vite process cannot allocate native file watchers,
confirm the failed run released its processes and ports, then set polling for
only the replacement Vite process. For example, with an isolated API on 43110:

```bash
CHOKIDAR_USEPOLLING=true VITE_PORT=43111 VITE_API_TARGET=http://127.0.0.1:43110 npm --prefix dashboard run dev
```

Stop that process and verify the port was released after the run.

## WeCom outbound image coverage

`platform-ai-outbound-images.test.ts` covers local Markdown links, file access, fingerprints, Mermaid fences and the shared image limit. `platform-ai-wecom.test.ts` connects the official SDK to a local WebSocket peer and checks text-before-image ordering, uploaded bytes, media reuse, render failures and permission revocation. It supplies a fixture PNG for diagram delivery so the suite runs without installing Chromium. Test files, sockets, sessions and databases are isolated and released.

## History scanner

### Agent history load test

Run `HISTORY_LOAD_AGENTS=1000 npm --prefix server test -- tests/history-load.test.ts --reporter verbose` in an isolated worktree. Use `HISTORY_LOAD_DIVERSE=1` as well for a cache pressure run with low repetition. The fixture accepts 2–1,000 agents. It starts a temporary loopback service with its own database and key. Only native file discovery is mocked. Each agent has 50 current messages and 50 messages in a previous encrypted conversation, 2,000 characters each. The default generator repeats mixed Chinese and identifier text within each message. The alternative uses random base64 text. Neither distribution estimates real-world token counts.

The test follows `history.global` dialogue cursors through MCP over HTTP. It checks full coverage, a fresh random miss, an exact quoted miss and a unique hit in the oldest archived turn of the final agent with the correct answer. Compare the first request, the total across all pages, and the page latency distribution separately. The first scan includes loading and indexing. The next scan may start background threads. The test repeats warm lookups, overlaps two scans and reports 50 warm `history.find` requests. A client on the same event loop samples project reads during the scan and fails on HTTP errors. Check loop delay alongside these timings because requests scheduled during a stall can start late. Peak RSS includes the test runner and fixture generation. Timing is diagnostic and depends on machine load and how much fits in memory.

### Native history reader

The serial history worker uses TypeScript to find candidate byte ranges before decoding JSON. The adapter still decides which rows and messages are public. The worker inspects only the bytes actually read, wipes its reusable 4 MiB buffer between requests and keeps the 32 and 128 MiB windows request-local. Reader queue saturation and timeout still return temporary unavailability.

Run `npm --prefix server test -- tests/history-scan.test.ts tests/prompt-context.test.ts` for both file adapters. Use `npm --prefix server run bench:history` to compare whole-window decoding and byte filtering in separate processes. Each variant alternates recent messages and completed turns. Each of three rounds includes six warmups and 300 uncached reads. Check output equality, P95, P99, CPU per request and peak process RSS for dense and long records. This measures file reading and decoding, excluding API and queue time.
