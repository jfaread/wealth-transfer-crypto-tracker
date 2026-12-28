# Crypto-Watch

An independent cryptocurrency tracker with a Miami sunset theme, nine genuine market-data series, scrolling news and a separate Jon George / MyDefiGuru section. The chart includes Shiba Inu (SHIB).

**Shared website:** <https://jfaread.github.io/wealth-transfer-crypto-tracker/>

## Phone alert pilot

The alert implementation uses opt-in Web Push for UK and US users. One background service evaluates thresholds independently of whether a visitor has the website open. The installable website receives operating-system notifications and also displays an alert inside an open page. It needs no telephone number, Telegram account, wallet connection or AI service.

**The committed configuration is inactive:** `alerts-config.json` has `apiBase: null` and the Worker has `ALERTS_ENABLED: "false"`. Local drafts are labelled inactive. The backend must be deployed and validated before live monitoring is enabled.

The phone alert source adapters cover all nine coins. BTC, ETH, BNB, XRP, SOL and SHIB use Kraken's true USD pairs. If the streaming endpoint is unavailable, the monitor checks timestamped HTTPS trades about every 15 seconds without weakening TLS or treating cached chart prices as current. KISHU, Wiki Cat and CREPE use verified, exact-contract trading pools with fresh ETH/USD or BNB/USD conversion. These are **indicative pool prices**, checked about every 15 seconds while needed, and can differ from the chart or a trade quote. Brief crossings between checks can be missed. Each source must pass freshness and identity checks before its rules can be activated; a deployment and real-phone test are still required.

Read [the owner setup guide](docs/activate-phone-alerts.md) to connect a free Cloudflare account without copying private push keys. The [implementation guide](docs/phone-alerts.md) explains behaviour, limits, privacy, testing and remaining work.

The [pool source notes](docs/pool-price-sources.md) record exact pools, the USD calculation, timestamp checks and the limits of sampling.

## Development

GitHub Actions uses Node **26.13.1**. Local development requires Node 24 or later.

```sh
npm ci --ignore-scripts
npm run check:worker
npm test
npm run build
npm run test:charts
npm run test:alerts-browser
```

Browser checks use installed Chrome or Chromium. `PLAYWRIGHT_CHROMIUM_EXECUTABLE` can select an installed browser. Runtime tests use the actual Worker bundle with outbound traffic fully mocked; they do not send real notifications.

## Chart history

The GitHub Pages workflow requests four refreshes an hour. The chart can recover
between publications using the [history service](https://crypto-watch-history.jfaread-crypto-watch.workers.dev/v1/health).
This service uses separate storage and has no alert binding or keys. A fresh
quote never changes the historical observation time.

The service keeps verified CoinGecko USD windows and reads the repository's
published data independently. If hours are missing it checks the DefiLlama USD
chart for those exact CoinGecko IDs. The chart, observation inspector and CSV
credit any secondary data. A later complete primary window supersedes it.
Gaps remain visible wherever both sources lack a genuine observation.

The SQLite Durable Object in `history/` persists timestamps, data, reservations
and retries. The clock runs independently of visitors. A five-minute Cloudflare
trigger checks the next alarm and refreshes due recovery sources. The direct
CoinGecko lane has a separate ceiling of 320 attempts per UTC day. An access
refusal pauses this lane for a day. DefiLlama is checked as a batch at most
once per 15 minutes on success. The repository mirror checks its manifest
before downloading any changed publication. The health report distinguishes
source failures from the per-asset age and gaps of the combined chart.

The history Worker is deployed separately using `history/wrangler.jsonc`.
Preserve the existing namespace and migration tag on updates. The public
routes are `/v1/history/31`, `/v1/history/365` and `/v1/health`. After changes
run `node --test tests/market-history.test.mjs tests/browser-data-hardening.test.mjs`
and the normal build and browser checks. Verify all 18 windows and the next
recovery attempt. If maintenance requires pausing the history collector, its
own setting is `COLLECT_HISTORY`. Keep phone alert configuration separate.
