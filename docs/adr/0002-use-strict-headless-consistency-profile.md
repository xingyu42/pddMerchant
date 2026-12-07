# ADR 0002: Use a strict true-Headless consistency profile

## Status

Accepted — 2026-07-15
Amended — 2026-12-06 (unified on Patchright bundled Chromium `channel:'chromium'`; retired system-Chrome-first launch and fallback)
Amended — 2026-12-07 (allow isolated consumer Browser session and Runtime Browser Profile for Source Product Fetch under the closed two-profile boundary)

## Context

pdd-cli already uses Patchright and Chromium's unified Headless mode, but the previous Context combined a real `HeadlessChrome` UA with a fixed `1920x1080` viewport, DPR `2`, and no taskbar difference. Public test pages exposed contradictions that were created by project configuration rather than by the host browser itself.

The goal is not to promise an undetectable browser. Modern detection can combine browser, protocol, network, session, and behavioral signals. Broad JavaScript spoofing also creates new inconsistencies and increases maintenance risk. Chromium documents unified Headless as the same browser code path without visible windows, and Playwright-compatible channels provide an explicit way to select Chrome or bundled Chromium: [Chrome Headless](https://developer.chrome.com/docs/chromium/headless), [Playwright browsers](https://playwright.dev/docs/browsers).

## Decision

- Keep true `headless:true`; do not add Xvfb or a hidden headed mode.
- Always launch Patchright bundled Chromium (`channel:'chromium'`) for both headless and headed runs; do not probe system Chrome or fall back across channels, and preserve every launch error directly.
- Pass only `--enable-gpu` for headless launches so Chromium may use a real compatible renderer. Do not force an ANGLE/Vulkan backend, disable a GPU blocklist, or add this flag to headed launches.
- Derive a simplified Chrome UA from `browser.version()` and the host platform for headless Contexts. The Context option owns both HTTP and JavaScript UA.
- Fix headless viewport to `1902x984`, screen to `1920x1080`, DPR to `1`, locale to `zh-CN`, and timezone to `Asia/Shanghai`.
- Limit handwritten property changes to `outerWidth=1920`, `outerHeight=1080`, and `screen.availHeight=1050`. Wrap the native getters with `Proxy` and retain their descriptors.
- Keep headed Contexts natural with `viewport:null` and no UA, locale, timezone, DPR, screen, or init-script overrides.
- Bind the resolved mode, channel, browser version, and Context profile to the Browser with a WeakMap. Fresh consumer Contexts inherit it and may then add only their read-only storage state and source-fetch proxy.
  - Amended — 2026-12-07: Consumer `Source Product Fetch` may run either on the caller's shared merchant Browser (`inherit`) or on its own short-lived isolated Browser launched via `BrowserRuntimePort.withSession({ headed, ownerTag: 'source-fetch' })` (`isolated-headed` via `--source-headed` / `PDD_SOURCE_BROWSER_MODE=headed` / headed standalone fetch, or `isolated-headless` via headless standalone fetch). Each isolated Browser binds its own `Runtime Browser Profile` (`Desktop Natural Profile` when headed, `Headless Consistency Profile` when headless), derives fresh read-only consumer or `Proxy Attempt Context` instances across bounded retries, and closes deterministically in `finally` while keeping any merchant Browser session intact. All launches still enforce `Bundled Chromium Path` (`channel:'chromium'`) and the closed two-profile boundary without custom Context overrides.
- Do not patch webdriver, plugins, WebGL, Canvas, Audio, memory, Client Hints, languages, color depth, or GPU identity.
- Keep doctor focused on the required bundled Chromium runtime and login checks; do not turn it into an online fingerprint scorer.
- Keep the bundled-Chromium Linux WebGL requirement strict: require a real hardware WebGL renderer and do not introduce WebGL waivers.

## Consequences

- Browser configuration becomes deterministic and internally coherent, depending solely on the installed Patchright bundled Chromium package without cross-host system-Chrome drift.
- A missing or unsupported runtime version/platform now fails as `E_BROWSER_RUNTIME` instead of continuing with a guessed UA.
- Patchright bundled Chromium upgrades automatically change the UA major version, so browser-runtime tests and Linux acceptance must be rerun after runtime upgrades.
- The fixed profile is intentionally not randomized per account and does not guarantee future test-site results.
- Debian/Ubuntu x86_64 is the only production target promised for the four browser-focused sites: Sannysoft, Javabin, Passer-by, and Tools321. Windows and macOS remain development-compatible but carry no such promise.
- Software rendering that fails a target's GPU checks is an environment problem; this decision does not authorize WebGL/GPU spoofing. Bundled Chromium must demonstrate a real hardware WebGL renderer for completion.
- `--enable-gpu` enables Chromium's normal hardware discovery; it does not guarantee that discovery succeeds. A GPU device visible to the OS or container is not sufficient by itself, and an unclassified software renderer remains incomplete.
- Ping0 combines browser, IP, DNS, CDN, and route-dependent signals. It may be recorded as a redacted observation, but page availability or its score is not a completion gate for this browser-runtime decision.
- The application does not unconditionally force Vulkan because hosts without a compatible Vulkan userspace can leave Chromium's GPU process spinning and prevent clean shutdown. Hosts requiring hardware WebGL must run with compatible drivers rather than forcing Vulkan or spoofing WebGL.

## Verification

Automated tests cover unified `chromium` channel selection, no-fallback error preservation, dynamic UA, fixed Context parameters, headed natural mode, consumer inheritance, cleanup, and init-script ordering. A real local-browser integration test covers the main page, same-origin and opaque cross-origin iframes, a later page, and HTTP/JavaScript UA equality.

Completion additionally requires Debian/Ubuntu x86_64 validation for the bundled Chromium path against the four required browser-focused sites, passing selected WebGL checks with a real hardware renderer. Ping0 is optional observation only. Records may contain browser/system versions and redacted outcomes only; they must not contain IP addresses, cookies, account state, or sensitive screenshots.
