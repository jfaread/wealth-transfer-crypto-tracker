# Chart quote recovery — 11 December 2026

## Cause

The published `data/quotes.json` still contained provider observations from
04:42:41–04:42:54 UTC when the reported all-nine-coins warning was investigated
after 13:36 UTC. Its successful check was 04:43:00 UTC. The latest public-data
workflow, run `48715285184`, had succeeded and published at about 04:47 UTC, but
no subsequent scheduled execution was present despite the existing four-per-hour
cron declaration. The browser correctly rejected these expired quotes and then
depended on direct access to CoinGecko.

A second issue made recovery slower: a recently saved chart could restore a
failed quote check without retrying on opening. Cancelling a refresh when a phone
page was suspended also incorrectly advanced the last completed-check clock.

## Repair

The existing Cloudflare Worker now serves an isolated `GET /v1/quotes` route.
It requests the existing nine exact CoinGecko asset IDs in aggregate USD, with
original provider timestamps. This route does not use the alert Durable Object,
device tokens, alert rules or notification functions. The existing `/v1/health`
implementation is preserved in source as well as the deployed bundle.

The route caches successful checks for 60 seconds and preserves validated
observations for at most 30 minutes. Partial results, retained quotes, provider
cooldowns and genuinely unavailable prices remain distinguishable. An eight-second
upstream deadline and a 64 KiB response limit bound a check, including a stalled
response body. Redirects are rejected using Workers-compatible manual redirect
handling. Full `Retry-After` durations survive the ordinary quote retention period.
The Cache API is local to each Cloudflare data centre; the request reservation
reduces duplicate work but is not an atomic global lock.

The built page obtains the route from `wtct-quotes-api` metadata using the already
configured service origin. It checks the route first, then the published quote
file and direct browser access if necessary. Each coin's result is independent;
an older valid response cannot replace a newer observation. Degraded saved
gateway results do not silently become a successful new check.

With automatic refresh enabled, opening stale prices or a failed saved check
starts a bounded quote recovery after the existing chart has painted. Returning
online also retries, with an in-session throttle. An aborted request no longer
counts as a completed check. Automatic opening checks repair history only when
it is necessary to apply a quote; manual Refresh prices retains the existing
optional multi-coin history repair.

The historical-data schedule, publication audience, notification settings,
budgets, secrets, device records and Durable Object namespace are unchanged.
Upstream outages can still occur; the app retains genuine dated observations and
reports a real outage instead of manufacturing a new price or hiding a failed check.

## Regression and release checks

- `node --test tests/chart-quotes.test.mjs`: complete/partial results, outages,
  malformed data, full cooldowns, deadlines and concurrent timestamp protection.
- `node --test tests/browser-data-hardening.test.mjs`: gateway-first behaviour,
  all-nine recovery, per-coin provenance, cancellation and rollback protection.
- `npm run check:worker -- --minify` followed by `npm test`: actual Workerd
  quote/caching integration plus preservation of the read-only health route and
  all existing notification-runtime tests. Tests use mocked outbound traffic.
- `npm run build` and `node scripts/verify-market-publication.mjs`: exact asset
  identities, six complete chart periods and matching embedded chart data.
- `node scripts/test-fast-load.cjs`: layout, manual refresh, automatic reopening
  recovery and page suspension/resumption with deterministic network fixtures.

The new Worker version must inherit every existing binding with
`bindings_inherit=strict`, retain compatibility date `2026-11-13`, and retain the
existing `CryptoAlertMonitor` export and namespace. Verify a real production
`/v1/quotes` response with all nine original timestamps before publishing the
frontend through its existing tested GitHub Pages workflow.
