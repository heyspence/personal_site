# `GET /api/live` — spec for the Live Inference View page (`/live`)

Served by the site-stats service (`site_stats.py`, `agentgateway-site-stats`
user unit) on `127.0.0.1:4010`, exposed as:

- `https://spencerheywood.com/api/live` (main vhost, `location = /api/live`)
- `https://llm.spencerheywood.com/api/live` (alongside `/api/usage` / `/api/tokens`)

The page at `https://spencerheywood.com/live` (source: `live/index.html` +
`live/live.js`) polls it every 2 s while the tab is visible. Server-side TTL
is `LIVE_CACHE_SECONDS` (default 2 s); responses carry `Cache-Control:
no-store`.

## Sources (read-only; nothing is written to either)

| Source | Default | Used for |
| --- | --- | --- |
| qwen lease router | `LIVE_QLR_URL` = `http://127.0.0.1:12352/` | capacity/caps, busy counts, per-lease streams |
| vLLM Prometheus | `INFLIGHT_VLLM_URL` + `/metrics` (shared with the inflight gauge) | running/waiting, KV cache, preemptions, trailing-window rates |

Each scrape has a short timeout (2 s). Either source may fail independently:
the payload says which via `sources`, and the handler only 502s when **both**
fail. Env overrides: `LIVE_QLR_URL`, `LIVE_QLR_TIMEOUT`, `LIVE_CACHE_SECONDS`.

## Privacy contract

- Session ids (`sid`) from the lease router are **never** published. Each
  lease is labelled with a short `session` pseudonym: the first 8 hex chars
  of the router's lease key, which is already `sha256(tenant[:+]sid)` (or a
  conversation hash for legacy untagged keys) — stable for one session across
  turns, one-way from the real session id.
- Request ids are reduced to their first 8 characters.
- Rates (tok/s, TTFT, ITL, cache hit %) are differences between consecutive
  scrapes over at most `LIVE_RATE_MAX_AGE` (30 s); a vLLM restart (counter
  going backwards) yields nulls rather than a wild negative rate. Rates are
  null on the first scrape after a service restart or a >30 s gap.

## Payload shape

Every field below except `backend`, `sources`, `updated_at_utc` may be
omitted, null, or a number — the frontend renders `–` for anything missing.

```jsonc
{
  "backend": "192.168.0.9:8001",
  "sources": { "lease_router": true, "vllm_metrics": true },
  "updated_at_utc": "2026-12-05T21:14:25Z",

  "capacity": {                      // from the lease router
    "max_concurrent": 6,             // QLR_CAP
    "min_concurrent": 1,
    "effective_concurrent": 6,       // dynamic cap after KV/queue/ctx pressure
    "reserved_primary": 1,
    "busy": 1,                       // leases-with-requests (backward compat)
    "admitted": 3                    // in-flight requests across ALL leases:
                                     // sum of len(inflight) over every lease.
                                     // The work-reconciling counterpart of
                                     // streams.running (see unleased_running).
  },
  "streams": {                       // instantaneous engine state (vLLM)
    "running": 1, "waiting": 0,
    "unleased_running": 0,           // max(0, running - capacity.admitted):
                                     // engine streams the lease router never
                                     // leased (direct/untagged engine clients,
                                     // or the lease-release → stream-end gap).
                                     // 0 when all traffic is lease-routed.
    "kv_cache_usage": 0.019,         // 0..1 fraction
    "preemptions_total": 0
  },
  "throughput": {                    // trailing-window averages (30 s ring)
    "generation_tok_s": 76.1,        // aggregate decode rate
    "mean_stream_tok_s": 76.1,       // generation / running, when running > 0
    "prefill_tok_s": 15531.3,        // prompt tokens/s entering the engine
    "prefix_cache_percent": 98.4,    // share of prompt tokens served from cache
    "ttft_ms": 136.3,                // recent mean time-to-first-token
    "itl_ms": 11.65,                 // recent mean inter-token latency
    "itl_tok_s": 85.8,               // per-stream decode rate from the ITL
                                     // histogram (1000 / itl_ms); present
                                     // exactly when itl_ms is present
    "decode_tok_s_per_stream": 85.8  // DEPRECATED alias of itl_tok_s —
                                     // identical value, kept only so existing
                                     // bindings (the live-page card today)
                                     // keep rendering
  },
  "context_tokens_active": 57971,    // sum of in-flight context across leases
  "context_window_tokens": 524288,   // model context window (--max-model-len),
                                     // resolved at service start: env
                                     // LIVE_CONTEXT_WINDOW_TOKENS, else the
                                     // gpu-box compose's --max-model-len,
                                     // else 524288. Denominator for the
                                     // per-stream occupancy tint.
  "metrics_stale": false,            // present only when the lease router's own
                                     // /metrics scrape is stale
  "leases": [                        // sorted: active first, then by recency
    {
      "role": "primary",             // primary | subagent | unknown
      "session": "a1b2c3d4",         // opaque per-session pseudonym (see
                                     // privacy contract); absent only if the
                                     // lease key is unusable
      "idle_s": 0.8,                 // seconds since last lease activity
      "requests": [                  // in-flight requests (may be empty)
        {
          "id": "cc8fc2f4",          // first 8 chars of the request id
          "context_tokens": 57971,   // admission-time context estimate
          "age_s": 83.4              // seconds since admission, on the
                                     // router's own clock (same box as
                                     // site-stats, no skew); seeds the
                                     // /live stream-age timer so refreshes
                                     // show true ages
        }
      ]
    }
  ]
}
```

The `/live` page pegs each session to one stream slot via `session`: a
session's cell stays `HELD <token>` for ~60 s after its last request ends,
and its next request re-claims that cell instead of the lowest free one.
`session` is optional — without it the grid falls back to free-for-all
placement.

Per-stream age: each request carries `age_s` (seconds since the lease router
admitted it), so the `/live` stream timers show true ages across refreshes
instead of restarting at zero. Ages are absent only if the router's
in-flight stamp is unusable; the page then falls back to its own clock.

Per-stream context occupancy: each stream card is tinted as a whole as its
context estimate (`context_tokens` in lease view, `prompt_tokens` in tap
view) approaches `context_window_tokens` — the hard per-request ceiling
(vLLM rejects beyond it). Amber from 50%, red from 80%, no tint below; the
exact share rides in the lease-view meta text (`ctx N tok · 17%`). No tint
when the window or the token figure is missing.

## Which figures the /live cards use (T-101)

- The **MEAN TOK/S / STREAM** card currently binds to `decode_tok_s_per_stream`
  (deprecated alias of `itl_tok_s`), the ITL-histogram-derived figure —
  contaminated by prefill/queue interference in the window and inconsistent
  with `generation_tok_s` at concurrency > 1. T-102/T-103 rebind the card to
  `mean_stream_tok_s` (`generation_tok_s` / `running`), the counter-derived
  figure; both exist in the payload so the swap is frontend-only.
- The **CONCURRENCY** card pairs `capacity.busy / capacity.effective_concurrent`.
  `busy` counts *leases* while `effective_concurrent` is a dip-prone admission
  floor, so the numerator can "exceed" the denominator without any real
  over-cap event. Use `capacity.admitted` (leased in-flight **requests**)
  together with `streams.unleased_running` instead: `unleased_running` is the
  engine's `running` minus everything the lease router leased, so a nonzero
  value is direct/untagged engine traffic (or a lease-release → stream-end
  racy gap), not missing bookkeeping. When all traffic is lease-routed,
  `unleased_running == 0` and `admitted == ` the sum of the per-lease request
  counts in `leases[].requests`.

## Known limits (stated on the page too)

- vLLM exposes no per-request output-token counters, so per-stream rows show
  context size + recency, not per-stream decode speed. `itl_tok_s` / the
  deprecated alias `decode_tok_s_per_stream` are fleet-wide (meaningful mainly
  at one stream). True per-stream rates would need a counting SSE proxy in
  front of vLLM.
- `running`/`waiting`/`kv_cache_usage` are instantaneous; throughput fields
  are averages over the trailing 30 s scrape ring (published once the ring
  spans >= 8 s, all-None before that, e.g. right after a service restart).
  They can disagree with the instantaneous counts for one poll when a stream
  finishes mid-window; the frontend's phase badge treats either as activity.

## `host` — gateway box (.7) self-load (added 2026-12-06)

site-stats runs on the gateway box itself, so its own load ships in the same
payload. Every sub-field optional; an unreadable section is omitted rather
than zeroed.

```jsonc
"host": {
  "load_1m": 0.42,          // /proc/loadavg 1-min average
  "load_5m": 0.38,
  "load_15m": 0.35,
  "cores": 8,               // os.cpu_count(); card shows "of N cores"
  "mem_used_percent": 34.2, // (MemTotal - MemAvailable) / MemTotal
  "mem_total_mb": 32000,
  "requests_per_min": 3.4    // attributed request_logs completed in the
                             // trailing 5 min, divided by 5 (a raw sliding
                             // 60s count saw-tooths at window edges)
}
```

Cards on `/live`: GATEWAY HOST LOAD (load_1m, note = cores), HOST MEMORY
(mem_used_percent %), GATEWAY REQUESTS (requests_per_min /min, 1dp). Load is a
raw average, not a percentage — compare against `cores`, not 100.
