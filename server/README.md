# chat-proxy — Lab Chat gateway proxy

Keeps the AgentGateway API key out of the public site. `lab-chat.js` (served to
every visitor) no longer contains a key; it calls same-origin paths under
`/chat-proxy/`, and this zero-dependency Node service injects the key
server-side before forwarding to:

- `/v1/chat/completions` → `https://llm.spencerheywood.com/v1/chat/completions`
- `/mcp*`               → `https://mcp.spencerheywood.com/mcp/` (email tool)

Requires Node 18+ on the box. No npm dependencies.

## Setup (on spencerheywood.com, the OptiPlex server)

The code deploys with the normal `git pull`. The key does not — `.env` is
gitignored, so it has to be placed on the box once:

```sh
cd /home/spencerheywood/Documents/personal_site/server
# create .env containing:  LAB_CHAT_API_KEY=sk-...   (the new gateway key)
chmod 600 .env
```

Run a one-shot test from the box itself before wiring up nginx:

```sh
node chat-proxy.mjs &      # listens on 127.0.0.1:8791
curl -s http://127.0.0.1:8791/healthz
curl -s -X POST http://127.0.0.1:8791/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"ping"}],"max_tokens":5}'
```

### systemd unit — `/etc/systemd/system/chat-proxy.service`

```ini
[Unit]
Description=Lab chat gateway proxy (keeps API key out of the public site)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/home/spencerheywood/Documents/personal_site/server
ExecStart=/usr/bin/env node /home/spencerheywood/Documents/personal_site/server/chat-proxy.mjs
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now chat-proxy
journalctl -u chat-proxy -f   # watch the first request come through
```

### nginx — in the `spencerheywood.com` server block

The trailing slash on `proxy_pass` is what strips `/chat-proxy`, so the proxy
sees plain `/v1/...` and `/mcp/...` paths:

```nginx
location /chat-proxy/ {
    proxy_pass http://127.0.0.1:8791/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;   # local models can be slow to first token
    proxy_send_timeout 60s;
}
```

Then `sudo nginx -t && sudo systemctl reload nginx` and verify from anywhere:

```sh
curl -s https://spencerheywood.com/chat-proxy/healthz
```

## Notes / trade-offs

- **No rate limiting or per-visitor auth.** This is the same trust model as
  before — anonymous visitors were always able to talk to the local model via
  the widget, and they can still do so. The only thing that changed is that the
  key itself is no longer visible in page source (or usable directly against
  `llm.`/`mcp.spencerheywood.com`). If you want anonymous access locked down
  later, add a shared secret check here — but visitors would then need it too.
- **The old gateway key was public.** It has been removed from `lab-chat.js`
  and scrubbed out of all git history (2026-09 rewrite), so make sure it is
  revoked (and rotated) in AgentGateway — that's what makes the new key an
  actual fix rather than a cosmetic one.
- The proxy only *forwards* the two upstream chat paths (`/v1/chat/completions`
  and `/mcp/*`); every other forwarded path is a 404, so it can't be used as a
  tunnel to `/api/usage`, `/inflight.json`, etc. The private personal-assistant
  routes under `/personal/*` are handled locally (see below) and never touch the
  upstream gateway without the key.

## Personal assistant (owner-only login)

The public Lab Chat widget stays anonymous. On top of it, `chat-proxy.mjs` now
serves a private, general-purpose assistant for the site owner, reachable only
with a valid session cookie. It is tucked behind a "Personal login" link in the
page footer and reuses the same chat GUI (a mode switch appears once logged in).

### What it can do

The tool loop runs **server-side** in `personal-assistant.mjs`, so the browser
only ever sends conversation text — no keys, no tool execution client-side:

- `web_search` — public web search (Bing + Wikipedia merged; DuckDuckGo as a
  last resort). See `personal-tools.mjs`.
- `fetch_url` — fetch and read a public page. SSRF-guarded: http/https only,
  ports 80/443 only, DNS resolved and every address checked against private /
  reserved ranges before the request is made (redirects re-checked per hop).
- `run_code` — run short Python or JavaScript in a sandbox (`sandbox.mjs`).
- `get_lab_stats` — the same live `/api/usage` feed the public panel uses.

### Authentication

Credentials are **never** shipped to the browser and never committed:

- The password is stored as a scrypt hash in `.env` (gitignored). Generate it
  with `PERSONAL_PASSWORD='...' node server/hash-password.mjs`.
- A successful login sets an HMAC-signed, `HttpOnly`, `SameSite=Strict` cookie
  (`personal_session`) scoped to `/chat-proxy/personal`. The signing secret is
  `PERSONAL_SESSION_SECRET` in `.env` (generate with `openssl rand -base64 48`).
- Login attempts are rate-limited per IP (5 / 15 min, then a 15-min block).
- POSTs require an `Origin` that matches the host plus an `X-Personal-Request: 1`
  header, which blocks cross-site form/fetch CSRF.

`.env` keys for this feature (see `.env.example`):

```sh
PERSONAL_USERNAME=spencerheywood
PERSONAL_PASSWORD_HASH=scrypt$...   # from hash-password.mjs
PERSONAL_SESSION_SECRET=<random>    # openssl rand -base64 48
PERSONAL_MODEL=default              # optional; gateway virtual model to use
```

If any of these are missing, the personal routes return `503` and the footer
link simply does nothing — the public site is unaffected.

### The code sandbox (`run_code`)

`sandbox.mjs` compiles `sandbox-exec.c` (with the system `gcc`) on first use and
runs each snippet through it. Before exec, the wrapper applies:

- **Landlock** allow-listing for the filesystem — only the system runtime
  (`/usr`, `/lib`, a few specific `/etc` files) plus its own scratch dir under
  `$TMPDIR`. The repo, `~`, and `.env` are not readable.
- **Landlock TCP rules + a seccomp filter** that rejects `socket()` /
  `socketpair()`, so sandboxed code has no network at all (the web tools above
  are the only internet path).
- rlimits for CPU, address space, file size, open files and processes.

If `gcc` is unavailable or Landlock isn't supported on the kernel, code
execution is disabled (the tool reports an error) rather than falling back to an
unsandboxed child process. The proxy also enforces a wall-clock timeout and kills
the whole process group. This is a pragmatic local sandbox for short calculations,
not a container — treat it as "untrusted code that can't read your files or the
network," not a hard security boundary against a determined attacker on the same
box.

### nginx

The personal endpoint caps itself at ~115 s to stay under the existing 120 s
`proxy_read_timeout`, so no config change is required. If you raise the tool
budget in `personal-assistant.mjs`, also raise that timeout:

```nginx
location /chat-proxy/ {
    proxy_pass http://127.0.0.1:8791/;
    proxy_read_timeout 300s;   # was 120s
}
```

## Per-message perf footer (TTFT / decode tok-s)

The Lab Chat widget shows a small mono footer under the **most recent**
assistant message: `first token N ms · N tok/s · N tokens`. Exactly one
footer exists at a time — rendering a new answer removes the previous one.

How it works:

- `llm-stream.mjs` is the shared SSE client. It asks the gateway for
  `stream: true` (+ `stream_options.include_usage`), timestamps the first
  generated delta (TTFT) and the first→last delta span, and reassembles the
  deltas back into the plain-JSON shape the widget already parses. vLLM on
  this stack spells reasoning deltas `delta.reasoning` (not
  `reasoning_content`); both count as generation for the measurements, only
  `content` goes into the displayed message.
- Public mode: `chat-proxy.mjs` routes `POST /v1/chat/completions` through
  `streamChatCompletion` and attaches the measurements as `perf` on the JSON
  response. Everything else stays a byte-for-byte pass-through.
- Personal mode: `personal-assistant.mjs` calls the model through the same
  module; `run()` returns `perf` from the final answer round.
- `lab-chat.js` renders `data.perf` via `addPerfFooter()`; missing fields
  are skipped, missing `perf` renders no footer.

Note: `tok/s` is `usage.completion_tokens / decode span`, so on reasoning
models it includes reasoning tokens — it is generation throughput, not
visible-text-only speed.
