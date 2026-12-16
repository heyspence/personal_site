/* 3D printer live status card for spencerheywood.com/live.
 * Self-contained widget: mounts its scoped <style> and DOM exclusively inside
 * #printer-card-root and polls /live/printer-status.json every 5 s.
 * Never touches DOM outside #printer-card-root; all failures degrade cleanly
 * to an OFFLINE/STALE card without throwing. */
(function () {
    "use strict";

    const POLL_MS = 5000;
    const CLOCK_MS = 1000;
    const STALE_S = 20;
    const FETCH_TIMEOUT_MS = 4500;
    const API = "/live/printer-status.json";

    const CSS = `
#printer-card-root {
    margin-top: 14px;
}
#printer-card-root .pk-card {
    font-family: var(--mono);
}
#printer-card-root .pk-title {
    color: #eef4f0;
    font-weight: 500;
}
#printer-card-root .pk-host-chip {
    padding: 2px 7px;
    border-radius: 3px;
    font-size: 9.5px;
    font-weight: 600;
    letter-spacing: .1em;
    background: rgba(238, 244, 240, .07);
    color: rgba(238, 244, 240, .62);
    border: 1px solid rgba(238, 244, 240, .12);
}
#printer-card-root .pk-host-chip[hidden],
#printer-card-root .pk-slicer-chip[hidden],
#printer-card-root .pk-refill-chip[hidden],
#printer-card-root .pk-loaded-chip[hidden],
#printer-card-root .pk-job-active[hidden],
#printer-card-root .pk-job-idle[hidden],
#printer-card-root .pk-job-alert[hidden],
#printer-card-root .pk-idle-last[hidden],
#printer-card-root .pk-alert-sub[hidden],
#printer-card-root .pk-metric[hidden] {
    display: none;
}

/* Status dot overrides for paused (amber) & error (red) on top of .console */
#printer-card-root .pk-card.is-paused .live-dot {
    background: #f0c47a;
    box-shadow: 0 0 6px rgba(240, 196, 122, .65);
    animation: none;
}
#printer-card-root .pk-card.is-error .live-dot {
    background: #d98f8f;
    box-shadow: 0 0 6px rgba(217, 143, 143, .6);
    animation: none;
}

/* State pill uses page .phase geometry with printer-state semantics */
#printer-card-root .pk-pill.pk-mint {
    background: rgba(143, 217, 189, .16);
    color: var(--mint);
}
#printer-card-root .pk-pill.pk-amber {
    background: rgba(240, 196, 122, .16);
    color: #f0c47a;
}
#printer-card-root .pk-pill.pk-red {
    background: rgba(217, 143, 143, .16);
    color: #d98f8f;
}
#printer-card-root .pk-pill.pk-neutral {
    background: rgba(238, 244, 240, .08);
    color: rgba(238, 244, 240, .72);
}

/* Interior sections mirror .slots-section */
#printer-card-root .pk-section {
    padding: 12px 18px 14px;
    border-bottom: 1px solid rgba(238, 244, 240, .10);
}
#printer-card-root .pk-section.pk-cfs-section {
    border-bottom: 0;
}
#printer-card-root .pk-sec-head {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font-family: var(--mono);
    font-size: 9.5px;
    letter-spacing: .14em;
    color: rgba(238, 244, 240, .55);
    margin-bottom: 10px;
}
#printer-card-root .pk-slicer-chip {
    margin-left: auto;
    font-size: 9.5px;
    letter-spacing: .08em;
    color: rgba(238, 244, 240, .52);
    text-transform: uppercase;
}

/* Active job panel (mirrors .stream-card) */
#printer-card-root .pk-job-active {
    background: rgba(238, 244, 240, .045);
    border: 1px solid rgba(143, 217, 189, .28);
    border-radius: 6px;
    padding: 12px 14px;
    transition: border-color .3s ease, background-color .3s ease;
}
#printer-card-root .pk-card.is-paused .pk-job-active {
    border-color: rgba(240, 196, 122, .35);
    background: rgba(240, 196, 122, .05);
}
#printer-card-root .pk-job-top {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
    margin-bottom: 10px;
}
#printer-card-root .pk-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: none;
    background: var(--mint);
    animation: pk-dot-beat 1.4s ease-in-out infinite;
}
#printer-card-root .pk-card.is-paused .pk-dot {
    background: #f0c47a;
    box-shadow: 0 0 4px rgba(240, 196, 122, .5);
    animation: none;
}
#printer-card-root .pk-file {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12.5px;
    font-weight: 600;
    color: #eef4f0;
    letter-spacing: .01em;
}
#printer-card-root .pk-pct {
    flex: none;
    margin-left: auto;
    font-size: 20px;
    font-weight: 600;
    line-height: 1;
    color: #eef4f0;
    font-variant-numeric: tabular-nums;
}
#printer-card-root .pk-pct small {
    font-size: 11px;
    font-weight: 500;
    color: rgba(238, 244, 240, .55);
    margin-left: 2px;
}

/* Progress track & printing-only shimmer */
#printer-card-root .pk-track {
    position: relative;
    height: 6px;
    border-radius: 3px;
    overflow: hidden;
    background: rgba(238, 244, 240, .10);
    margin-bottom: 10px;
}
#printer-card-root .pk-fill {
    position: relative;
    height: 100%;
    width: 0%;
    border-radius: 3px;
    background: var(--mint);
    overflow: hidden;
    transition: width .8s ease, background-color .3s ease;
}
#printer-card-root .pk-card.is-live .pk-fill::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(
        90deg,
        transparent 0%,
        rgba(238, 244, 240, .34) 50%,
        transparent 100%
    );
    transform: translateX(-100%);
    animation: pk-bar-shimmer 2.4s ease-in-out infinite;
}
#printer-card-root .pk-card.is-paused .pk-fill {
    background: #f0c47a;
}

#printer-card-root .pk-job-meta {
    display: flex;
    align-items: baseline;
    gap: 6px 18px;
    flex-wrap: wrap;
    font-size: 11px;
    color: rgba(238, 244, 240, .55);
    font-variant-numeric: tabular-nums;
}
#printer-card-root .pk-meta-item {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
    white-space: nowrap;
}
#printer-card-root .pk-meta-label {
    font-size: 9.5px;
    letter-spacing: .12em;
    color: rgba(238, 244, 240, .46);
}
#printer-card-root .pk-meta-val {
    color: rgba(238, 244, 240, .90);
    font-weight: 600;
}

/* Idle standby well (mirrors .slot-free) */
#printer-card-root .pk-job-idle {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px 16px;
    flex-wrap: wrap;
    border: 1px dashed rgba(238, 244, 240, .12);
    border-radius: 6px;
    padding: 11px 14px;
    font-size: 10.5px;
    letter-spacing: .08em;
    color: rgba(238, 244, 240, .58);
}
#printer-card-root .pk-idle-last {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    letter-spacing: .03em;
    color: rgba(238, 244, 240, .46);
}

/* Offline / Stale / Error alert well */
#printer-card-root .pk-job-alert {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px 14px;
    flex-wrap: wrap;
    background: rgba(217, 143, 143, .08);
    border: 1px solid rgba(217, 143, 143, .32);
    border-radius: 6px;
    padding: 11px 14px;
    font-size: 10.5px;
    letter-spacing: .08em;
    color: #e4a6a6;
}
#printer-card-root .pk-alert-sub {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    letter-spacing: .03em;
    color: rgba(238, 244, 240, .50);
}

/* CFS Filament Bay */
#printer-card-root .pk-refill-chip {
    padding: 2px 6px;
    border-radius: 3px;
    font-size: 9px;
    font-weight: 600;
    letter-spacing: .1em;
    background: rgba(143, 217, 189, .12);
    color: var(--mint);
    border: 1px solid rgba(143, 217, 189, .26);
}
#printer-card-root .pk-loaded-chip {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 3px;
    font-size: 9.5px;
    font-weight: 600;
    letter-spacing: .08em;
    background: rgba(238, 244, 240, .06);
    border: 1px solid rgba(238, 244, 240, .14);
    color: rgba(238, 244, 240, .82);
    font-variant-numeric: tabular-nums;
}
#printer-card-root .pk-cfs-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(148px, 100%), 1fr));
    gap: 8px;
    transition: opacity .3s ease;
}
#printer-card-root .pk-spool {
    background: rgba(238, 244, 240, .035);
    border: 1px solid rgba(238, 244, 240, .10);
    border-radius: 6px;
    padding: 9px 11px 10px;
    min-width: 0;
}
#printer-card-root .pk-spool.is-loaded {
    border-color: rgba(143, 217, 189, .34);
    background: rgba(143, 217, 189, .05);
}
#printer-card-root .pk-spool.is-empty {
    border-style: dashed;
    border-color: rgba(238, 244, 240, .09);
    background: transparent;
    opacity: .44;
}
#printer-card-root .pk-spool-top {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 8px;
    min-width: 0;
}
/* Dual-ring swatch: crisp for both #ffffff and #000000 on dark pine */
#printer-card-root .pk-swatch {
    width: 11px;
    height: 11px;
    border-radius: 3px;
    flex: none;
    border: 1px solid rgba(238, 244, 240, .40);
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .35);
}
#printer-card-root .pk-spool-id {
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: .1em;
    color: rgba(238, 244, 240, .86);
}
#printer-card-root .pk-spool-tag {
    font-size: 8.5px;
    font-weight: 600;
    letter-spacing: .1em;
    padding: 1px 4px;
    border-radius: 2px;
    background: rgba(143, 217, 189, .16);
    color: var(--mint);
}
#printer-card-root .pk-spool-rem {
    margin-left: auto;
    font-size: 10.5px;
    font-weight: 500;
    color: rgba(238, 244, 240, .68);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
#printer-card-root .pk-spool.is-empty .pk-spool-rem {
    font-size: 9.5px;
    letter-spacing: .1em;
    color: rgba(238, 244, 240, .50);
}
#printer-card-root .pk-spool-bar {
    height: 3px;
    border-radius: 2px;
    background: rgba(238, 244, 240, .10);
    overflow: hidden;
}
#printer-card-root .pk-spool-fill {
    height: 100%;
    border-radius: 2px;
    background: rgba(238, 244, 240, .52);
    transition: width .5s ease;
}
#printer-card-root .pk-spool.is-loaded .pk-spool-fill {
    background: var(--mint);
}
#printer-card-root .pk-spool.is-low .pk-spool-fill {
    background: #f0c47a;
}
#printer-card-root .pk-cfs-empty {
    grid-column: 1 / -1;
    border: 1px dashed rgba(238, 244, 240, .10);
    border-radius: 6px;
    padding: 10px 14px;
    font-size: 10.5px;
    letter-spacing: .08em;
    color: rgba(238, 244, 240, .48);
}

/* Recessed telemetry strip with crisp 1px hairlines */
#printer-card-root .pk-metrics {
    grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr));
}
#printer-card-root .pk-metrics .metric {
    background: var(--pine-deep, #0e2622);
}
#printer-card-root .pk-metrics .value {
    font-variant-numeric: tabular-nums;
}
#printer-card-root .pk-metrics .value small.pk-sub {
    display: block;
    margin: 4px 0 0;
    font-size: 10.5px;
    letter-spacing: .04em;
    color: rgba(238, 244, 240, .46);
}
#printer-card-root .pk-metrics .value small.pk-sub.is-mint {
    color: var(--mint);
}
#printer-card-root .pk-metrics .value small.pk-sub.is-amber {
    color: #f0c47a;
}
#printer-card-root .pk-metrics .value.is-mint {
    color: var(--mint);
}
#printer-card-root .pk-metrics .value.is-amber {
    color: #f0c47a;
}
#printer-card-root .pk-metrics .value.is-red {
    color: #d98f8f;
}

/* Offline dimming matches page .console.is-offline semantics */
#printer-card-root .pk-card.is-offline .pk-cfs-grid,
#printer-card-root .pk-card.is-offline .pk-loaded-chip {
    opacity: .5;
}

/* Micro-footer */
#printer-card-root .pk-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px 14px;
    flex-wrap: wrap;
    padding: 8px 18px;
    border-top: 1px solid rgba(238, 244, 240, .08);
    background: rgba(8, 22, 19, .48);
    font-size: 9.5px;
    letter-spacing: .1em;
    color: rgba(238, 244, 240, .42);
    font-variant-numeric: tabular-nums;
}
#printer-card-root .pk-foot-right.is-stale {
    color: #d98f8f;
}

@keyframes pk-bar-shimmer {
    0% { transform: translateX(-100%); }
    100% { transform: translateX(100%); }
}
@keyframes pk-dot-beat {
    0%, 100% { box-shadow: 0 0 3px rgba(143, 217, 189, .45); }
    50% { box-shadow: 0 0 9px rgba(143, 217, 189, .92); }
}

@media (prefers-reduced-motion: reduce) {
    #printer-card-root .live-dot,
    #printer-card-root .pk-dot,
    #printer-card-root .pk-card.is-live .pk-fill::after {
        animation: none !important;
    }
    #printer-card-root .pk-fill,
    #printer-card-root .pk-spool-fill,
    #printer-card-root .pk-job-active,
    #printer-card-root .pk-cfs-grid {
        transition: none !important;
    }
}
`;

    function el(tag, cls, text) {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function clearNode(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
    }

    function toNum(v) {
        if (v === null || v === undefined || v === "") return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    }

    // The Creality K2's forked firmware never reports estimated_time, so the
    // monitor cannot publish remaining_s. When enough real progress exists,
    // derive the remaining seconds from elapsed time vs progress instead.
    function derivedRemainingS(p) {
        if (!p) return null;
        const prog = toNum(p.progress_pct);
        const dur = toNum(p.duration_s);
        if (prog === null || dur === null) return null;
        if (!(prog >= 2) || !(dur >= 60)) return null;
        const r = dur * (100 / prog - 1);
        return (Number.isFinite(r) && r >= 0) ? r : null;
    }

    function clamp(n, lo, hi) {
        return Math.min(hi, Math.max(lo, n));
    }

    function safeColor(hex) {
        const s = typeof hex === "string" ? hex.trim() : "";
        return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s) ? s : "#5c6d72";
    }

    function extractHost(endpoint) {
        if (typeof endpoint !== "string") return "";
        const at = endpoint.indexOf("@");
        return at >= 0 ? endpoint.slice(at + 1).trim() : "";
    }

    function formatAgo(sec) {
        if (sec === null || !Number.isFinite(sec)) return "?";
        const s = Math.max(0, Math.round(sec));
        if (s < 60) return s + "s ago";
        if (s < 3600) return Math.floor(s / 60) + "m ago";
        if (s < 86400) return Math.floor(s / 3600) + "h ago";
        return Math.floor(s / 86400) + "d ago";
    }

    function formatDuration(sec, isEta) {
        const n = toNum(sec);
        if (n === null || n < 0) return null;
        const s = Math.round(n);
        if (isEta) {
            if (s < 60) return "<1m";
            const mins = Math.ceil(s / 60);
            if (mins < 60) return "~" + mins + "m";
            const h = Math.floor(mins / 60);
            const m = mins % 60;
            return "~" + h + "h " + (m < 10 ? "0" : "") + m + "m";
        }
        if (s < 60) return s + "s";
        if (s < 3600) {
            const m = Math.floor(s / 60);
            const r = s % 60;
            return m + "m " + (r < 10 ? "0" : "") + r + "s";
        }
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        return h + "h " + (m < 10 ? "0" : "") + m + "m";
    }

    function formatLayers(p) {
        if (!p || typeof p !== "object") return null;
        const rawL = p.layer !== null && p.layer !== undefined ? String(p.layer).trim() : "";
        const rawC = p.layer_count !== null && p.layer_count !== undefined ? String(p.layer_count).trim() : "";
        if (rawL && rawL.indexOf("/") !== -1) {
            const parts = rawL.split("/");
            const a = parts[0].trim() || "\u2013";
            const b = (parts[1] || "").trim() || "\u2013";
            return a + " / " + b;
        }
        if (rawL && rawC) return rawL + " / " + rawC;
        if (rawL) return rawL;
        if (rawC) return "\u2013 / " + rawC;
        return null;
    }

    function findLastPrintEvent(events) {
        if (!Array.isArray(events) || !events.length) return null;
        for (let i = events.length - 1; i >= 0; i--) {
            const ev = events[i];
            if (!ev || typeof ev !== "object") continue;
            if (ev.file && (ev.kind === "print_finished" || ev.kind === "print_failed" || ev.kind === "print_cancelled" || ev.state)) {
                return ev;
            }
        }
        return null;
    }

    let refs = null;
    let inFlight = false;
    let lastCfsKey = null;
    let liveState = {
        data: null,
        receivedAtMs: 0,
        stampUnix: null,
        baseElapsedS: null,
        baseRemainingS: null,
        isPrinting: false,
        hostname: "K2",
        offlineReason: null
    };

    function makeMetaItem(label) {
        const wrap = el("span", "pk-meta-item");
        wrap.appendChild(el("span", "pk-meta-label", label));
        const val = el("span", "pk-meta-val", "\u2013");
        wrap.appendChild(val);
        return { wrap: wrap, val: val };
    }

    function makeMetric(label, unit) {
        const cell = el("div", "metric pk-metric");
        cell.appendChild(el("div", "label", label));
        const valWrap = el("div", "value");
        const num = el("span", "pk-val-num", "\u2013");
        valWrap.appendChild(num);
        const unitEl = unit ? el("small", null, unit) : null;
        if (unitEl) valWrap.appendChild(unitEl);
        const sub = el("small", "pk-sub", "\u2013");
        valWrap.appendChild(sub);
        cell.appendChild(valWrap);
        return { cell: cell, valWrap: valWrap, num: num, unit: unitEl, sub: sub };
    }

    function build(root) {
        clearNode(root);

        const style = document.createElement("style");
        style.textContent = CSS;
        root.appendChild(style);

        const card = el("section", "console pk-card");
        card.setAttribute("aria-label", "Creality K2 3D printer telemetry");

        // Header
        const head = el("div", "console-head");
        const liveDot = el("span", "live-dot");
        liveDot.setAttribute("aria-hidden", "true");
        const title = el("span", "pk-title", "CREALITY K2 \u00b7 3D PRINTER");
        const hostChip = el("span", "pk-host-chip");
        hostChip.hidden = true;
        const pill = el("span", "phase pk-pill pk-neutral", "CONNECTING");
        pill.setAttribute("aria-label", "Printer status: Connecting");
        head.appendChild(liveDot);
        head.appendChild(title);
        head.appendChild(hostChip);
        head.appendChild(pill);
        card.appendChild(head);

        // Build Plate / Job Section
        const jobSec = el("div", "pk-section pk-job-section");
        const jobHead = el("div", "pk-sec-head");
        const jobSecTitle = el("span", "pk-sec-title", "BUILD PLATE");
        const slicerChip = el("span", "pk-slicer-chip");
        slicerChip.hidden = true;
        jobHead.appendChild(jobSecTitle);
        jobHead.appendChild(slicerChip);
        jobSec.appendChild(jobHead);

        // Active print card
        const jobActive = el("div", "pk-job-active");
        jobActive.hidden = true;
        const jobTop = el("div", "pk-job-top");
        const jobDot = el("span", "pk-dot");
        jobDot.setAttribute("aria-hidden", "true");
        const fileEl = el("span", "pk-file", "\u2013");
        const pctWrap = el("span", "pk-pct");
        const pctNum = el("span", "pk-pct-num", "\u2013");
        const pctUnit = el("small", null, "%");
        pctWrap.appendChild(pctNum);
        pctWrap.appendChild(pctUnit);
        jobTop.appendChild(jobDot);
        jobTop.appendChild(fileEl);
        jobTop.appendChild(pctWrap);

        const track = el("div", "pk-track");
        track.setAttribute("role", "progressbar");
        track.setAttribute("aria-label", "Print progress");
        track.setAttribute("aria-valuemin", "0");
        track.setAttribute("aria-valuemax", "100");
        track.setAttribute("aria-valuenow", "0");
        const fill = el("div", "pk-fill");
        track.appendChild(fill);

        const metaRow = el("div", "pk-job-meta");
        const mLayer = makeMetaItem("LAYER");
        const mZ = makeMetaItem("Z");
        const mElapsed = makeMetaItem("ELAPSED");
        const mEta = makeMetaItem("ETA");
        metaRow.appendChild(mLayer.wrap);
        metaRow.appendChild(mZ.wrap);
        metaRow.appendChild(mElapsed.wrap);
        metaRow.appendChild(mEta.wrap);

        jobActive.appendChild(jobTop);
        jobActive.appendChild(track);
        jobActive.appendChild(metaRow);
        jobSec.appendChild(jobActive);

        // Idle well
        const jobIdle = el("div", "pk-job-idle");
        const idleMain = el("span", "pk-idle-main", "CONNECTING TO PRINTFARM\u2026");
        const idleLast = el("span", "pk-idle-last");
        idleLast.hidden = true;
        jobIdle.appendChild(idleMain);
        jobIdle.appendChild(idleLast);
        jobSec.appendChild(jobIdle);

        // Offline / Error well
        const jobAlert = el("div", "pk-job-alert");
        jobAlert.hidden = true;
        const alertMain = el("span", "pk-alert-main", "");
        const alertSub = el("span", "pk-alert-sub", "");
        alertSub.hidden = true;
        jobAlert.appendChild(alertMain);
        jobAlert.appendChild(alertSub);
        jobSec.appendChild(jobAlert);

        card.appendChild(jobSec);

        // CFS Filament Bay Section
        const cfsSec = el("div", "pk-section pk-cfs-section");
        const cfsHead = el("div", "pk-sec-head");
        cfsHead.appendChild(el("span", "pk-sec-title", "CFS FILAMENT BAY"));
        const refillChip = el("span", "pk-refill-chip", "AUTO-REFILL");
        refillChip.hidden = true;
        const loadedChip = el("span", "pk-loaded-chip");
        loadedChip.hidden = true;
        const loadedSwatch = el("span", "pk-swatch");
        loadedSwatch.setAttribute("aria-hidden", "true");
        const loadedText = el("span", null, "");
        loadedChip.appendChild(loadedSwatch);
        loadedChip.appendChild(loadedText);
        cfsHead.appendChild(refillChip);
        cfsHead.appendChild(loadedChip);
        cfsSec.appendChild(cfsHead);

        const cfsGrid = el("div", "pk-cfs-grid");
        cfsSec.appendChild(cfsGrid);
        card.appendChild(cfsSec);

        // Recessed Hardware Telemetry Band
        const mBand = el("div", "metrics-band pk-metrics-band");
        mBand.appendChild(el("div", "metrics-head", "HARDWARE TELEMETRY \u00b7 THERMALS & FIRMWARE"));
        const mGrid = el("div", "metrics pk-metrics");
        mGrid.setAttribute("role", "group");
        mGrid.setAttribute("aria-label", "Printer temperatures and firmware status");

        const mNozzle = makeMetric("NOZZLE", "\u00b0C");
        const mBed = makeMetric("BED", "\u00b0C");
        const mChamber = makeMetric("CHAMBER", "\u00b0C");
        mChamber.cell.hidden = true;
        const mKlipper = makeMetric("KLIPPER", null);

        mGrid.appendChild(mNozzle.cell);
        mGrid.appendChild(mBed.cell);
        mGrid.appendChild(mChamber.cell);
        mGrid.appendChild(mKlipper.cell);
        mBand.appendChild(mGrid);
        card.appendChild(mBand);

        // Micro-footer
        const foot = el("div", "pk-foot");
        const footLeft = el("span", "pk-foot-left", "CREALITY K2");
        const footRight = el("span", "pk-foot-right", "CONNECTING\u2026");
        foot.appendChild(footLeft);
        foot.appendChild(footRight);
        card.appendChild(foot);

        root.appendChild(card);

        refs = {
            card: card,
            hostChip: hostChip,
            pill: pill,
            jobSecTitle: jobSecTitle,
            slicerChip: slicerChip,
            jobActive: jobActive,
            fileEl: fileEl,
            pctNum: pctNum,
            pctUnit: pctUnit,
            track: track,
            fill: fill,
            mLayer: mLayer,
            mZ: mZ,
            mElapsed: mElapsed,
            mEta: mEta,
            jobIdle: jobIdle,
            idleMain: idleMain,
            idleLast: idleLast,
            jobAlert: jobAlert,
            alertMain: alertMain,
            alertSub: alertSub,
            refillChip: refillChip,
            loadedChip: loadedChip,
            loadedSwatch: loadedSwatch,
            loadedText: loadedText,
            cfsGrid: cfsGrid,
            mNozzle: mNozzle,
            mBed: mBed,
            mChamber: mChamber,
            mKlipper: mKlipper,
            footLeft: footLeft,
            footRight: footRight
        };
    }

    function setPill(text, variant, ariaText) {
        refs.pill.textContent = text;
        refs.pill.className = "phase pk-pill pk-" + variant;
        refs.pill.setAttribute("aria-label", "Printer status: " + (ariaText || text));
    }

    function renderThermal(metric, curRaw, tgtRaw, isOffline) {
        const cur = toNum(curRaw);
        const tgt = toNum(tgtRaw);

        if (cur === null) {
            metric.num.textContent = "\u2013";
            metric.valWrap.classList.add("dim");
            if (metric.unit) metric.unit.hidden = true;
        } else {
            metric.num.textContent = String(Math.round(cur));
            metric.valWrap.classList.remove("dim");
            if (metric.unit) metric.unit.hidden = false;
        }

        metric.sub.className = "pk-sub";
        if (tgt !== null && tgt > 0) {
            const diff = cur !== null ? cur - tgt : null;
            let arrow = "\u2192 ";
            if (!isOffline && diff !== null) {
                if (Math.abs(diff) <= 3) {
                    metric.sub.classList.add("is-mint");
                } else if (diff < -3) {
                    arrow = "\u2197 ";
                    metric.sub.classList.add("is-amber");
                } else {
                    arrow = "\u2198 ";
                }
            }
            metric.sub.textContent = arrow + Math.round(tgt) + "\u00b0C";
        } else {
            metric.sub.textContent = cur === null ? "\u2013" : "target off";
        }
    }

    function renderCfs(cfs) {
        const connected = Boolean(cfs && cfs.connected);
        const slots = connected && Array.isArray(cfs.slots) ? cfs.slots : [];
        const loaded = connected && cfs.loaded_now && typeof cfs.loaded_now === "object" ? cfs.loaded_now : null;

        refs.refillChip.hidden = !(connected && cfs.auto_refill === true);

        if (loaded && (loaded.color || toNum(loaded.remaining_m) !== null)) {
            refs.loadedChip.hidden = false;
            refs.loadedSwatch.style.backgroundColor = safeColor(loaded.color);
            const rem = toNum(loaded.remaining_m);
            refs.loadedText.textContent = rem !== null
                ? "EXTRUDER \u00b7 " + Math.round(rem) + " m"
                : "EXTRUDER LOADED";
        } else {
            refs.loadedChip.hidden = true;
        }

        const key = JSON.stringify({
            c: connected,
            s: slots.map(function (s) {
                return s ? [s.slot, s.color, s.remaining_m] : null;
            }),
            lc: loaded ? loaded.color : null
        });
        if (key === lastCfsKey) return;
        lastCfsKey = key;

        clearNode(refs.cfsGrid);

        if (!connected || !slots.length) {
            refs.cfsGrid.appendChild(el("div", "pk-cfs-empty", "CFS BOX NOT CONNECTED"));
            return;
        }

        // Determine meter ceiling: 100 for Creality 0-100 gauges, or dynamic if literal meters exceed 100
        let maxRem = 100;
        for (let i = 0; i < slots.length; i++) {
            const v = slots[i] ? toNum(slots[i].remaining_m) : null;
            if (v !== null && v > maxRem) maxRem = Math.max(330, v);
        }

        // Uniquely identify loaded slot only if exactly one non-empty slot matches loaded_now.color
        const loadedHex = loaded && typeof loaded.color === "string" ? loaded.color.trim().toLowerCase() : "";
        let matchingSlotIdx = -1;
        let matchCount = 0;
        if (loadedHex) {
            for (let i = 0; i < slots.length; i++) {
                const s = slots[i];
                if (!s) continue;
                const rem = toNum(s.remaining_m);
                const col = typeof s.color === "string" ? s.color.trim().toLowerCase() : "";
                if (rem !== null && rem > 0 && col === loadedHex) {
                    matchingSlotIdx = i;
                    matchCount++;
                }
            }
        }
        const activeIdx = matchCount === 1 ? matchingSlotIdx : -1;

        for (let i = 0; i < slots.length; i++) {
            const s = slots[i] && typeof slots[i] === "object" ? slots[i] : {};
            const rem = toNum(s.remaining_m);
            const isEmpty = rem === null || rem <= 0;
            const pct = isEmpty ? 0 : clamp((rem / maxRem) * 100, 3, 100);
            const isLoaded = i === activeIdx;
            const isLow = !isEmpty && pct <= 15;

            let cls = "pk-spool";
            if (isEmpty) cls += " is-empty";
            else if (isLoaded) cls += " is-loaded";
            else if (isLow) cls += " is-low";

            const tile = el("div", cls);
            const top = el("div", "pk-spool-top");

            const swatch = el("span", "pk-swatch");
            swatch.style.backgroundColor = safeColor(s.color);
            swatch.setAttribute("aria-hidden", "true");
            top.appendChild(swatch);

            const rawSlot = typeof s.slot === "string" ? s.slot.trim() : "";
            const shortSlot = rawSlot.replace(/^T\d+/i, "") || rawSlot || String(i + 1);
            top.appendChild(el("span", "pk-spool-id", shortSlot));

            if (isLoaded) {
                top.appendChild(el("span", "pk-spool-tag", "IN USE"));
            }

            const remLabel = isEmpty ? "EMPTY" : (Math.round(rem) + " m");
            top.appendChild(el("span", "pk-spool-rem", remLabel));
            tile.appendChild(top);

            const bar = el("div", "pk-spool-bar");
            bar.setAttribute("aria-hidden", "true");
            const barFill = el("div", "pk-spool-fill");
            barFill.style.width = pct.toFixed(1) + "%";
            bar.appendChild(barFill);
            tile.appendChild(bar);

            refs.cfsGrid.appendChild(tile);
        }
    }

    function updateFooterClock(ageS, isStale, reason) {
        const right = refs.footRight;
        right.classList.toggle("is-stale", Boolean(isStale));
        if (reason) {
            right.textContent = reason + " \u00b7 PRINTFARM AGENT";
        } else if (ageS === null) {
            right.textContent = "NO TELEMETRY \u00b7 PRINTFARM AGENT";
        } else if (isStale) {
            right.textContent = "STALE (" + formatAgo(ageS) + ") \u00b7 PRINTFARM AGENT";
        } else {
            right.textContent = "UPDATED " + formatAgo(ageS) + " \u00b7 PRINTFARM AGENT";
        }
    }

    function render(data, fetchError) {
        if (!refs) return;
        const nowS = Date.now() / 1000;
        const safeData = data && typeof data === "object" ? data : null;

        const stamp = safeData ? toNum(safeData.stamp_unix) : null;
        const ageS = stamp !== null && stamp > 0 ? Math.max(0, Math.round(nowS - stamp)) : null;
        const isStale = stamp === null || (nowS - stamp) > STALE_S;
        const rawState = safeData && typeof safeData.state === "string"
            ? safeData.state.trim().toLowerCase()
            : "offline";

        const isOffline = !safeData || Boolean(fetchError) || safeData.printer_online !== true || isStale || rawState === "offline";
        const isPrinting = !isOffline && rawState === "printing";
        const isPaused = !isOffline && rawState === "paused";
        const isError = !isOffline && rawState === "error";

        const hostname = (safeData && typeof safeData.hostname === "string" && safeData.hostname.trim())
            ? safeData.hostname.trim()
            : liveState.hostname || "K2";
        const hostIp = safeData ? extractHost(safeData.endpoint) : "";

        // Header host chip & footer left identity
        if (hostIp) {
            refs.hostChip.textContent = hostIp;
            refs.hostChip.hidden = false;
            refs.footLeft.textContent = hostname + " \u00b7 " + hostIp;
        } else {
            refs.hostChip.hidden = true;
            refs.footLeft.textContent = hostname;
        }

        // Card state classes
        refs.card.classList.toggle("is-live", isPrinting);
        refs.card.classList.toggle("is-paused", isPaused);
        refs.card.classList.toggle("is-error", isError);
        refs.card.classList.toggle("is-offline", isOffline);

        // Header state pill
        if (isOffline) {
            if (safeData && safeData.printer_online === true && isStale && !fetchError) {
                setPill("STALE", "red", "Offline, telemetry stale");
            } else {
                setPill("OFFLINE", "red", "Offline");
            }
        } else if (isPrinting) {
            setPill("PRINTING", "mint", "Printing");
        } else if (isPaused) {
            setPill("PAUSED", "amber", "Paused");
        } else if (isError) {
            setPill("ERROR", "red", "Error");
        } else if (rawState === "idle" || rawState === "ready" || rawState === "standby" || rawState === "complete") {
            setPill("IDLE", "neutral", "Idle");
        } else {
            setPill(rawState.toUpperCase(), "neutral", rawState);
        }

        // Build Plate section
        const p = safeData && safeData.print && typeof safeData.print === "object" ? safeData.print : null;

        if (isOffline || isError) {
            refs.jobActive.hidden = true;
            refs.jobIdle.hidden = true;
            refs.jobAlert.hidden = false;
            refs.slicerChip.hidden = true;
            refs.jobSecTitle.textContent = isError ? "BUILD PLATE \u00b7 FAULT" : "BUILD PLATE \u00b7 LINK LOST";

            if (isError) {
                const kl = safeData && safeData.klipper ? " \u00b7 KLIPPER: " + String(safeData.klipper).toUpperCase() : "";
                refs.alertMain.textContent = "PRINTER ERROR" + kl;
            } else if (fetchError) {
                refs.alertMain.textContent = "TELEMETRY UNREACHABLE (" + fetchError + ")";
            } else if (safeData && safeData.printer_online === true && isStale) {
                refs.alertMain.textContent = "TELEMETRY STALE \u00b7 LAST UPDATE " + formatAgo(ageS).toUpperCase();
            } else {
                refs.alertMain.textContent = "PRINTER OFFLINE \u00b7 UNREACHABLE";
            }

            if (p && p.file) {
                refs.alertSub.textContent = "last known: " + String(p.file);
                refs.alertSub.title = String(p.file);
                refs.alertSub.hidden = false;
            } else {
                refs.alertSub.hidden = true;
            }
        } else if (isPrinting || isPaused) {
            refs.jobActive.hidden = false;
            refs.jobIdle.hidden = true;
            refs.jobAlert.hidden = true;
            refs.jobSecTitle.textContent = isPaused ? "BUILD PLATE \u00b7 PAUSED" : "BUILD PLATE \u00b7 ACTIVE JOB";

            const fname = p && p.file ? String(p.file) : "(awaiting job metadata)";
            refs.fileEl.textContent = fname;
            refs.fileEl.title = p && p.file ? fname : "";

            if (p && p.slicer) {
                refs.slicerChip.textContent = String(p.slicer);
                refs.slicerChip.hidden = false;
            } else {
                refs.slicerChip.hidden = true;
            }

            const pct = p ? toNum(p.progress_pct) : null;
            if (pct === null) {
                refs.pctNum.textContent = "\u2013";
                refs.pctUnit.hidden = true;
                refs.fill.style.width = "0%";
                refs.track.setAttribute("aria-valuenow", "0");
            } else {
                const clamped = clamp(pct, 0, 100);
                refs.pctNum.textContent = (clamped === 0 || clamped === 100)
                    ? String(Math.round(clamped))
                    : clamped.toFixed(1);
                refs.pctUnit.hidden = false;
                refs.fill.style.width = clamped.toFixed(1) + "%";
                refs.track.setAttribute("aria-valuenow", String(Math.round(clamped)));
            }

            const layerStr = formatLayers(p);
            refs.mLayer.val.textContent = layerStr || "\u2013";

            const z = p ? toNum(p.z_mm) : null;
            refs.mZ.val.textContent = z !== null ? z.toFixed(1) + " mm" : "\u2013";

            const dur = p ? toNum(p.duration_s) : null;
            const remRemote = p ? toNum(p.remaining_s) : null;
            const rem = remRemote !== null ? remRemote : derivedRemainingS(p);
            refs.mElapsed.val.textContent = formatDuration(dur, false) || "\u2013";
            refs.mEta.val.textContent = formatDuration(rem, true) || "\u2013";
        } else {
            // Idle
            refs.jobActive.hidden = true;
            refs.jobAlert.hidden = true;
            refs.jobIdle.hidden = false;
            refs.slicerChip.hidden = true;
            refs.jobSecTitle.textContent = "BUILD PLATE \u00b7 STANDBY";
            refs.idleMain.textContent = "STANDBY \u00b7 NO ACTIVE PRINT";

            const lastEv = findLastPrintEvent(safeData && safeData.recent_events);
            if (lastEv) {
                const evTs = toNum(lastEv.ts);
                const evAge = evTs !== null ? formatAgo(nowS - evTs) : null;
                const evState = lastEv.state ? String(lastEv.state).toLowerCase() : null;
                const bits = ["last: " + String(lastEv.file)];
                if (evState) bits.push(evState);
                if (evAge) bits.push(evAge);
                const summary = bits.join(" \u00b7 ");
                refs.idleLast.textContent = summary;
                refs.idleLast.title = summary;
                refs.idleLast.hidden = false;
            } else {
                refs.idleLast.hidden = true;
            }
        }

        // CFS bay
        renderCfs(safeData && safeData.cfs);

        // Hardware telemetry band
        const temps = safeData && safeData.temps && typeof safeData.temps === "object" ? safeData.temps : {};
        renderThermal(refs.mNozzle, temps.nozzle_c, temps.nozzle_target_c, isOffline);
        renderThermal(refs.mBed, temps.bed_c, temps.bed_target_c, isOffline);

        const chamber = toNum(temps.chamber_c);
        if (chamber !== null) {
            refs.mChamber.cell.hidden = false;
            renderThermal(refs.mChamber, chamber, null, isOffline);
        } else {
            refs.mChamber.cell.hidden = true;
        }

        // Klipper firmware cell
        const klRaw = safeData && safeData.klipper ? String(safeData.klipper).trim() : "";
        const klLow = klRaw.toLowerCase();
        refs.mKlipper.valWrap.className = "value";
        if (!klRaw) {
            refs.mKlipper.num.textContent = "\u2013";
            refs.mKlipper.valWrap.classList.add("dim");
        } else {
            refs.mKlipper.num.textContent = klRaw.toUpperCase();
            if (!isOffline) {
                if (klLow === "ready") refs.mKlipper.valWrap.classList.add("is-mint");
                else if (klLow === "startup") refs.mKlipper.valWrap.classList.add("is-amber");
                else if (klLow === "error" || klLow === "shutdown") refs.mKlipper.valWrap.classList.add("is-red");
            }
        }
        refs.mKlipper.sub.className = "pk-sub";
        refs.mKlipper.sub.textContent = isOffline ? "link offline" : hostname;

        // Footer timestamp
        updateFooterClock(ageS, isStale || Boolean(fetchError), fetchError ? "FETCH FAILED" : null);

        // Anchor 1-second local clock state
        liveState = {
            data: safeData,
            receivedAtMs: Date.now(),
            stampUnix: stamp,
            baseElapsedS: p ? toNum(p.duration_s) : null,
            baseRemainingS: p ? (toNum(p.remaining_s) !== null ? toNum(p.remaining_s) : derivedRemainingS(p)) : null,
            isPrinting: isPrinting,
            hostname: hostname,
            offlineReason: fetchError || null
        };
    }

    function renderOffline(reason) {
        try {
            render({
                state: "offline",
                printer_online: false,
                hostname: liveState.hostname || "K2",
                cfs: { connected: false, slots: [] }
            }, reason || "OFFLINE");
        } catch (e) { /* swallow */ }
    }

    function tickClock() {
        try {
            if (!refs || !liveState.data) return;
            const nowMs = Date.now();
            const nowS = nowMs / 1000;

            // Live staleness guard between polls
            if (liveState.stampUnix !== null) {
                const ageS = Math.max(0, Math.round(nowS - liveState.stampUnix));
                const nowStale = (nowS - liveState.stampUnix) > STALE_S;
                if (nowStale && !refs.card.classList.contains("is-offline")) {
                    render(liveState.data, null);
                    return;
                }
                updateFooterClock(ageS, nowStale || Boolean(liveState.offlineReason),
                    liveState.offlineReason ? "FETCH FAILED" : null);
            }

            // Smooth 1s elapsed/ETA progression only while actively printing
            if (liveState.isPrinting && liveState.receivedAtMs > 0) {
                const deltaS = clamp((nowMs - liveState.receivedAtMs) / 1000, 0, 15);
                if (liveState.baseElapsedS !== null) {
                    refs.mElapsed.val.textContent = formatDuration(liveState.baseElapsedS + deltaS, false) || "\u2013";
                }
                if (liveState.baseRemainingS !== null) {
                    refs.mEta.val.textContent = formatDuration(Math.max(0, liveState.baseRemainingS - deltaS), true) || "\u2013";
                }
            }
        } catch (e) { /* never throw */ }
    }

    function tickFetch() {
        if (inFlight) return;
        inFlight = true;

        let controller = null;
        let timer = null;
        try {
            const opts = { cache: "no-store" };
            if (typeof AbortController !== "undefined") {
                controller = new AbortController();
                opts.signal = controller.signal;
                timer = setTimeout(function () {
                    try { controller.abort(); } catch (e) { /* ignore */ }
                }, FETCH_TIMEOUT_MS);
            }

            fetch(API + "?t=" + Date.now(), opts)
                .then(function (res) {
                    if (!res.ok) throw new Error("HTTP " + res.status);
                    return res.json();
                })
                .then(function (data) {
                    try {
                        render(data, null);
                    } catch (e) {
                        renderOffline("RENDER ERROR");
                    }
                })
                .catch(function (err) {
                    const msg = err && err.name === "AbortError"
                        ? "TIMEOUT"
                        : (err && err.message && err.message.indexOf("HTTP ") === 0 ? err.message : "UNREACHABLE");
                    renderOffline(msg);
                })
                .finally(function () {
                    if (timer) clearTimeout(timer);
                    inFlight = false;
                });
        } catch (e) {
            if (timer) clearTimeout(timer);
            inFlight = false;
            renderOffline("UNREACHABLE");
        }
    }

    function init() {
        const root = document.getElementById("printer-card-root");
        if (!root) return;
        try {
            build(root);
            tickFetch();
            setInterval(tickFetch, POLL_MS);
            setInterval(tickClock, CLOCK_MS);
            document.addEventListener("visibilitychange", function () {
                if (!document.hidden) tickFetch();
            });
        } catch (e) {
            /* isolate failure completely from the inference view above */
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
