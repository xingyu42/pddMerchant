# pdd-cli Agent Context

`pdd-cli` is a JavaScript ESM CLI for Pinduoduo merchant operations, requiring Node.js >= 24. It uses Commander and Patchright/Chromium to reuse the merchant frontend runtime, calling business endpoints through explicit `page-api` (in-page signed request client) and `yingxiao-api` (mms token exchange + Anti-Content direct POST) strategies; narrow response listeners remain only for login/mall probes and source scraping. There is no TypeScript or build step; check `package.json` for scripts.

## Architecture

- `bin/pdd.js` defines global options and delegates command registration to `src/commands/registry/`; keep domain logic out of it.
- `withCommand()` owns auth/account/mall context, timeout/abort, fixture mode, batch mode, and envelope emission; `src/commands/_runner.js` is a facade over `src/commands/runner/`.
- Keep dependencies flowing `commands -> services -> adapter -> infra`; avoid reverse imports.
- For detailed file routes, contracts, and runtime configuration, start from `docs/architecture-overview.md` and `docs/adr/`. If local `.trellis/index.md` exists, consult relevant entries and save confirmed project decisions in the owning topic using mini-trellis-remember. Keep personal memory local.

## Core Contracts

- Preserve the envelope top-level shape `{ ok, command, data, error, meta }`.
- Use `PddCliError` and `ExitCodes` from `src/infra/errors.js`; do not invent ad-hoc error shapes.
- Keep `--json` stdout to one JSON line; human diagnostics can go to stderr.
- Use `src/infra/logger.js` or `ctx.log` for logs; do not add runtime `console.log`.
- Sensitive values are fingerprint-redacted by logger/output. Do not print raw cookies, Anti-Content, authorization, QR content, credentials, mobile/phone, address/receiver, goods images, or encrypted credential data.
- Accounts and encrypted auth state use SQLite (`data/pdd.db`, overridden by `PDD_DB_PATH`); the generated `master.key` lives beside the DB (default `data/master.key`). Both are sensitive: never commit or expose them, and back them up together. Auth updates use account leases + revision CAS (compare-and-swap); account removal cascades to related data.
- Do not commit or expose credentials or sensitive runtime data, including files under `data/`, `log/`, and environment-overridden paths.
- Goods write commands require `--confirm`; without it they return dry-run data.
- Diagnostic reports contain factual metrics and data availability, not operating advice or scores.
- Endpoint fixtures are keyed `endpoints/<spec.name>.json`; tests build them with factories in `test/fixtures/test-data.js`.
- Merchant authentication is checked on demand at login, ordinary commands, and doctor; successful commands re-verify before persistence. Ordinary commands, login and doctor never launch or depend on a background process; `pdd daemon` (console, takeover, optional patrol; see `docs/adr/0003-reintroduce-explicit-daemon-console.md`) is started explicitly.

## Verification Checklist

- Run targeted tests with `npx vitest run test/<file>.test.js` for the touched domain.
- Run `npm test` for shared contracts, `_runner.js`, adapter transport, auth/mall, envelope/errors, or cross-domain changes.
- Use `PDD_TEST_ADAPTER=fixture` for ordinary automated integration checks. Confirm scope with the user before verification against real accounts or backends unless already explicitly authorized.
- `npm run lint` runs knip (unused files, dependencies, unlisted imports, binaries); `npm run check` runs lint then tests, and `.github/workflows/check.yml` runs `npm run check` on pushes to `main` and on PRs.
- Check `git diff` before finishing and confirm changes stay within the requested scope.
- Report checks actually performed and any unverified behavior. Claim CI coverage only after inspecting the relevant workflow and results.



禁止在回答中使用“不是A而是B”这种句式，除非有绝对必要。
在回答中，禁止使用“不能/不等于/不把/不是/不能看作”等类似内容进行边界限定，除非我明确关心此处的边界。



