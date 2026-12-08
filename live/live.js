// Live Inference View (spencerheywood.com/live) — polls GET /api/live from
// the site-stats service (site_stats.py on the LLM box) every 2s while the
// tab is visible. The payload is deliberately partial: every field may be
// missing or null and the page degrades to "–" placeholders, mirroring the
// conventions of index.js (cached-buster query, abort timeout, tolerate the
// first miss before declaring offline, pause when the tab is hidden).
//
// Smoothness contract (client-side only):
//  * the slot grid keeps ONE card element per stream id across polls — text,
//    classes and progress widths are updated in place, so CSS transitions and
//    the ambient pulse/shimmer animations run continuously instead of
//    restarting every 2s;
//  * numeric values tween between polls (rAF, ease-out cubic, ~500ms) and
//    flash mint on change; cards enter/exit with a short fade;
//  * every slot cell carries a state timer that ticks once a second on its
//    own clock: stream age on cards, a countdown to release on HELD cells,
//    time-since-free on freed cells;
//  * everything honors prefers-reduced-motion by setting values directly.

(function initLiveView() {
    const API_URL = "/api/live";
    const POLL_INTERVAL_MS = 2000;
    const REQUEST_TIMEOUT_MS = 5000;
    const TWEEN_MS = 500;
    const EXIT_MS = 240;

    const consoleEl = document.getElementById("console");
    // Every panel that shares fleet liveness (dot color + offline dim).
    const consoles = [consoleEl, document.getElementById("console-gw")]
        .filter(Boolean);
    const headLabel = document.getElementById("head-label");
    const phaseEl = document.getElementById("phase");
    const slotsEl = document.getElementById("slots");
    const modeEl = document.getElementById("slots-mode");
    const queuedEl = document.getElementById("slot-queued");
    const summaryEl = document.getElementById("slot-summary");
    const idleEl = document.getElementById("idle-leases");
    const tapPill = document.getElementById("tap-pill");
    const footStatus = document.getElementById("foot-status");
    const a11yEl = document.getElementById("a11y");
    if (!consoleEl || !slotsEl) return;
    let lastA11yKey = "";

    const REDUCED_MOTION = !!(window.matchMedia
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

    const fields = {
        gen: document.getElementById("m-gen"),
        prefill: document.getElementById("m-prefill"),
        ttft: document.getElementById("m-ttft"),
        decode: document.getElementById("m-decode"),
        itl: document.getElementById("m-itl"),
        running: document.getElementById("m-running"),
        waiting: document.getElementById("m-waiting"),
        kv: document.getElementById("m-kv"),
        cache: document.getElementById("m-cache"),
        cap: document.getElementById("m-cap"),
        capFloor: document.getElementById("m-cap-floor"),
        ctx: document.getElementById("m-ctx"),
        unleased: document.getElementById("streams-unleased"),
        hostLoad: document.getElementById("m-host-load"),
        hostLoadNote: document.getElementById("m-host-load-note"),
        hostMem: document.getElementById("m-host-mem"),
        hostReq: document.getElementById("m-host-req"),
    };

    let pollTimer = null;
    let pollInFlight = false;
    let failCount = 0;
    let lastOk = null;         // last good payload
    let lastOkAt = 0;          // wall time of last good payload
    // Model context window (tokens) from the payload — denominator for the
    // per-stream context-share bar. Null when the backend omits it (or is
    // unreachable): bars hide rather than invent a scale.
    let contextWindowTokens = null;

    // ---- value plumbing ------------------------------------------------------

    // Rewrite only the leading text node so nested <small> units / notes
    // (#m-itl inside #m-decode, #m-cap-floor inside #m-cap) survive polls.
    function setTextInPlace(el, text) {
        if (!el) return;
        if (el.firstChild && el.firstChild.nodeType === 3) {  // 3 = TEXT_NODE
            el.firstChild.nodeValue = text;
        } else {
            el.insertBefore(document.createTextNode(text), el.firstChild);
        }
    }

    function isMissing(v) {
        return v === null || v === undefined
            || (typeof v === "number" && Number.isNaN(v));
    }

    function flash(el) {
        if (!el || REDUCED_MOTION) return;
        el.classList.remove("is-flash");
        void el.offsetWidth;  // force reflow so the animation restarts
        el.classList.add("is-flash");
    }

    // Tween a numeric value between polls; snap on reduced motion, on the
    // first sample, or when no rAF is available (test harnesses). `step`
    // quantizes MID-TWEEN frames to a meaningful increment: the underlying
    // samples only arrive every poll, so frames finer than step invent
    // precision the source does not have. The settled endpoint is always the
    // exact measured value.
    function animateValue(el, value, formatter, step) {
        if (!el) return;
        if (isMissing(value)) {
            if (el._tween !== null && el._tween !== undefined
                && window.cancelAnimationFrame) window.cancelAnimationFrame(el._tween);
            el._tween = null;
            el._num = null;
            el._lastText = "\u2013";
            el.classList.add("dim");
            setTextInPlace(el, "\u2013");
            return;
        }
        const to = Number(value);
        el.classList.remove("dim");
        const from = typeof el._num === "number" ? el._num : null;
        el._num = to;
        const format = formatter || ((v) => String(v));
        if (REDUCED_MOTION || from === null || from === to
            || typeof window.requestAnimationFrame !== "function") {
            el._lastText = format(to);
            setTextInPlace(el, el._lastText);
            return;
        }
        if (el._tween !== null && el._tween !== undefined
            && window.cancelAnimationFrame) window.cancelAnimationFrame(el._tween);
        const start = Date.now();
        const frame = () => {
            const t = Math.min(1, (Date.now() - start) / TWEEN_MS);
            const eased = 1 - Math.pow(1 - t, 3);  // ease-out cubic
            let v = from + (to - from) * eased;
            // Quantize in-flight frames; the final frame (t === 1) shows the
            // exact sample. Quantized frames that land on the same increment
            // simply do not re-render, so the roll reads at one honest grain.
            if (step > 0 && t < 1) v = Math.round(v / step) * step;
            const text = format(v);
            if (text !== el._lastText) {
                el._lastText = text;
                setTextInPlace(el, text);
            }
            el._tween = t < 1 ? window.requestAnimationFrame(frame) : null;
        };
        el._tween = window.requestAnimationFrame(frame);
        flash(el);
    }

    // Non-numeric in-place set (e.g. "3 / 6"): flash when the text changes.
    function setTextValue(el, text) {
        if (!el) return;
        if (el._lastText !== text) {
            el._lastText = text;
            setTextInPlace(el, text);
            flash(el);
        }
    }

    // Fill or retract a hidden note element. Passing null hides it and leaves
    // previously written content inert, so stale text is never visible.
    function setNote(el, text) {
        if (!el) return;
        if (text === null || text === undefined) {
            el.hidden = true;
            return;
        }
        el.textContent = text;
        el.hidden = false;
    }

    // First payload value that is actually present (not null/undefined).
    function pickNum(...vals) {
        for (const v of vals) {
            if (v !== null && v !== undefined) return v;
        }
        return null;
    }

    // ---- fleet phase ---------------------------------------------------------

    function phaseFor(data) {
        const streams = data.streams || {};
        const thru = data.throughput || {};
        const running = streams.running;
        const gen = thru.generation_tok_s;
        const prefill = thru.prefill_tok_s;
        const genActive = gen !== null && gen !== undefined && gen > 0;
        // running is an instantaneous engine count while rates are interval
        // averages, so they can disagree between scrapes — treat either as
        // evidence of activity.
        if (!running && !genActive) return { text: "IDLE", cls: "" };
        if (genActive) {
            if (prefill !== null && prefill !== undefined && prefill > gen) {
                return { text: "PREFILLING", cls: "is-prefill" };
            }
            return { text: "DECODING", cls: "is-decode" };
        }
        return { text: "ACTIVE", cls: "" };
    }

    // ---- stream slots --------------------------------------------------------
    // Pinned cells: the grid holds exactly `cap` fixed cell divs for the life
    // of the page. A stream takes the lowest free cell at first sighting and
    // KEEPS it until its request completes — slots never reorder, so committed
    // work never visually shuffles. A session (masked `session` token from the
    // lease router) stays PEGGED to its cell: when its last request ends the
    // cell is briefly HELD for it, so the session's next turn lands back in
    // the same slot instead of the lowest free one. Expired holds show FREE
    // (THROTTLED past the admission floor); untracked engine streams hold a
    // cell as a hatch. Every cell also carries a state timer (stream age on
    // cards, a countdown to release on HELD cells, time-since-free on freed
    // ones), ticking once a second off its own clock rather than the poll
    // cadence.

    function ridSafe(id) {
        return /^[a-z0-9]{1,16}$/i.test(String(id)) ? String(id) : "????";
    }

    // Session tokens are renderer-supplied; nullish or anything outside the
    // masked hex shape is treated as absent (chip hidden, no placement peg).
    // (The nullish check matters: String(undefined) === "undefined" would
    // otherwise pass the hex-ish shape test.)
    function sessSafe(tok) {
        return tok === null || tok === undefined ? null
            : /^[a-z0-9]{1,16}$/i.test(String(tok)) ? String(tok) : null;
    }

    // Compact elapsed label for slot state timers: 42s, 3m 07s, 1h 23m.
    function elapsedLabel(ms) {
        const s = Math.max(0, Math.floor(ms / 1000));
        if (s < 60) return `${s}s`;
        const m = Math.floor(s / 60);
        if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
        return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
    }

    function roleClass(role) {
        const r = String(role || "unknown").toLowerCase();
        return r === "primary" || r === "subagent" ? r : "other";
    }

    // Backend-merged active stream list when present (stream-tap capable);
    // otherwise synthesized from lease-router rows with tap fields null.
    function streamEntries(data) {
        if (Array.isArray(data.active_streams) && data.active_streams.length > 0) {
            return data.active_streams.map((s) => ({
                id: ridSafe(s.id),
                session: sessSafe(s.session),
                role: String(s.role || "unknown").toLowerCase(),
                phase: s.phase || null,
                tokens: s.tokens_so_far === undefined ? null : s.tokens_so_far,
                max: s.max_tokens === undefined ? null : s.max_tokens,
                rate: s.decode_tok_s === undefined ? null : s.decode_tok_s,
                ttft: s.ttft_ms === undefined ? null : s.ttft_ms,
                prompt: s.prompt_tokens === undefined ? null : s.prompt_tokens,
                age: s.first_seen_age_s === undefined ? null : s.first_seen_age_s,
                tap: true
            }));
        }
        const out = [];
        for (const lease of (Array.isArray(data.leases) ? data.leases : [])) {
            for (const req of (Array.isArray(lease.requests) ? lease.requests : [])) {
                out.push({
                    id: ridSafe(req.id),
                    session: sessSafe(lease.session),
                    role: String(lease.role || "unknown").toLowerCase(),
                    phase: null, tokens: null, max: null, rate: null, ttft: null,
                    prompt: req.context_tokens === undefined ? null : req.context_tokens,
                    // Admission age from the router's clock (seconds); seeds
                    // the stream timer so refreshes show true ages.
                    age: typeof req.age_s === "number" ? req.age_s : null,
                    tap: false
                });
            }
        }
        return out;
    }

    // Pinned cell state: one entry per physical cell. `session` is the masked
    // session token pegged to the cell; `heldAt` is when the cell's last
    // request ended (hold-age bookkeeping for the session peg below);
    // `since` anchors the stream-age timer.
    let slotCells = [];            // [{ el, free, streamId, refs, session,
                                   //   heldAt, since, freeBase }]
    let slotAssign = new Map();    // streamId -> pinned cell index
    let unknownCell = null;        // single reused "capacity unknown" cell

    // How long a session's cell stays held for it after its last request ends:
    // the gap between conversation turns. Past it the cell frees for anyone.
    // Overridable via window.LIVE_SESSION_HOLD_MS (test harnesses).
    const SESSION_HOLD_MS = Number(window.LIVE_SESSION_HOLD_MS) || 60000;

    function makeCard(s, cell) {
        const card = document.createElement("div");
        card.className = "stream-card is-enter";
        window.setTimeout && window.setTimeout(() => card.classList.remove("is-enter"), 320);

        const top = document.createElement("div");
        top.className = "stream-top";
        const dot = document.createElement("span");
        dot.className = "status-dot";
        dot.setAttribute("aria-hidden", "true");
        const roleEl = document.createElement("span");
        const sessEl = document.createElement("span");   // masked session token
        sessEl.className = "session-chip";
        sessEl.hidden = true;
        const timerEl = document.createElement("span");  // state timer (1s tick)
        timerEl.className = "stream-timer";
        const idEl = document.createElement("span");
        idEl.className = "stream-id";
        const phaseEl = document.createElement("span");
        phaseEl.className = "stream-phase";
        top.append(dot, roleEl, sessEl, idEl, phaseEl, timerEl);

        const ticker = document.createElement("div");
        ticker.className = "stream-ticker";
        ticker.hidden = true;
        const countWrap = document.createElement("span");
        countWrap.className = "tok-count";
        const countEl = document.createElement("span");   // number only
        const unitEl = document.createElement("small");   // "tok / 2,048"
        countWrap.append(countEl, unitEl);
        const rateEl = document.createElement("span");
        rateEl.className = "tok-rate";
        ticker.append(countWrap, rateEl);
        top.append(ticker);

        const track = document.createElement("div");
        track.className = "prog-track";
        track.setAttribute("role", "progressbar");
        const fill = document.createElement("div");
        track.appendChild(fill);

        const meta = document.createElement("div");
        meta.className = "stream-meta";
        // Persistent text child: metaSet only rewrites this span, so the
        // card structure survives polls without innerHTML churn.
        const metaText = document.createElement("span");
        metaText.className = "meta-text";
        meta.append(metaText);

        card.append(top, track, meta);
        const refs = { card, roleEl, sessEl, timerEl, idEl, phaseEl, ticker,
                       countEl, unitEl, countWrap, rateEl, track, fill,
                       meta, metaText };
        cell.refs = refs;
        return refs;
    }

    function updateCard(refs, s) {
        refs.card.classList.toggle("is-prefill", s.phase === "prefill");
        refs.card.classList.toggle("is-decode", s.phase === "decode");

        const rc = roleClass(s.role);
        refs.roleEl.className = `role ${rc}`;
        refs.roleEl.textContent = rc.toUpperCase();
        const sess = sessSafe(s.session);
        refs.sessEl.hidden = sess === null;
        if (sess !== null && refs.sessEl.textContent !== sess) {
            refs.sessEl.textContent = sess;
        }
        refs.idEl.textContent = s.id;

        const knownPhase = s.phase === "prefill" || s.phase === "decode";
        const phaseKey = s.phase === "prefill" ? "is-prefill" : "is-decode";
        // A lease-view stream with no tap reports no phase: say nothing rather
        // than claiming ACTIVE (which read as a fleet claim the page can't
        // make per-stream and contradicted the header badge).
        refs.phaseEl.hidden = !knownPhase;
        if (knownPhase) {
            const phaseText = s.phase.toUpperCase();
            if (refs.phaseEl.textContent !== phaseText) {
                refs.phaseEl.textContent = phaseText;
                flash(refs.phaseEl);
            }
        }
        refs.phaseEl.className = `stream-phase${knownPhase ? ` ${phaseKey}` : ""}`;
        refs.track.setAttribute("aria-label", `stream ${s.id} ${s.phase || "active"}`);

        // Progress track: determinate when a tap reports tokens + a cap,
        // shimmer while prefilling, open pulse otherwise. Width changes ride
        // the .prog-fill CSS transition.
        if (s.phase === "prefill") {
            refs.fill.className = "prog-fill is-prefill";
            refs.track.removeAttribute("aria-valuenow");
            refs.track.removeAttribute("aria-valuemax");
        } else if (s.tap && s.tokens !== null && s.max !== null && s.max > 0) {
            refs.fill.className = "prog-fill";
            refs.fill.style.width = `${Math.min(100, (s.tokens / s.max) * 100)}%`;
            refs.track.setAttribute("aria-valuemin", "0");
            refs.track.setAttribute("aria-valuemax", String(s.max));
            refs.track.setAttribute("aria-valuenow", String(s.tokens));
        } else {
            refs.fill.className = knownPhase
                ? "prog-fill is-open" : "prog-fill is-open is-muted";
            refs.fill.style.width = "";
            refs.track.removeAttribute("aria-valuenow");
            refs.track.removeAttribute("aria-valuemax");
        }

        // Ticker only exists with a stream tap (per-request token counts).
        // Number and unit are sibling nodes so neither textContent write can
        // clobber the other.
        if (s.tap) {
            refs.ticker.hidden = false;
            const countText = s.tokens === null ? "\u2013" : s.tokens.toLocaleString("en-US");
            const maxPart = s.max === null ? "tok"
                : `tok / ${s.max.toLocaleString("en-US")}`;
            if (refs.countEl.textContent !== countText) {
                refs.countEl.textContent = countText;
                flash(refs.countEl);
            }
            if (refs.unitEl.textContent !== maxPart) {
                refs.unitEl.textContent = maxPart;
            }
            const rateText = s.rate === null ? "" : `${s.rate.toFixed(1)} tok/s`;
            if (refs.rateEl.textContent !== rateText) {
                refs.rateEl.textContent = rateText;
                if (rateText) flash(refs.rateEl);
            }
        } else {
            refs.ticker.hidden = true;
        }

        // Context occupancy: the WHOLE card warms as this stream's context
        // estimate approaches the model's context window — the hard
        // per-request ceiling (vLLM rejects beyond it). Amber from 50%, red
        // from 80%, no tint below; the exact share rides along in the
        // lease-view meta text. Phase chips and the status dot keep their
        // own identity; the tint rules sit later in the sheet so occupancy
        // wins the border/background at mid/high.
        const win = contextWindowTokens;
        const pct = (win !== null && win > 0 && s.prompt !== null)
            ? Math.max(0, Math.min(100, (s.prompt / win) * 100))
            : null;
        refs.card.classList.toggle("ctx-mid",
            pct !== null && pct >= 50 && pct < 80);
        refs.card.classList.toggle("ctx-high", pct !== null && pct >= 80);

        const parts = [];
        if (s.tap) {
            if (s.prompt !== null) parts.push(`prompt <b>${s.prompt.toLocaleString("en-US")}</b> tok`);
            if (s.ttft !== null) parts.push(`ttft <b>${Math.round(s.ttft)}</b> ms`);
            if (s.age !== null) parts.push(`elapsed <b>${Number(s.age).toFixed(1)}</b> s`);
            metaSet(refs.metaText, parts.length
                ? parts.join(" &middot; ")
                : '<span class="idle-tag">awaiting first sample</span>');
        } else {
            metaSet(refs.metaText, s.prompt !== null
                ? `ctx <b>${s.prompt.toLocaleString("en-US")}</b> tok`
                  + (pct === null ? "" : ` &middot; ${pct.toFixed(0)}%`)
                : '<span class="idle-tag">awaiting first sample</span>');
        }
    }

    function metaSet(el, html) {
        if (el._html !== html) {
            el._html = html;
            el.innerHTML = html;
        }
    }

    // Fade a released card out of its pinned cell. The cell's FREE/THROTTLED
    // layer is painted underneath during the fade, so the slot visibly frees
    // in place and nothing else on the page moves.
    function clearCell(cell) {
        const card = cell.refs && cell.refs.card;
        cell.streamId = null;
        cell.refs = null;
        if (!card) return;
        card.classList.add("is-exit");
        window.setTimeout && window.setTimeout(() => {
            if (card.parentNode) card.parentNode.removeChild(card);
        }, EXIT_MS);
    }

    // Seconds until a held cell's reservation lifts (null when the cell is
    // not held). Clamped at 0: between countdown zero and the next poll's
    // release pass the cell still reads HELD · 0s left, then flips to FREE.
    function holdSecondsLeft(cell, nowMs) {
        if (cell.streamId !== null || cell.session === null
                || cell.heldAt === null) {
            return null;
        }
        return Math.max(0, Math.ceil(
            (SESSION_HOLD_MS - (nowMs - cell.heldAt)) / 1000));
    }

    // Suffix for an idle cell's label: HELD cells count DOWN to release.
    // Free/throttled cells carry no timer. Null while a stream or an
    // untracked hatch holds the cell.
    function idleSuffix(cell, nowMs) {
        const left = holdSecondsLeft(cell, nowMs);
        return left === null ? null : `${left}s left`;
    }

    // Under-layer state for a cell that holds no card this poll. `kind` is
    // "free" | "throttled" | "unleased" | "held" (pegged for session `tok`).
    // Held cells carry a state timer as a text suffix; the base text
    // is cached on the cell so tickTimers can refresh the suffix every second
    // without recomputing the kind/throttle logic.
    function paintFree(cell, index, eff, kind, tok, nowMs) {
        const unleased = kind === "unleased";
        const held = kind === "held";
        const throttled = kind === "throttled" || (kind === "free"
            && eff !== null && index >= eff);
        const cls = "slot-free" + (unleased ? " is-unleased"
            : held ? " is-held" : throttled ? " is-throttled" : "");
        if (cell.free.className !== cls) cell.free.className = cls;
        const base = unleased ? "UNTRACKED ENGINE CLIENT"
            : held ? `SLOT ${index + 1} \u00b7 HELD \u00b7 ${tok}`
                : throttled ? `SLOT ${index + 1} \u00b7 THROTTLED`
                    : `SLOT ${index + 1} \u00b7 FREE`;
        cell.freeBase = base;
        const suffix = idleSuffix(cell, nowMs);
        const text = suffix === null ? base : `${base} \u00b7 ${suffix}`;
        if (cell.free.textContent !== text) cell.free.textContent = text;
        cell.free.title = unleased
            ? "Engine stream running without a lease \u2014 direct or untagged client."
            : held
                ? (holdSecondsLeft(cell, nowMs) === null
                        ? `Held for session ${tok} between turns so its next `
                          + "stream keeps this slot."
                        : `Held for session ${tok} between turns so its next `
                          + `stream keeps this slot; frees in `
                          + `${holdSecondsLeft(cell, nowMs)}s.`)
                : throttled
                    ? "Past the lease router's current admission floor; new streams "
                      + "won't take this slot."
                    : "Free concurrent-generation slot.";
    }

    // (Re)build the fixed cell grid when capacity changes (rare); pins reset.
    function ensureCells(cap) {
        if (slotCells.length === cap) return slotCells;
        slotCells = [];
        slotsEl.textContent = "";
        for (let i = 0; i < cap; i += 1) {
            const el = document.createElement("div");
            el.className = "slot";
            const free = document.createElement("div");
            free.className = "slot-free";
            el.appendChild(free);
            slotsEl.appendChild(el);
            slotCells.push({ el, free, streamId: null, refs: null,
                             session: null, heldAt: null,
                             since: null, freeBase: undefined });
        }
        slotAssign = new Map();
        return slotCells;
    }

    function renderSlots(data) {
        const cap = pickNum((data.capacity || {}).max_concurrent);
        const eff = pickNum((data.capacity || {}).effective_concurrent);
        const streams = data.streams || {};
        const queued = pickNum(streams.waiting) || 0;
        const entries = streamEntries(data);
        const unleased = Math.max(0, pickNum(streams.unleased_running) || 0);

        if (queued > 0) {
            queuedEl.hidden = false;
            queuedEl.textContent = `+${queued} Q`;
        } else {
            queuedEl.hidden = true;
        }

        const tap = !!(data.sources && data.sources.stream_tap);
        if (modeEl) modeEl.textContent = tap
            ? "LIVE STREAM TAP" : "LEASE VIEW \u00b7 FLEET-AVG RATES";
        if (tapPill) tapPill.hidden = !tap;

        if (cap === null) {
            // Lease router lost: capacity unknown. Fade out the pinned cards
            // and reuse one placeholder cell (no per-poll DOM leak).
            for (const cell of slotCells) {
                if (cell.refs) clearCell(cell);
            }
            slotAssign.clear();
            slotCells = [];
            if (!unknownCell) {
                unknownCell = document.createElement("div");
                unknownCell.className = "slot-free";
                unknownCell.textContent = "SLOT CAPACITY UNKNOWN \u2014 LEASE VIEW ONLY";
            }
            slotsEl.textContent = "";
            slotsEl.appendChild(unknownCell);
            if (summaryEl) summaryEl.textContent = "";
            return;
        }
        if (unknownCell && unknownCell.parentNode) {
            unknownCell.parentNode.removeChild(unknownCell);
            unknownCell = null;
        }

        const cells = ensureCells(cap);
        const nowMs = Date.now();
        const lease = entries.slice(0, cap);
        const known = new Set(lease.map((s) => s.id));
        const unlCount = Math.max(0, Math.min(unleased, cap - known.size));

        // 1. Release pins on streams this poll no longer reports (plus any
        //    unleased reservations beyond what the engine still runs). A
        //    session's cell becomes HELD rather than plain FREE: its next
        //    request re-claims the same slot instead of the lowest free one.
        cells.forEach((cell) => {
            const id = cell.streamId;
            if (id === null) {
                if (cell.session !== null && cell.heldAt !== null
                        && nowMs - cell.heldAt >= SESSION_HOLD_MS) {
                    cell.session = null;   // hold expired; cell free for anyone
                    cell.heldAt = null;
                }
                return;
            }
            if (id.startsWith("unl-")) {
                if (!(parseInt(id.slice(4), 10) < unlCount)) {
                    clearCell(cell);
                    slotAssign.delete(id);
                }
            } else if (!known.has(id)) {
                clearCell(cell);
                slotAssign.delete(id);
                if (cell.session !== null) cell.heldAt = nowMs;  // hold starts
            }
        });

        // 2. Pin: an assigned stream KEEPS its cell until its request ends.
        //    A newcomer's order of preference: (a) its session's own HELD
        //    cell — the peg that keeps a session in one slot across turns;
        //    (b) any plain free cell, adopting that session's token;
        //    (c) capacity fallback — the oldest held cell, so a locally
        //    admitted request is never invisible (rare: the lease router only
        //    admits locally while a slot exists). Existing pins never move,
        //    so committed work never visually shuffles between polls.
        const byId = new Map(lease.map((s) => [s.id, s]));
        const plainFree = () => cells.findIndex(
            (c) => c.streamId === null && c.session === null);
        for (const s of lease) {
            if (slotAssign.has(s.id)) continue;
            const tok = sessSafe(s.session);
            let idx = tok === null ? -1 : cells.findIndex(
                (c) => c.streamId === null && c.session === tok);
            if (idx !== -1) {
                cells[idx].heldAt = null;          // own hold consumed
            } else {
                idx = plainFree();
                if (idx === -1) {                  // evict the oldest hold
                    let oldest = -1;
                    cells.forEach((c, i) => {
                        if (c.streamId === null && c.session !== null
                                && (oldest === -1 || (c.heldAt || 0)
                                    < (cells[oldest].heldAt || 0))) {
                            oldest = i;
                        }
                    });
                    idx = oldest;
                }
                if (idx !== -1 && tok !== null) {
                    cells[idx].session = tok;      // cell adopts the session
                    cells[idx].heldAt = null;
                }
            }
            if (idx === -1) break;
            slotAssign.set(s.id, idx);
            cells[idx].streamId = s.id;   // claim immediately; later
            cells[idx].since = nowMs;     // stream-age timer starts here
        }                            // findIndex calls must not reuse it
        // Untracked engine streams hold leftover cells as hatched reservations
        // (plain free cells only — a session's held cell stays reserved).
        for (let u = 0; u < unlCount; u += 1) {
            const id = `unl-${u}`;
            if (slotAssign.has(id)) continue;
            const freeIdx = plainFree();
            if (freeIdx === -1) break;
            slotAssign.set(id, freeIdx);
            cells[freeIdx].streamId = id;
            cells[freeIdx].since = nowMs;
        }

        // 3. Paint each cell: pinned card above; HELD / FREE / THROTTLED /
        //    hatch layer shown underneath whenever the cell holds no card.
        let occupied = 0;
        let unleasedShown = 0;
        let heldShown = 0;
        cells.forEach((cell, i) => {
            const id = cell.streamId;
            if (id === null || id.startsWith("unl-")) {
                if (id !== null) unleasedShown += 1;
                else if (cell.session !== null) heldShown += 1;
                paintFree(cell, i, eff,
                    id !== null ? "unleased"
                        : cell.session !== null ? "held" : "free",
                    cell.session, nowMs);
                cell.free.hidden = false;
                return;
            }
            occupied += 1;
            const s = byId.get(id);
            if (!s) return;                    // released this poll
            if (!cell.refs) {
                cell.refs = makeCard(s, cell);
                cell.el.appendChild(cell.refs.card);
            }
            updateCard(cell.refs, s);
            // A backend-reported age (lease view: age_s from the router's
            // admission clock; tap view: first_seen_age_s) re-seeds the
            // client timer, so refreshes show true stream ages instead of
            // restarting at zero. No age -> the timer keeps its own clock.
            if (s.age !== null && s.age !== undefined
                    && Number.isFinite(Number(s.age))) {
                cell.since = Date.now() - Number(s.age) * 1000;
            }
            cell.free.hidden = true;
        });

        if (summaryEl) {
            summaryEl.innerHTML =
                `<b>${occupied + unleasedShown}</b> / ${cap} slots` +
                (heldShown ? ` &middot; ${heldShown} held` : "") +
                (eff !== null && eff < cap ? ` &middot; floor ${eff}` : "");
        }

        // Idle leases never occupy slots; compact strip, updated in place.
        const idles = (Array.isArray(data.leases) ? data.leases : [])
            .filter((l) => !Array.isArray(l.requests) || l.requests.length === 0);
        if (idleEl) {
            if (idles.length > 0) {
                idleEl.hidden = false;
                const html = "IDLE LEASES" + idles.map((l) => {
                    const idle = (l.idle_s === undefined || l.idle_s === null)
                        ? "" : ` idle ${Number(l.idle_s).toFixed(1)}s`;
                    const tok = sessSafe(l.session);
                    return ` &middot; <span class="role ${roleClass(l.role)}">${roleClass(l.role).toUpperCase()}</span>`
                        + (tok ? ` <span class="session-chip">${tok}</span>` : "")
                        + `<span class="idle-tag">${idle.trim()}</span>`;
                }).join("");
                if (idleEl._html !== html) {
                    idleEl._html = html;
                    idleEl.innerHTML = html;
                }
            } else {
                idleEl.hidden = true;
            }
        }
    }

    // ---- fleet render --------------------------------------------------------

    function render(data) {
        lastOk = data;
        lastOkAt = Date.now();
        failCount = 0;
        contextWindowTokens = pickNum(data.context_window_tokens);
        for (const c of consoles) {
            c.classList.remove("is-offline");
            c.classList.add("is-live");
        }

        const backend = data.backend ? String(data.backend) : "";
        const headText = "LIVE LOCAL INFERENCE" + (backend ? ` \u00b7 ${backend}` : "");
        if (headLabel.textContent !== headText) headLabel.textContent = headText;

        const streams = data.streams || {};
        const thru = data.throughput || {};

        // Per-field tween grains: mid-flight frames only move as far as the
        // 2s sampling interval can actually justify. Settled values are the
        // exact samples; counts snap (a count is a count, it does not roll).
        animateValue(fields.gen, thru.generation_tok_s, (v) => v.toFixed(1), 0.5);
        animateValue(fields.prefill, thru.prefill_tok_s, (v) => v.toFixed(0), 5);
        animateValue(fields.ttft, thru.ttft_ms, (v) => v.toFixed(0), 10);
        // MEAN TOK/S / STREAM: the backend's per-stream mean when offered;
        // otherwise derived from the aggregate across running streams.
        let decodePerStream = pickNum(thru.mean_stream_tok_s);
        if (decodePerStream === null) {
            const genRate = pickNum(thru.generation_tok_s);
            const streamCount = pickNum(streams.running);
            if (genRate !== null && streamCount !== null && streamCount > 0) {
                decodePerStream = genRate / streamCount;
            }
        }
        animateValue(fields.decode, decodePerStream, (v) => v.toFixed(0), 1);

        // One honest headline number per stream; the ITL-histogram variant
        // survives as a tooltip on the card (id m-itl stays in the DOM, hidden).
        const itlTok = pickNum(thru.itl_tok_s, thru.decode_tok_s_per_stream);
        setNote(fields.itl, null);
        const itlMetric = fields.decode && fields.decode.closest(".metric");
        if (itlMetric) {
            itlMetric.title = itlTok === null
                ? "" : `ITL-histogram per-stream rate: ${itlTok.toFixed(0)} tok/s`;
        }
        animateValue(fields.running, streams.running,
            (v) => String(Math.round(v)), 1);
        animateValue(fields.waiting, streams.waiting,
            (v) => String(Math.round(v)), 1);
        animateValue(fields.kv,
            streams.kv_cache_usage === undefined || streams.kv_cache_usage === null ? null
                : streams.kv_cache_usage * 100,
            (v) => v.toFixed(1), 0.5);
        animateValue(fields.cache, thru.prefix_cache_percent, (v) => v.toFixed(0), 1);
        // LEASED / CAP: leased admissions against the hard cap (schema T-101).
        // Pairing the instantaneous engine `running` here made the card
        // contradict the slot grid whenever a scrape landed between a
        // stream's start/finish; unleased traffic surfaces via #streams-unleased.
        const maxCon = pickNum((data.capacity || {}).max_concurrent);
        const effCon = pickNum((data.capacity || {}).effective_concurrent);
        const admitted = pickNum((data.capacity || {}).admitted);
        const leasedNow = admitted !== null ? admitted : pickNum(streams.running);
        setTextValue(fields.cap,
            leasedNow !== null && maxCon !== null ? `${leasedNow} / ${maxCon}`
                : (effCon !== null ? `\u2013 / ${effCon}` : "\u2013"));
        setNote(fields.capFloor,
            maxCon !== null && effCon !== null && effCon < maxCon
                ? `floor ${effCon}` : null);
        // Active context: a sampled total over the leased streams. Mid-tween
        // frames move in 1k increments — the ones digit between samples is
        // invented precision we do not have.
        animateValue(fields.ctx, data.context_tokens_active,
            (v) => v.toLocaleString("en-US"), 1000);

        // Gateway host (.7) self-load: CPU load average against core count,
        // memory used percent, and trailing-60s gateway request rate. All
        // optional — absent fields dash out like every other metric.
        const host = data.host || {};
        animateValue(fields.hostLoad, pickNum(host.load_1m), (v) => v.toFixed(2), 0.05);
        if (fields.hostLoadNote) {
            fields.hostLoadNote.textContent = host.cores
                ? `of ${host.cores} cores` : "of \u2013 cores";
        }
        animateValue(fields.hostMem, pickNum(host.mem_used_percent),
            (v) => v.toFixed(0), 1);
        animateValue(fields.hostReq, pickNum(host.requests_per_min),
            (v) => v.toFixed(1), 0.5);

        const phase = phaseFor(data);
        if (phaseEl.textContent !== phase.text) flash(phaseEl);
        phaseEl.textContent = phase.text;
        phaseEl.className = "phase" + (phase.cls ? ` ${phase.cls}` : "");

        renderSlots(data);

        // Untracked-streams reconciliation: engine-side running streams the
        // lease router never saw. Only surfaced when the count is positive.
        const unleased = pickNum(streams.unleased_running);
        const hasUnleased = unleased !== null && unleased > 0;
        if (hasUnleased && fields.unleased) fields.unleased.classList.add("idle-tag");
        setNote(fields.unleased, hasUnleased
            ? `+${unleased} running stream(s) without a lease \u2014 direct or untagged engine clients`
            : null);

        // Honor notes for the two ambiguous in-between states, plus source
        // failures: warm-up ring, stale lease metrics, unreachable source.
        const srcs = data.sources || {};
        const rateFields = [thru.generation_tok_s, thru.prefill_tok_s, thru.ttft_ms];
        const notes = [];
        if (srcs.lease_router === false || srcs.vllm_metrics === false) {
            notes.push("One metric source is currently unreachable \u2014 showing the other.");
        }
        if (data.metrics_stale) {
            notes.push("Lease-router metrics are stale \u2014 counts may lag.");
        }
        if (srcs.vllm_metrics !== false && rateFields.every(
                (v) => v === null || v === undefined)) {
            notes.push("Rate averages are warming up \u2014 they appear once the " +
                "8-second rate ring fills (typically right after a restart).");
        }
        footStatus.textContent = notes.length ? " " + notes.join(" ") : "";
        // a11y: polite region updated ONLY when the summary actually changes
        // (phase/running/waiting/offline) — never on per-poll rate ticks.
        const a11yKey = `${phase.text}|${streams.running ?? "\u2013"}|${streams.waiting ?? "\u2013"}|${consoleEl.classList.contains("is-offline")}`;
        if (a11yEl && a11yKey !== lastA11yKey) {
            lastA11yKey = a11yKey;
            a11yEl.textContent = `${phase.text}. ${streams.running ?? "\u2013"} streams running, ` +
                `${thru.generation_tok_s ?? "\u2013"} tokens per second aggregate.`;
        }
    }

    function markOffline() {
        failCount += 1;
        if (failCount < 2) return;  // tolerate a deploy window / network blip
        for (const c of consoles) {
            c.classList.remove("is-live");
            c.classList.add("is-offline");
        }
        headLabel.textContent = "LIVE VIEW UNAVAILABLE";
        phaseEl.textContent = "\u2013";
        phaseEl.className = "phase";
        if (a11yEl && lastA11yKey !== "\u2013offline") {
            lastA11yKey = "\u2013offline";
            a11yEl.textContent =
                "Live view unavailable \u2014 no data from the inference box.";
        }
        if (lastOk && lastOkAt) {
            const ago = Math.round((Date.now() - lastOkAt) / 1000);
            footStatus.textContent = ` Last good sample ${ago}s ago.`;
        }
    }

    async function poll() {
        if (pollInFlight || document.hidden) return;
        pollInFlight = true;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const response = await fetch(`${API_URL}?ts=${Date.now()}`, {
                cache: "no-store",
                signal: controller.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const payload = await response.json();
            // A null/non-object body is a failed scrape, not empty data —
            // route it through the failure path instead of rendering.
            if (!payload || typeof payload !== "object") {
                throw new Error("empty payload");
            }
            render(payload);
        } catch (error) {
            console.warn("[live] poll failed:", error.message);
            markOffline();
        } finally {
            window.clearTimeout(timeout);
            pollInFlight = false;
        }
    }

    function schedule(delay) {
        window.clearTimeout(pollTimer);
        if (document.hidden) return;
        pollTimer = window.setTimeout(run, delay);
    }
    async function run() {
        await poll();
        schedule(POLL_INTERVAL_MS);
    }

    // Slot state timers: refresh once a second on their own clock (the poll
    // only lands every 2s). Cheap by construction — a handful of text nodes,
    // written only when the rendered label actually changes.
    function tickTimers() {
        if (document.hidden || slotCells.length === 0) return;
        const nowMs = Date.now();
        for (const cell of slotCells) {
            if (cell.refs) {
                const label = cell.since === null ? ""
                    : elapsedLabel(nowMs - cell.since);
                if (cell.refs.timerEl.textContent !== label) {
                    cell.refs.timerEl.textContent = label;
                }
            } else if (cell.freeBase !== undefined && !cell.free.hidden) {
                const suffix = idleSuffix(cell, nowMs);
                const text = suffix === null ? cell.freeBase
                    : `${cell.freeBase} \u00b7 ${suffix}`;
                if (cell.free.textContent !== text) cell.free.textContent = text;
            }
        }
    }
    window.setInterval(tickTimers, 1000);

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) window.clearTimeout(pollTimer);
        else schedule(0);
    });

    run();
})();
