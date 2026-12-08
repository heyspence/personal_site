// Live lifetime-token counter for the inference console in index.html.
// Reads total_tokens from the gateway's /api/tokens — the server-computed
// lifetime sum across every route (local models plus API overflow), so no
// client-side model-tag list can drift out of sync with the lineup.
// The public endpoint is cached server-side, so normal polling follows that
// cache window. Chat requests temporarily enable faster reconciliation polls
// so visitors can see their activity land in the lifetime total.

const TOKENS_API_URL = "https://llm.spencerheywood.com/api/tokens";
const POLL_INTERVAL_MS = 15000;
const ACTIVE_SYNC_INTERVAL_MS = 1500;
const TOKEN_REQUEST_TIMEOUT_MS = 8000;
const CHAT_SYNC_TIMEOUT_MS = 45000;

// The inflight gauge file is rewritten on the LLM box (user service
// llm-inflight) and served from this same origin; nginx sends a 20-minute
// cache hint for static paths, so each poll busts it with a fresh timestamp.
const INFLIGHT_API_URL = "/inflight.json";
const INFLIGHT_POLL_INTERVAL_MS = 5000;
const INFLIGHT_REQUEST_TIMEOUT_MS = 8000;

function tokenTotal(data) {
    if (!data || typeof data !== "object" || data === null) {
        throw new Error("Invalid token response");
    }

    const total = Number(data.total_tokens);
    if (!Number.isFinite(total) || total < 0) {
        throw new Error("Invalid token total");
    }

    return Math.round(total);
}

// ============================ ROLE TITLE DATE GATE ============================
// "AI Solutions Architect" goes live on 2026-11-09, the day Spencer's BEUMER
// promotion takes effect. Until then index.html ships the current title; this
// flips every visible spot plus the social/SEO tags for each visitor once their
// local date reaches 11/9. After it passes: commit the new title directly into
// index.html and lab-chat.js (.tu-index.html.patch / .tu-lab-chat.patch hold the
// canonical strings) and delete this block.

(function initRoleTitleGate() {
    if (Date.now() < new Date(2026, 10, 9).getTime()) return;

    const title = "AI Solutions Architect";
    const description = "AI Solutions Architect working across enterprise AI, industrial automation, software architecture, local LLM infrastructure, agentic systems, and production software.";

    const roleTitleEl = document.querySelector(".current-role-block .role-title");
    if (roleTitleEl) roleTitleEl.textContent = title;

    const beumerRoleEl = Array.from(document.querySelectorAll(".exp-role")).find((el) => {
        const head = el.closest(".exp-head");
        return head !== null && head.querySelector("h3")?.textContent.trim() === "BEUMER Group";
    });
    if (beumerRoleEl) beumerRoleEl.textContent = title;

    document.querySelectorAll('meta[property="og:title"], meta[name="twitter:title"]').forEach((el) => {
        el.setAttribute("content", `Spencer Heywood | ${title} — Practical AI & Industrial Automation`);
    });
    document.querySelectorAll('meta[property="og:description"], meta[name="twitter:description"]').forEach((el) => {
        el.setAttribute("content", description);
    });

    const schemaEl = document.querySelector('script[type="application/ld+json"]');
    if (schemaEl) {
        try {
            const person = JSON.parse(schemaEl.textContent);
            person.jobTitle = title;
            person.description = description;
            schemaEl.textContent = JSON.stringify(person, null, 4);
        } catch (error) {
            console.warn("[role-title] could not update structured data:", error.message);
        }
    }
})();

(function initLabTelemetry() {
    const countEl = document.getElementById("local-token-count");
    if (!countEl) return;

    const accessibleCountEl = document.getElementById("local-token-count-a11y");
    const statusEl = document.getElementById("telemetry-updated");
    const deltaEl = document.getElementById("telemetry-delta");
    const consoleEl = countEl.closest(".lab-console") || countEl.closest(".lab-telemetry");

    let lastValue = null;
    let lastServerValue = null;
    let pendingDisplayFloor = null;
    let shownFormatted = "";
    let latestPayloadTimestamp = 0;
    let lastPayload = null;
    let pollTimer = null;
    let pollInFlight = false;
    let chatBaseline = null;
    let syncState = null;
    let deltaHideTimer = null;

    function formatNumber(value) {
        return value.toLocaleString("en-US");
    }

    function updateCount(value) {
        const formatted = formatNumber(value);
        const comparable = shownFormatted.length > 0 && shownFormatted.length === formatted.length;
        const fragment = document.createDocumentFragment();

        for (let index = 0; index < formatted.length; index += 1) {
            const character = formatted[index];
            const span = document.createElement("span");
            span.className = "telemetry-digit";
            span.textContent = character;
            span.setAttribute("aria-hidden", "true");

            if (comparable && /[0-9]/.test(character) && shownFormatted[index] !== character) {
                span.classList.add("is-changed");
            }

            fragment.appendChild(span);
        }

        countEl.replaceChildren(fragment);
        if (accessibleCountEl) {
            accessibleCountEl.textContent = `${formatted} lifetime tokens processed`;
        }
        shownFormatted = formatted;
    }

    function payloadStatus(data) {
        const updatedAt = data && data.updated_at_utc ? new Date(data.updated_at_utc) : null;
        if (!updatedAt || Number.isNaN(updatedAt.getTime())) return "Counter live";

        return `Updated ${updatedAt.toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
            second: "2-digit"
        })}`;
    }

    function updateStatus() {
        if (!statusEl) return;

        if (consoleEl && consoleEl.classList.contains("is-generating")) {
            statusEl.textContent = "Generating on the local GPU…";
        } else if (syncState) {
            statusEl.textContent = syncState.timedOut
                ? "Answer counted · gateway aggregate pending…"
                : "Syncing your tokens to the gateway total…";
        } else {
            statusEl.textContent = payloadStatus(lastPayload);
        }
    }

    function showDelta(delta, state = "verified") {
        if (!deltaEl || delta <= 0) return;

        window.clearTimeout(deltaHideTimer);
        deltaEl.textContent = state === "syncing"
            ? `+${formatNumber(delta)} · syncing`
            : "Counter refreshed";
        deltaEl.hidden = false;
        deltaHideTimer = window.setTimeout(() => {
            deltaEl.hidden = true;
        }, 9000);
    }

    function finishSync(value) {
        if (!syncState || !Number.isFinite(syncState.baseline)) return false;

        const hasTarget = Number.isFinite(syncState.target);
        const hasReachedAggregate = hasTarget
            ? value >= syncState.target
            : value > syncState.baseline;
        if (!hasReachedAggregate) return false;

        const expectedUsage = syncState.usage;
        const delta = expectedUsage || value - syncState.baseline;
        syncState = null;
        if (consoleEl) consoleEl.classList.remove("is-syncing");
        showDelta(delta);
        updateStatus();

        document.dispatchEvent(new CustomEvent("lab-telemetry-synced", {
            detail: { delta, expectedUsage }
        }));
        return true;
    }

    function render(data) {
        const payloadTimestamp = data.updated_at_utc ? Date.parse(data.updated_at_utc) : 0;
        if (Number.isFinite(payloadTimestamp) && payloadTimestamp > 0) {
            if (payloadTimestamp < latestPayloadTimestamp) return;
            latestPayloadTimestamp = payloadTimestamp;
        }

        const value = tokenTotal(data);
        lastServerValue = value;
        lastPayload = data;

        if (pendingDisplayFloor !== null && value >= pendingDisplayFloor) {
            pendingDisplayFloor = null;
        }

        const holdOptimisticValue = pendingDisplayFloor !== null && value < pendingDisplayFloor;
        if (!holdOptimisticValue && value !== lastValue) {
            updateCount(value);
            lastValue = value;
        }

        if (consoleEl) consoleEl.classList.remove("is-offline");
        finishSync(value);
        updateStatus();
    }

    async function poll() {
        if (pollInFlight || document.hidden) return;

        pollInFlight = true;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), TOKEN_REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch(TOKENS_API_URL, {
                cache: "no-store",
                signal: controller.signal
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            render(await response.json());
        } catch (error) {
            console.warn("[lab-telemetry] token poll failed:", error.message);
            if (consoleEl) consoleEl.classList.add("is-offline");
            if (statusEl) {
                statusEl.textContent = lastValue === null
                    ? "Counter unavailable · retrying"
                    : "Counter reconnecting…";
            }
        } finally {
            window.clearTimeout(timeout);
            pollInFlight = false;
        }
    }

    function expireSyncIfNeeded() {
        if (!syncState || syncState.timedOut || Date.now() - syncState.startedAt < CHAT_SYNC_TIMEOUT_MS) return;

        syncState.timedOut = true;
        if (consoleEl) consoleEl.classList.remove("is-syncing");
        updateStatus();
        document.dispatchEvent(new CustomEvent("lab-telemetry-sync-timeout", {
            detail: { expectedUsage: syncState.usage }
        }));
    }

    function schedulePoll(delay) {
        window.clearTimeout(pollTimer);
        if (document.hidden) return;
        pollTimer = window.setTimeout(runScheduledPoll, delay);
    }

    async function runScheduledPoll() {
        await poll();
        expireSyncIfNeeded();
        schedulePoll(syncState && !syncState.timedOut ? ACTIVE_SYNC_INTERVAL_MS : POLL_INTERVAL_MS);
    }

    document.addEventListener("lab-chat-start", () => {
        chatBaseline = lastValue;
        if (consoleEl) {
            consoleEl.classList.remove("is-syncing");
            consoleEl.classList.add("is-generating");
        }
        syncState = null;
        updateStatus();
    });

    document.addEventListener("lab-chat-complete", (event) => {
        const usage = Number(event.detail && event.detail.totalTokens) || null;
        const baseline = Number.isFinite(chatBaseline) ? chatBaseline : lastValue;
        chatBaseline = null;
        const target = usage && Number.isFinite(baseline) ? baseline + usage : null;
        syncState = {
            baseline,
            target,
            usage,
            startedAt: Date.now(),
            timedOut: false
        };

        const aggregateAlreadyIncludesTarget = target !== null
            && lastServerValue !== null
            && lastServerValue >= target;

        if (target !== null && !aggregateAlreadyIncludesTarget) {
            pendingDisplayFloor = Math.max(pendingDisplayFloor || 0, target);
            if (lastValue === null || target > lastValue) {
                updateCount(target);
                lastValue = target;
            }
            showDelta(usage, "syncing");
        }

        if (consoleEl) {
            consoleEl.classList.remove("is-generating");
            consoleEl.classList.add("is-syncing");
        }

        if (lastServerValue !== null && finishSync(lastServerValue)) {
            schedulePoll(POLL_INTERVAL_MS);
        } else {
            updateStatus();
            schedulePoll(0);
        }
    });

    document.addEventListener("lab-chat-error", () => {
        chatBaseline = null;
        syncState = null;
        if (consoleEl) consoleEl.classList.remove("is-generating", "is-syncing");
        updateStatus();
        schedulePoll(0);
    });

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            window.clearTimeout(pollTimer);
        } else {
            schedulePoll(0);
        }
    });

    runScheduledPoll();
})();

// Live "active streams" gauge for the inference console (visitor-facing
// wording; internally this is the in-flight generation count).
// A loop on the LLM box rewrites /inflight.json with the vLLM running-request
// count read from vLLM's Prometheus /metrics (vllm:num_requests_running),
// plus the max_concurrent cap, rendered as one dot per slot. Requests that
// queue rather than run are counted separately, so a full row does not by
// itself mean the backend is rejecting anything.

(function initInflightGauge() {
    const indicatorEl = document.getElementById("inflight-indicator");
    const dotsEl = document.getElementById("inflight-dots");
    const textEl = document.getElementById("inflight-text");
    const a11yEl = document.getElementById("inflight-a11y");
    if (!indicatorEl || !dotsEl || !textEl) return;

    let pollTimer = null;
    let pollInFlight = false;
    let renderedKey = "";
    let failCount = 0;

    function renderDots(max) {
        while (dotsEl.children.length < max) dotsEl.appendChild(document.createElement("i"));
        while (dotsEl.children.length > max) dotsEl.lastChild.remove();
    }

    function render(data) {
        const inflight = Number(data && data.in_flight);
        const max = Number(data && data.max_concurrent);
        if (!Number.isInteger(inflight) || inflight < 0) throw new Error("Invalid in-flight payload");
        const hasMax = Number.isInteger(max) && max > 0;

        failCount = 0;
        indicatorEl.classList.remove("is-offline");

        if (hasMax) renderDots(max);
        for (let index = 0; index < dotsEl.children.length; index += 1) {
            dotsEl.children[index].classList.toggle("is-active", index < inflight);
        }
        indicatorEl.classList.toggle("is-full", hasMax && inflight >= max);

        const key = `ok|${inflight}|${hasMax ? max : "-"}`;
        if (key === renderedKey) return;
        renderedKey = key;

        textEl.textContent = hasMax ? `${inflight} / ${max} active streams` : `${inflight} active streams`;
        if (a11yEl) {
            a11yEl.textContent = hasMax
                ? `${inflight} of ${max} active streams`
                : `${inflight} active streams`;
        }
    }

    function markOffline() {
        failCount += 1;
        // Tolerate the first miss (deploy window, network blip) before dimming.
        if (failCount < 2 || renderedKey === "offline") return;
        renderedKey = "offline";
        indicatorEl.classList.add("is-offline");
        textEl.textContent = "\u2013 active streams";
        if (a11yEl) a11yEl.textContent = "Live activity unavailable";
    }

    async function poll() {
        if (pollInFlight || document.hidden) return;

        pollInFlight = true;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), INFLIGHT_REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch(`${INFLIGHT_API_URL}?ts=${Date.now()}`, {
                cache: "no-store",
                signal: controller.signal
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            render(await response.json());
        } catch (error) {
            console.warn("[inflight] poll failed:", error.message);
            markOffline();
        } finally {
            window.clearTimeout(timeout);
            pollInFlight = false;
        }
    }

    function schedulePoll(delay) {
        window.clearTimeout(pollTimer);
        if (document.hidden) return;
        pollTimer = window.setTimeout(runScheduledPoll, delay);
    }

    async function runScheduledPoll() {
        await poll();
        schedulePoll(INFLIGHT_POLL_INTERVAL_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            window.clearTimeout(pollTimer);
        } else {
            schedulePoll(0);
        }
    });

    runScheduledPoll();
})();

// ============================ LAB STATS / SYSTEM ECONOMICS ============================
// Economics panel under the live counter: avoided API spend, payback, power cost,
// utilization, and the local/overflow split. Fed by /api/usage — a slower-changing
// aggregate than /api/tokens, so it polls on a longer window.
//
// The payload is designed to be partial: every field is optional and missing values
// keep their "\u2014" placeholder, so the panel degrades gracefully while the backend
// catches up. Derived numbers (electricity cost, net savings, payback) are computed
// here in the browser from the raw ingredients.

const USAGE_API_URL = "https://llm.spencerheywood.com/api/usage";
const USAGE_POLL_INTERVAL_MS = 60000;
const USAGE_REQUEST_TIMEOUT_MS = 8000;
const FALLBACK_SETUP_COST_USD = 12400;
const POWER_RATE_USD_PER_KWH = 0.05; // current household rate (applies to all kWh after the snapshot below)
// Rate change snapshot (2026-11-14): lifetime usage up to this point stays priced at the old rate.
const POWER_RATE_SNAPSHOT_KWH = 137.2;        // lifetime kWh at the moment of the rate change
const POWER_RATE_SNAPSHOT_USD_PER_KWH = 0.14; // previous rate applied to the snapshot kWh
const POWER_COST_SNAPSHOT_USD = POWER_RATE_SNAPSHOT_KWH * POWER_RATE_SNAPSHOT_USD_PER_KWH; // $19.21 locked in

(function initLabStats() {
    const statsEl = document.getElementById("lab-stats");
    if (!statsEl) return;

    const $ = (id) => document.getElementById(id);

    const updatedEl = $("stats-updated");
    const costSavedEl = $("stat-cost-saved");
    const costSavedSubEl = $("stat-cost-saved-sub");
    const paybackEl = $("stat-payback");
    const paybackSubEl = $("stat-payback-sub");
    const utilEl = $("stat-util");
    const utilSubEl = $("stat-util-sub");
    const localPctEl = $("stat-local-pct");
    const overflowAmtEl = $("stat-overflow-amt");
    const overflowShareEl = $("stat-overflow-share");
    const tokensTotalEl = $("stat-tokens-total");
    const ioBarEl = $("stat-io-bar");
    const ioInputEl = $("stat-io-input");
    const ioOutputEl = $("stat-io-output");
    const ioLabelEl = $("stat-io-label");
    const requestsEl = $("stat-requests");
    const overflowTokensEl = $("stat-overflow-tokens");
    const powerCostEl = $("stat-power-cost");
    const energyLineEl = $("stat-energy-line");
    const powerWEl = $("stat-power-w");
    const powerLifetimeEl = $("stat-power-lifetime");
    const netLineEl = $("stat-net-line");
    const tpsPeakEl = $("stat-tps-peak");
    const tpsPeakInnerEl = $("stat-tps-peak-inner");
    const tpsAvgEl = $("stat-tps-avg");
    const tpsMeanEl = $("stat-tps-mean");
    const ctxLineEl = $("stat-ctx-line");
    const ctxMedianEl = $("stat-ctx-median");
    const ctxP95El = $("stat-ctx-p95");
    const cacheRatioEl = $("stat-cache-ratio");
    const cacheBarEl = $("stat-cache-bar");
    const cacheCachedEl = $("stat-cache-cached");
    const cacheUncachedEl = $("stat-cache-uncached");
    const cacheUnobservedEl = $("stat-cache-unobserved");
    const cacheLabelEl = $("stat-cache-label");
    const ctxWindowEl = $("stat-ctx-window");
    const ctxWindowLineEl = $("stat-ctx-window-line");
    const ctx2MedianEl = $("stat-ctx2-median");
    const ctx2P95El = $("stat-ctx2-p95");
    const ctx2P99El = $("stat-ctx2-p99");
    const ctx2MaxEl = $("stat-ctx2-max");
    const ctxBucketsEl = $("stat-ctx-buckets");
    const ctxBucketsNoteEl = $("stat-ctx-buckets-note");
    const topModelEl = $("stat-top-model");
    const modelRows = [0, 1, 2].map((index) => ({
        row: $(`stat-model-${index}-row`),
        name: $(`stat-model-${index}-name`),
        bar: $(`stat-model-${index}-bar`),
        tokens: $(`stat-model-${index}-tokens`),
        pct: $(`stat-model-${index}-pct`)
    }));

    // The four breakdowns expand and collapse as one group: opening any one
    // reveals all of them so the visitor can compare without clicking through.
    const detailEls = Array.from(statsEl.querySelectorAll(".stat-details"));
    detailEls.forEach((detail) => {
        detail.addEventListener("toggle", () => {
            detailEls.forEach((other) => {
                if (other !== detail && other.open !== detail.open) other.open = detail.open;
            });
        });
    });

    let pollTimer = null;
    let pollInFlight = false;
    let lastKey = "";
    let failCount = 0;

    function num(value) {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }

    function trimNum(value) {
        const text = value >= 100 ? String(Math.round(value)) : value.toFixed(1);
        return text.replace(/\.0$/, "");
    }

    function formatCompact(value) {
        if (value >= 1e9) return trimNum(value / 1e9) + "B";
        if (value >= 1e6) return trimNum(value / 1e6) + "M";
        if (value >= 1e3) return trimNum(value / 1e3) + "K";
        return String(Math.round(value));
    }

    function formatUsd(value) {
        return "$" + Math.round(value).toLocaleString("en-US");
    }

    // Sub-dollar figures (cost per hour of generating) need cents to be legible.
    function formatUsdFine(value) {
        if (value >= 1) return formatUsd(value);
        return "$" + value.toFixed(2);
    }

    function formatTokS(value) {
        return value >= 1000 ? String(Math.round(value)) : trimNum(value);
    }

    // Payback at real per-model rates lands in the months-to-years range; pick
    // a readable unit — days under ~3 months, then months, then years.
    function formatDays(days) {
        if (days > 730) return `~${trimNum(days / 365.25)} yrs`;
        if (days > 90) return `~${Math.round(days / 30.44)} mo`;
        return `~${trimNum(days)} days`;
    }

    function setText(el, text) {
        if (el && text != null) el.textContent = text;
    }

    function setBar(el, percent) {
        if (!el) return;
        const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
        el.style.width = `${clamped}%`;
    }

    function payloadStatus(data) {
        const updatedAt = data && data.updated_at_utc ? new Date(data.updated_at_utc) : null;
        if (!updatedAt || Number.isNaN(updatedAt.getTime())) return "Aggregates live";

        return `Updated ${updatedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    }

    function render(data) {
        const lifetime = data.lifetime || {};
        const cost = data.cost || {};
        const power = data.power || {};
        const energy = data.energy || {};
        const throughput = data.throughput || {};
        const utilization = data.utilization || {};
        const routing = data.routing || {};
        const tokens = lifetime.tokens || {};

        const startedAt = Date.parse(lifetime.started_at_utc) || 0;
        const daysInService = startedAt > 0 && Date.now() >= startedAt
            ? (Date.now() - startedAt) / 86400000
            : null;

        // Lifetime tokens, input/output split, request count.
        const totalTokens = num(tokens.total);
        if (totalTokens != null) setText(tokensTotalEl, `${formatCompact(totalTokens)} tok`);

        const inputTokens = num(tokens.input);
        const outputTokens = num(tokens.output);
        const tokenSum = (inputTokens || 0) + (outputTokens || 0);
        if (inputTokens != null && outputTokens != null && tokenSum > 0) {
            const inPct = (inputTokens / tokenSum) * 100;
            setBar(ioInputEl, inPct);
            setBar(ioOutputEl, 100 - inPct);
            setText(ioLabelEl, `${Math.round(inPct)}% input \u00b7 ${formatCompact(inputTokens)} \u2014 ${Math.round(100 - inPct)}% output \u00b7 ${formatCompact(outputTokens)}`);
            if (ioBarEl) {
                ioBarEl.setAttribute("aria-label", `Input ${Math.round(inPct)} percent, output ${Math.round(100 - inPct)} percent of lifetime tokens`);
            }
        }

        const requests = num(lifetime.requests);
        if (requests != null) setText(requestsEl, formatCompact(requests));

        // Prompt cache: hit ratio over rows with cache telemetry, plus the
        // cached / uncached / unobserved split of lifetime input. cached +
        // uncached + unobserved == input, so the three segments tile the bar.
        const cachedInput = num(tokens.cached_input);
        const uncachedInput = num(tokens.uncached_input);
        const unobservedInput = num(tokens.cache_unobserved_input);
        const inputSplit = (cachedInput || 0) + (uncachedInput || 0) + (unobservedInput || 0);
        if (inputSplit > 0) {
            const cachedPct = ((cachedInput || 0) / inputSplit) * 100;
            const uncachedPct = ((uncachedInput || 0) / inputSplit) * 100;
            setBar(cacheCachedEl, cachedPct);
            setBar(cacheUncachedEl, uncachedPct);
            setBar(cacheUnobservedEl, 100 - cachedPct - uncachedPct);
            setText(cacheLabelEl, `${Math.round(cachedPct)}% cached \u00b7 ${formatCompact(cachedInput || 0)} \u2014 ${Math.round(uncachedPct)}% uncached \u00b7 ${formatCompact(uncachedInput || 0)} \u2014 ${Math.round(100 - cachedPct - uncachedPct)}% no telemetry \u00b7 ${formatCompact(unobservedInput || 0)}`);
            if (cacheBarEl) {
                cacheBarEl.setAttribute("aria-label", `Input split: ${Math.round(cachedPct)} percent cached, ${Math.round(uncachedPct)} percent uncached, ${Math.round(100 - cachedPct - uncachedPct)} percent with no cache telemetry`);
            }
        }
        const cacheHitRatio = num(lifetime.cache_hit_ratio);
        if (cacheHitRatio != null) setText(cacheRatioEl, `${trimNum(Math.min(cacheHitRatio, 1) * 100)}% hit rate`);

        const overflowTokens = num(lifetime.api_overflow_tokens);
        if (overflowTokens != null) setText(overflowTokensEl, formatCompact(overflowTokens));

        // Electricity: frontend calc = snapshot cost at the old rate + kWh since \u00d7 current rate.
        const kwh = num(energy.kwh_lifetime);
        const powerCost = kwh != null
            ? POWER_COST_SNAPSHOT_USD + Math.max(0, kwh - POWER_RATE_SNAPSHOT_KWH) * POWER_RATE_USD_PER_KWH
            : null;
        if (kwh != null) {
            setText(energyLineEl, `${Math.round(kwh).toLocaleString("en-US")} kWh lifetime \u00b7 $${POWER_RATE_USD_PER_KWH.toFixed(2)}/kWh`);
        }
        const avgW = num(power.average_w);
        if (avgW != null) setText(powerWEl, `~${Math.round(avgW)}W estimated average draw under load`);
        // Headline is the cost per generating hour at the measured draw; the
        // lifetime total moves into the breakdown body.
        const costPerHour = avgW != null ? (avgW / 1000) * POWER_RATE_USD_PER_KWH : null;
        if (costPerHour != null) setText(powerCostEl, `${formatUsdFine(costPerHour)}/hr`);
        if (powerCost != null) setText(powerLifetimeEl, `Lifetime cost so far: ${formatUsd(powerCost)}`);

        // Avoided hosted spend.
        const saved = num(cost.api_cost_saved_usd);
        if (saved != null) setText(costSavedEl, formatUsd(saved));
        const refNote = typeof cost.reference_note === "string" && cost.reference_note
            ? cost.reference_note
            : null;
        const refModel = typeof cost.reference_model === "string" && cost.reference_model
            ? cost.reference_model
            : null;
        let costSub = refNote || (refModel
            ? `All tokens vs ${refModel} list pricing`
            : "All tokens vs hosted list pricing");
        // Long-context uplift is a sub-component already inside api_cost_saved_usd,
        // not an addition — surface it only when the gateway reports it.
        const longCtxUplift = num(cost.long_context_uplift_usd);
        if (longCtxUplift != null) costSub += ` \u00b7 incl. ${formatUsd(longCtxUplift)} long-context uplift`;
        setText(costSavedSubEl, costSub);

        // Net savings after power (frontend calc).
        if (saved != null && powerCost != null) {
            const net = saved - powerCost;
            setText(netLineEl, net > 0
                ? `Net of power: ${formatUsd(net)} saved`
                : "Power cost exceeds avoided spend so far");
        }

        // Estimated payback (frontend calc), net of power.
        const setupCost = num(cost.setup_cost_usd);
        const budget = setupCost != null ? setupCost : FALLBACK_SETUP_COST_USD;
        const netSavings = saved != null && powerCost != null
            ? saved - powerCost
            : saved;
        if (netSavings != null && netSavings > 0 && daysInService != null && daysInService >= 1) {
            const dailySavings = netSavings / daysInService;
            if (dailySavings > 0) {
                if (netSavings >= budget) {
                    setText(paybackEl, formatDays(Math.max(1, budget / dailySavings)));
                    setText(paybackSubEl, "Paid for itself, net of power");
                } else {
                    const remaining = (budget - netSavings) / dailySavings;
                    const recovered = Math.min(99, Math.round((netSavings / budget) * 100));
                    setText(paybackEl, formatDays(remaining));
                    setText(paybackSubEl, `To break even \u00b7 ${recovered}% of the build recovered`);
                }
            }
        }

        // Utilization (saturation) over the gateway's window.
        const utilPct = num(utilization.percent);
        if (utilPct != null) {
            setText(utilEl, `${trimNum(Math.min(utilPct, 100))}%`);
            const windowDays = num(utilization.window_days);
            if (windowDays != null) {
                setText(utilSubEl, `Busy time \u00b7 last ${Math.round(windowDays)} days`);
            }
        }

        // Local vs API overflow.
        const localPct = num(routing.local_percent);
        if (localPct != null) {
            setText(localPctEl, `${trimNum(localPct)}%`);
            if (overflowTokens != null) {
                const overflowPct = num(routing.api_overflow_percent);
                const share = trimNum(overflowPct != null ? overflowPct : Math.max(0, 100 - localPct));
                setText(overflowAmtEl, formatCompact(overflowTokens));
                setText(overflowShareEl, `${share}%`);
            }
        }

        // Throughput — the headline is the local aggregate while the GPU is
        // generating (output tokens / busy seconds over the gateway window);
        // single-stream peak and the idle-included 24h average stay in the
        // breakdown for reference.
        const peak = num(throughput.peak_tok_s);
        if (peak != null) setText(tpsPeakInnerEl, formatTokS(peak));
        const avg24h = num(throughput.avg_24h_tok_s);
        if (avg24h != null) setText(tpsAvgEl, formatTokS(avg24h));
        const mean = num(throughput.mean_tok_s);
        if (mean != null) setText(tpsMeanEl, formatTokS(mean));
        // Fallback to peak keeps the box filled before started_at is known.
        const headlineTps = mean != null ? mean : peak;
        if (headlineTps != null) setText(tpsPeakEl, `${formatTokS(headlineTps)} tok/s`);

        // Input context per request over the gateway's window — longer prompts
        // decode slower per token, so this line explains why single-request
        // speed varies around the busy average. Hidden until it has data.
        const context = data.context || {};
        const ctxMedian = num(context.median_input_tokens);
        const ctxP95 = num(context.p95_input_tokens);
        const ctxP99 = num(context.p99_input_tokens);
        const ctxMax = num(context.max_input_tokens);
        const ctxWindow = num(context.window_tokens);
        if (ctxLineEl && (ctxMedian != null || ctxP95 != null)) {
            ctxLineEl.hidden = false;
            if (ctxMedian != null) setText(ctxMedianEl, formatCompact(ctxMedian));
            if (ctxP95 != null) setText(ctxP95El, formatCompact(ctxP95));
        }

        // Dedicated "Context length" card: the configured window plus the full
        // percentile set, with any absent figure left at its "—" placeholder.
        if (ctxWindow != null) setText(ctxWindowEl, `${formatCompact(ctxWindow)} window`);
        else if (ctxP95 != null) setText(ctxWindowEl, `${formatCompact(ctxP95)} p95`);
        else if (ctxMedian != null) setText(ctxWindowEl, `${formatCompact(ctxMedian)} median`);
        if (ctxMedian != null) setText(ctx2MedianEl, formatCompact(ctxMedian));
        if (ctxP95 != null) setText(ctx2P95El, formatCompact(ctxP95));
        if (ctxP99 != null) setText(ctx2P99El, formatCompact(ctxP99));
        if (ctxMax != null) setText(ctx2MaxEl, formatCompact(ctxMax));
        if (ctxWindow != null) {
            if (ctxP95 != null) {
                const pctOfWindow = Math.round((ctxP95 / ctxWindow) * 100);
                setText(ctxWindowLineEl, `Configured window ${formatCompact(ctxWindow)} \u00b7 p95 reaches ${pctOfWindow}% of it`);
            } else {
                setText(ctxWindowLineEl, `Configured window ${formatCompact(ctxWindow)} tokens`);
            }
        }

        // Bucket distribution of prompt lengths. Rebuild rows on each render;
        // the static head row lives in the HTML and is left in place.
        const buckets = Array.isArray(context.buckets) ? context.buckets : [];
        if (ctxBucketsEl) {
            ctxBucketsEl.querySelectorAll(".stat-ctx-bucket-row").forEach((row) => row.remove());
        }
        if (buckets.length > 0) {
            if (ctxBucketsEl) ctxBucketsEl.hidden = false;
            if (ctxBucketsNoteEl) ctxBucketsNoteEl.hidden = false;
            buckets.forEach((bucket) => {
                if (!bucket || typeof bucket !== "object" || !ctxBucketsEl) return;
                const row = document.createElement("div");
                row.className = "stat-ctx-bucket-row";

                const labelEl = document.createElement("span");
                labelEl.className = "stat-ctx-bucket-label";
                labelEl.textContent = typeof bucket.label === "string" && bucket.label ? bucket.label : "\u2014";

                const barWrap = document.createElement("span");
                barWrap.className = "stat-ctx-bucket-bar";
                const barEl = document.createElement("i");
                barEl.style.width = `${Math.max(0, Math.min(100, num(bucket.share_of_requests_percent) || 0))}%`;
                barWrap.appendChild(barEl);

                const reqShare = num(bucket.share_of_requests_percent);
                const tokShare = num(bucket.share_of_input_tokens_percent);
                const meta = document.createElement("span");
                meta.className = "stat-ctx-bucket-meta";
                meta.textContent = `${reqShare != null ? trimNum(reqShare) + "%" : "\u2014"} req \u00b7 ${tokShare != null ? trimNum(tokShare) + "%" : "\u2014"} in`;

                row.appendChild(labelEl);
                row.appendChild(barWrap);
                row.appendChild(meta);
                ctxBucketsEl.appendChild(row);
            });
        }

        // Top models.
        const models = Array.isArray(data.top_models) ? data.top_models.slice(0, 3) : [];
        modelRows.forEach((entry, index) => {
            const model = models[index];
            if (!model) {
                if (entry.row) entry.row.hidden = true;
                return;
            }
            if (entry.row) entry.row.hidden = false;
            setText(entry.name, typeof model.model === "string" && model.model ? model.model : "unknown");
            const modelTokens = num(model.tokens);
            if (modelTokens != null) {
                setText(entry.tokens, formatCompact(modelTokens));
                setBar(entry.bar, num(model.share_percent));
            }
            const share = num(model.share_percent);
            if (share != null) setText(entry.pct, `${trimNum(share)}%`);
        });
        if (models[0] && typeof models[0].model === "string") setText(topModelEl, models[0].model);
    }

    function markOffline() {
        failCount += 1;
        // Tolerate the first miss (deploy window, network blip) before dimming.
        if (failCount < 2) return;
        statsEl.classList.add("is-offline");
        setText(updatedEl, "Gateway stats unavailable \u00b7 retrying");
    }

    async function poll() {
        if (pollInFlight || document.hidden) return;

        pollInFlight = true;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), USAGE_REQUEST_TIMEOUT_MS);

        try {
            const response = await fetch(USAGE_API_URL, {
                cache: "no-store",
                signal: controller.signal
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            failCount = 0;
            statsEl.classList.remove("is-offline");
            setText(updatedEl, payloadStatus(data));

            // The server caches the aggregate; skip the re-render when nothing moved.
            const key = data && data.updated_at_utc ? String(data.updated_at_utc) : "live";
            if (key !== lastKey) {
                lastKey = key;
                render(data);
            }
        } catch (error) {
            console.warn("[lab-stats] usage poll failed:", error.message);
            markOffline();
        } finally {
            window.clearTimeout(timeout);
            pollInFlight = false;
        }
    }

    function schedulePoll(delay) {
        window.clearTimeout(pollTimer);
        if (document.hidden) return;
        pollTimer = window.setTimeout(runScheduledPoll, delay);
    }

    async function runScheduledPoll() {
        await poll();
        schedulePoll(USAGE_POLL_INTERVAL_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            window.clearTimeout(pollTimer);
        } else {
            schedulePoll(0);
        }
    });

    runScheduledPoll();
})();

// ============================ LIVE PULSE STRIP ============================
// A compact visitor-facing slice of the /live dashboard, rendered inside the
// lab console: current phase (IDLE / PREFILLING / DECODING), aggregate
// generation rate, per-stream decode rate, and time-to-first-token. Fed by
// GET /api/live (site-stats service, 2 s server-side TTL); polled on a
// slower rhythm than the full dashboard because this page is public. The
// strip stays hidden until the first good sample and is hidden again after
// repeated failures, so the portfolio never shows a strip of dead numbers.

(function initLiveStrip() {
    const stripEl = document.getElementById("live-strip");
    if (!stripEl) return;
    const phaseEl = document.getElementById("live-phase");
    const genEl = document.getElementById("live-gen");
    const decodeEl = document.getElementById("live-decode");
    const ttftEl = document.getElementById("live-ttft");

    const LIVE_STRIP_URL = "/api/live";
    const LIVE_STRIP_POLL_MS = 5000;   // public page: gentle rhythm
    const LIVE_STRIP_TIMEOUT_MS = 6000;
    const LIVE_STRIP_FAIL_LIMIT = 3;

    let pollTimer = null;
    let pollInFlight = false;
    let failCount = 0;

    function set(el, value, formatter) {
        if (!el) return;
        el.textContent = (value === null || value === undefined || Number.isNaN(value))
            ? "\u2013" : formatter(value);
    }

    function phaseFor(data) {
        const streams = data.streams || {};
        const thru = data.throughput || {};
        const running = streams.running;
        const gen = thru.generation_tok_s;
        const prefill = thru.prefill_tok_s;
        const genActive = gen !== null && gen !== undefined && gen > 0;
        // running is instantaneous, rates are interval averages — either can
        // lag a stream start/finish between scrapes; treat both as activity.
        if (!running && !genActive) return { text: "IDLE", cls: "is-idle" };
        if (genActive) {
            if (prefill !== null && prefill !== undefined && prefill > gen) {
                return { text: "PREFILLING", cls: "is-prefill" };
            }
            return { text: "DECODING", cls: "is-decode" };
        }
        return { text: "ACTIVE", cls: "" };
    }

    function render(data) {
        failCount = 0;
        stripEl.hidden = false;
        const thru = data.throughput || {};
        const phase = phaseFor(data);
        phaseEl.textContent = phase.text;
        phaseEl.className = "live-strip-phase" + (phase.cls ? " " + phase.cls : "");
        // Idle swaps the metric cells for the standby line at equal height.
        stripEl.classList.toggle("is-idle", phase.cls === "is-idle");
        set(genEl, thru.generation_tok_s, (v) => v.toFixed(1));
        set(decodeEl, thru.decode_tok_s_per_stream, (v) => v.toFixed(0));
        set(ttftEl, thru.ttft_ms, (v) => v.toFixed(0));
    }

    function markFailed() {
        failCount += 1;
        if (failCount >= LIVE_STRIP_FAIL_LIMIT) stripEl.hidden = true;
    }

    async function poll() {
        if (pollInFlight || document.hidden) return;
        pollInFlight = true;
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), LIVE_STRIP_TIMEOUT_MS);
        try {
            const response = await fetch(`${LIVE_STRIP_URL}?ts=${Date.now()}`, {
                cache: "no-store",
                signal: controller.signal,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            render(await response.json());
        } catch (error) {
            markFailed();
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
        schedule(LIVE_STRIP_POLL_MS);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) window.clearTimeout(pollTimer);
        else schedule(0);
    });

    run();
})();
