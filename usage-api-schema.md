# `GET /api/usage` — spec for the site's Live Lab Stats panel

Hand this to the backend agent on the LLM box. The frontend is already built and polls this endpoint; every field below maps directly to something rendered on spencerheywood.com.

## Endpoint requirements

| Requirement | Detail |
| --- | --- |
| Method / path | `GET https://llm.spencerheywood.com/api/usage` |
| Content-Type | `application/json` |
| CORS | Same `Access-Control-Allow-Origin` setup as the existing `/api/tokens` endpoint (the site is a different origin: `spencerheywood.com`) |
| Caching | Aggregates change slowly. Suggested header: `Cache-Control: public, max-age=300`. The site polls every 60 s and tolerates stale data fine |
| Existing endpoints | **Do not touch** `/api/tokens` or `/inflight.json` — the live counter and active-streams gauge still use them. This is a separate, additive endpoint |

## Response schema (example payload)

```json
{
  "updated_at_utc": "2026-09-13T17:01:45Z",
  "lifetime": {
    "started_at_utc": "2025-11-02T14:22:10Z",
    "tokens": {
      "total": 84210000,
      "input": 61230000,
      "output": 22980000,
      "cached_input": 42000000,
      "uncached_input": 5600000,
      "cache_unobserved_input": 13630000
    },
    "cache_hit_ratio": 0.882,
    "requests": 41200,
    "local_tokens": 80990000,
    "api_overflow_tokens": 3220000
  },
  "cost": {
    "setup_cost_usd": 12400,
    "api_cost_saved_usd": 498.37,
    "api_cost_saved_basis": "actual-recorded-where-known, observed-hosted-share-otherwise",
    "long_context_uplift_usd": 12.45,
    "reference_note": "Blended across models actually served \u00b7 OpenRouter list pricing",
    "model_rates_usd_per_mtok": {
      "qwen3.8-27b": { "input": 0.42, "output": 3.0 },
      "qwen3.5-122b-a10b": { "input": 0.29, "output": 2.4 }
    }
  },
  "power": {
    "average_w": 500,
    "peak_w": 1850
  },
  "energy": {
    "kwh_lifetime": 1580.4
  },
  "throughput": {
    "peak_tok_s": 96.8,
    "avg_24h_tok_s": 28.3,
    "mean_tok_s": 41.2
  },
  "utilization": {
    "percent": 42.6,
    "window_days": 30
  },
  "routing": {
    "local_percent": 96.2,
    "api_overflow_percent": 3.8
  },
  "top_models": [
    { "model": "qwen3.8-flash-next@iq4_xs", "tokens": 51000000, "share_percent": 60.6, "cached_input": 30000000 },
    { "model": "qwen3.8-27b", "tokens": 20100000, "share_percent": 23.9, "cached_input": 8000000 },
    { "model": "gemma-4-12b-qat", "tokens": 13110000, "share_percent": 15.5, "cached_input": 4000000 }
  ],
  "context": {
    "median_input_tokens": 46000,
    "p95_input_tokens": 118000,
    "p99_input_tokens": 185000,
    "max_input_tokens": 240000,
    "window_tokens": 500000,
    "buckets": [
      { "label": "≤32k", "max_input_tokens": 32768, "requests": 12000, "input_tokens": 210000000, "cached_input_tokens": 150000000, "share_of_requests_percent": 55.6, "share_of_input_tokens_percent": 32.8 },
      { "label": "32–128k", "max_input_tokens": 131072, "requests": 8000, "input_tokens": 250000000, "cached_input_tokens": 180000000, "share_of_requests_percent": 36.9, "share_of_input_tokens_percent": 39.2 },
      { "label": "128–200k", "max_input_tokens": 200000, "requests": 2000, "input_tokens": 220000000, "cached_input_tokens": 120000000, "share_of_requests_percent": 9.3, "share_of_input_tokens_percent": 34.4 },
      { "label": "200–256k", "max_input_tokens": 262144, "requests": 500, "input_tokens": 78000000, "cached_input_tokens": 40000000, "share_of_requests_percent": 2.3, "share_of_input_tokens_percent": 12.2 },
      { "label": "256k+", "max_input_tokens": null, "requests": 200, "input_tokens": 95000000, "cached_input_tokens": 50000000, "share_of_requests_percent": 0.9, "share_of_input_tokens_percent": 14.9 }
    ]
  }
}
```

## Field definitions

| Field | Type | Definition / how to compute |
| --- | --- | --- |
| `updated_at_utc` | string (ISO 8601) | When the aggregate was last computed. The site uses it as a dedupe key — identical values skip the re-render |
| `lifetime.started_at_utc` | string (ISO 8601) | **First token recorded on the current build** (V3, RTX PRO 6000 workstation). Anchors "days in service" and payback against the $12,400 setup cost |
| `lifetime.tokens.total` | int | Lifetime tokens across **all routes** (local + API overflow). Must equal `input + output` |
| `lifetime.tokens.input` | int | Prompt-side tokens lifetime. **Includes cached input** — `cached_input + uncached_input + cache_unobserved_input == input` |
| `lifetime.tokens.output` | int | Completion-side tokens lifetime |
| `lifetime.tokens.cached_input` | int, optional | Input tokens served from prompt cache (hosted cache-read rows). Subset of `input` |
| `lifetime.tokens.uncached_input` | int, optional | Input tokens billed at full input rate (hosted, no cache hit). Subset of `input` |
| `lifetime.tokens.cache_unobserved_input` | int, optional | Input tokens from local rows where no cache telemetry was recorded. Subset of `input`. These rows inherit the model's observed hosted cache-hit share for cost estimation |
| `lifetime.cache_hit_ratio` | number (0–1), optional | `cached_input / (cached_input + uncached_input)` over rows where cache data was observed. Local rows excluded from the denominator |
| `lifetime.requests` | int | Completion requests served, all routes |
| `lifetime.local_tokens` | int | Tokens served by local models, classified per route server-side. Informational for the site — the live counter reads `total_tokens` from `/api/tokens`, which spans all routes |
| `lifetime.api_overflow_tokens` | int | Tokens the gateway forwarded to hosted APIs when local was saturated. Should satisfy `local_tokens + api_overflow_tokens ≈ total` |
| `cost.setup_cost_usd` | number | One-time hardware/build cost, currently **12400**. Site falls back to 12400 if omitted |
| `cost.api_cost_saved_usd` | number | Estimated hosted cost of the lifetime tokens, summed **per model at that model's own list price**: for each client-facing tag (after alias folding), `(input / 1e6) \u00d7 input_rate + (output / 1e6) \u00d7 output_rate`. Rates come from `model_rates_usd_per_mtok` in the gateway's `usage_config.json`; tags with no configured rate (local-only rerankers/embedders have no hosted equivalent) are excluded. Prompt tokens get the cache-read discount: each model is billed at its **observed hosted cache-hit share** (from real API rows; local rows inherit their model's share) using an optional `cache_read` rate per entry |
| `cost.api_cost_saved_basis` | string, optional | Short description of the estimation basis for `api_cost_saved_usd` (e.g. `"actual-recorded-where-known, observed-hosted-share-otherwise"`). Local rows carry no cache telemetry, so their prompt tokens are priced at the observed hosted cache-hit share. The site may echo this in the "API cost avoided" tooltip/footnote |
| `cost.long_context_uplift_usd` | number, optional | Planned/optional. Extra savings attributable to tiered long-context pricing, **already included in** `api_cost_saved_usd` — a sub-component, not an addition to it |
| `cost.reference_note` | string, optional | Display text for the UI footnote under "API cost avoided" — states what pricing basis the estimate uses. Site falls back to generic copy when absent |
| `cost.model_rates_usd_per_mtok` | object, optional | The exact per-model rates used (USD/MTok, `input`/`output`) so the math is auditable — echoed from config for tags that had priced tokens |
| `power.average_w` | number | Average wall-draw **while generating**. Measured figure: ~500 W at 3 concurrent streams. Displayed verbatim in the UI |
| `power.peak_w` | number, optional | Peak observed wall draw |
| `energy.kwh_lifetime` | number | Cumulative wall energy (kWh). Use a meter if available; otherwise estimate from generation time × power draw — the UI labels it an estimate either way |
| `throughput.peak_tok_s` | number | Highest single-stream **decode** rate observed on a locally served request, tokens/sec — fastest stored per-output-token time on local rows above the gateway's noise floor (`peak_min_output_tokens`; short rows read implausibly fast). Hosted-API rates are deliberately excluded |
| `throughput.avg_24h_tok_s` | number | Output tokens generated in the last 24 h ÷ 86 400, all routes — idle included; a dilution-weighted picture of daily volume |
| `throughput.mean_tok_s` | number | Mean **aggregate across streams while generating**: local output tokens ÷ GPU-busy seconds over the utilization window (concurrent requests sum; idle excluded). This is the "how fast does this box move" figure — expect single-stream decode rates for one stream, up to several multiples under concurrency |
| `utilization.percent` | number (0–100) | Share of `window_days` during which the GPU was actively generating. This is the **saturation** figure — how full one person's workload keeps the box |
| `utilization.window_days` | int | Window used for utilization, e.g. 30 |
| `context.median_input_tokens` | number | Median prompt-side tokens per locally served request over the same trailing window as `utilization.percent`. Decode speed falls with context length (each token attends to the whole prompt), so this anchors why single-request tok/s varies around `throughput.mean_tok_s` |
| `context.p95_input_tokens` | number | 95th percentile of prompt tokens per request, same population — the long tail that runs markedly slower. The site shows both in its "Mean throughput" breakdown and hides the line while absent |
| `context.p99_input_tokens` | number, planned/optional | 99th percentile of prompt tokens per request. The extreme tail of the distribution. Rendered as a placeholder if absent |
| `context.max_input_tokens` | number, planned/optional | The highest single prompt token count observed in the window |
| `context.window_tokens` | number, planned/optional | The configured context window limit for the active model (e.g. 500000). Used to contextualize how close requests are to hitting the ceiling |
| `context.buckets` | array, planned/optional | Distribution of requests by prompt length. Each object contains: `label` (string, e.g. "≤32k"), `max_input_tokens` (number or null for open-ended top bucket), `requests` (int), `input_tokens` (int), `cached_input_tokens` (int), `share_of_requests_percent` (number), `share_of_input_tokens_percent` (number). Ordered ascending by token range |
| `routing.local_percent` | number (0–100) | Token share served locally; sums to ~100 with the overflow percent |
| `routing.api_overflow_percent` | number (0–100) | Token share that overflowed to hosted APIs |
| `top_models[]` | array, max 3 | Top 3 models by lifetime tokens, sorted descending. `model` = bare client-facing tag (same names as `/api/tokens` `by_model`, e.g. `qwen3.8-flash-next@iq4_xs`). `share_percent` is of all tokens. `cached_input` (int, optional) = input tokens served from cache for that model, included in the model's total `tokens` |

## What the frontend calculates itself

The backend only supplies raw ingredients; these are computed in the browser from them:

- **Cost per hour** (headline of the Power & energy box) = `power.average_w / 1000 × $0.05`; the lifetime total (`$19.21` snapshot for the first 137.2 kWh at the old $0.14 rate, plus kWh since × $0.05) moves into that box's breakdown
- **Throughput headline** = `throughput.mean_tok_s` (falls back to `peak_tok_s` if the window has no local busy time)
- **Net savings** = `cost.api_cost_saved_usd − power cost`
- **Estimated payback**: with `days = now − started_at_utc`, `daily = net / days`:
  - if `net ≥ setup_cost` → "Paid for itself, net of power" in ~`setup_cost / daily` days
  - otherwise → "~N days to break even" where N = `(setup_cost − net) / daily`, plus % recovered

## Graceful degradation (important)

**Every field is optional.** The site renders `—` placeholders for anything missing and only fills in what it receives, so you can ship this endpoint incrementally (e.g. tokens + routing first, cost/power later) without breaking the page. No auth, no query params needed.
