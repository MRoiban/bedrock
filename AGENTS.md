# Working on bedrock

Read `ARCHITECTURE.md` first. It is the contract: principles, non-goals and the
rules for growth. If you think it is wrong, say so in your final report instead
of silently diverging. Exact behavior lives in `docs/reference.md`; read the
sections you touch.

## Docs

- When behavior changes, update `docs/reference.md` and the author guide
  (the topic file in `packages/bedrock/guide/`; `packages/bedrock/AGENTS.md` is its
  short start page) in the same commit. Do not add implementation
  detail to `ARCHITECTURE.md`; it changes only when a principle or core concept does.
- `packages/bedrock/llms.txt` is a short index; link to sections, never copy prose into it.
- A new pebble-facing concept needs two real pebbles that use it (see ARCHITECTURE.md §3).
  If your task adds one without that, flag it in your report.

## Conventions

- Bun ≥ 1.2, TypeScript strict, ESM only. Prefer Bun built-ins (`bun:sqlite`, `Bun.serve`, `Bun.file`) over packages.
- New runtime dependencies need a one-line justification in your report. Allowed today: `drizzle-orm`, `drizzle-kit` (dev/CLI), `arctic`, `@standard-schema/spec` (types only). Ask before adding anything else.
- Small files, small functions, no clever abstractions. Code should read like it was written by one careful person.
- Comments explain *why*, never *what*.
- Errors: throw `BedrockError(code, message, hint)` for anything a user or agent can hit.
- Never touch `$HOME/.bedrock` in tests; use a temp `BEDROCK_HOME`.
- Tests that `bun link` or install a `link:` pebble use `linkedBunEnv` (`packages/bedrock/test/helpers.ts`):
  a temp `BUN_INSTALL` keeps the real link registry untouched while the package cache stays shared.

## Verification (required before reporting done)

```sh
bun install
bun run typecheck
bun test
```

All three must pass. Under full-suite load on slow machines (e.g. WSL2), the
"React starter is idempotent…" test can hit its 5 s timeout; rerun it alone
(`bun test -t "React starter"`) before treating it as a regression. Tests use `bun test`, live next to code as `*.test.ts`, and
e2e tests that start real servers go in `packages/bedrock/test/`.

## Commits

One commit per task, conventional style (`feat(db): ...`). Do not push.

## Memory
Your context resets; this repo doesn't. `WORKLOG.md` is your external memory, shared with every agent that works here. Read it when you start or resume. Keep whatever a later session would need but couldn't get from the code or git history; what that is, and how you shape it, is up to you. It's committed, so never write secrets into it.

Every so often, dream: check the memory against the repo, git log and test output, which are the ground truth, so it stays correct, current and short enough to read in full. Agents that rewrite the same page lose each other's work, so give parallel work its own file.
