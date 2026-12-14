/* 3D printer live status card for spencerheywood.com/live.
 * Fully self-contained: builds its own DOM inside #printer-card-root and polls
 * /live/printer-status.json (rewritten every ~5 s by printfarm.service on servo).
 * Nothing here touches the inference view; every step is try/caught and a fetch
 * or parse failure simply shows the card as OFFLINE. */
(function () {
    "use strict";
    var POLL_MS = 5000;
    var STALE_S = 20;
    var API = "/live/printer-status.json";

    var CSS = [
        ".printer-card .pk-state{font-family:var(--mono);font-size:9.5px;letter-spacing:.12em;padding:2px 8px;border-radius:3px;margin-left:10px}",
        ".pk-state.pk-printing{background:rgba(143,217,189,.14);color:var(--mint)}",
        ".pk-state.pk-idle{background:rgba(238,244,240,.08);color:rgba(238,244,240,.6)}",
        ".pk-state.pk-paused{background:rgba(240,196,122,.14);color:#f0c47a}",
        ".pk-state.pk-error,.pk-state.pk-offline{background:rgba(217,143,143,.16);color:#d98f8f}",
        ".pk-body{padding:12px 18px 14px;border-bottom:1px solid rgba(238,244,240,.10)}",
        ".pk-job{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;font-family:var(--mono);font-size:11px;color:rgba(238,244,240,.75);margin-bottom:8px}",
        ".pk-file{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46ch}",
        ".pk-bar{height:5px;border-radius:3px;background:rgba(238,244,240,.10);overflow:hidden;margin-bottom:10px}",
        ".pk-bar-fill{height:100%;border-radius:3px;background:var(--mint);width:0%;transition:width .6s ease}",
        ".pk-layer{font-family:var(--mono);font-size:10px;letter-spacing:.1em;color:rgba(238,244,240,.55)}",
        ".pk-cfs{display:flex;gap:10px;flex-wrap:wrap;padding:12px 18px 14px;border-bottom:1px solid rgba(238,244,240,.10)}",
        ".pk-chip{display:flex;align-items:center;gap:7px;font-family:var(--mono);font-size:10px;color:rgba(238,244,240,.7)}",
        ".pk-swatch{width:14px;height:14px;border-radius:3px;border:1px solid rgba(238,244,240,.25);flex:none}",
        ".pk-chip.pk-empty{opacity:.35}",
        ".pk-chip .pk-rem{color:rgba(238,244,240,.45)}",
        ".pk-foot{padding:9px 18px;font-family:var(--mono);font-size:9.5px;letter-spacing:.08em;color:rgba(238,244,240,.4)}",
        ".printer-card.is-stale{opacity:.6}"
    ].join("\n");

    function el(tag, cls, html) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (html !== undefined) n.innerHTML = html;
        return n;
    }

    function safeColor(hex) {
        return /^#[0-9a-fA-F]{3,8}$/.test(String(hex)) ? hex : "#888";
    }

    var refs = null;

    function build(root) {
        var style = el("style");
        style.textContent = CSS;
        document.head.appendChild(style);

        var card = el("div", "console printer-card");
        var head = el("div", "console-head");
        head.appendChild(el("span", "live-dot"));
        head.appendChild(document.createTextNode("CREALITY K2 \u00b7 3D PRINTER @ 192.168.0.107"));
        var statePill = el("span", "pk-state pk-idle", "\u2013");
        head.appendChild(statePill);
        card.appendChild(head);

        var body = el("div", "pk-body");
        var jobRow = el("div", "pk-job");
        var fileEl = el("span", "pk-file", "\u2013");
        var metaEl = el("span", "pk-meta", "");
        jobRow.appendChild(fileEl); jobRow.appendChild(metaEl);
        var bar = el("div", "pk-bar");
        var fill = el("div", "pk-bar-fill");
        bar.appendChild(fill);
        var layerEl = el("div", "pk-layer", "");
        body.appendChild(jobRow); body.appendChild(bar); body.appendChild(layerEl);
        card.appendChild(body);

        var cfsRow = el("div", "pk-cfs");
        card.appendChild(cfsRow);

        var metrics = el("div", "metrics metrics-3");
        function metric(id, label) {
            var m = el("div", "metric");
            m.appendChild(el("div", "label", label));
            var v = el("div", "value", "&ndash;"); v.id = id;
            m.appendChild(v); metrics.appendChild(m); return v;
        }
        var nozzleEl = metric("pk-nozzle", "NOZZLE");
        var bedEl = metric("pk-bed", "BED");
        var klEl = metric("pk-klipper", "KLIPPER");
        card.appendChild(metrics);

        var foot = el("div", "pk-foot", "connecting\u2026");
        card.appendChild(foot);

        root.appendChild(card);
        refs = { card: card, statePill: statePill, fileEl: fileEl, metaEl: metaEl,
                 fill: fill, layerEl: layerEl, cfsRow: cfsRow, nozzleEl: nozzleEl,
                 bedEl: bedEl, klEl: klEl, foot: foot };
    }

    function deg(v, suffix) {
        if (v === null || v === undefined || isNaN(v)) return ["&ndash;", ""];
        return [Math.round(v) + (suffix || "\u00b0C"), ""];
    }

    function render(data) {
        var r = refs;
        if (!r || !data) return;
        var st = data.state || "offline";
        var pills = { printing: "PRINTING", idle: "IDLE", paused: "PAUSED",
                      error: "ERROR", offline: "OFFLINE" };
        r.statePill.className = "pk-state pk-" + (pills[st] ? st : "offline");
        r.statePill.textContent = pills[st] || st.toUpperCase();

        var stale = !data.stamp_unix ||
            (Date.now() / 1000 - data.stamp_unix) > STALE_S || !data.printer_online;
        r.card.classList.toggle("is-stale", !!stale);
        r.card.classList.toggle("is-offline", !!stale);
        r.card.classList.toggle("is-live", !stale && st === "printing");

        var p = data.print;
        if (stale || (!p && st !== "printing")) {
            r.fileEl.textContent = st === "printing" ? "(awaiting data)"
                : stale ? "printer unreachable" : "no active print \u2014 idle";
            r.metaEl.textContent = "";
            r.fill.style.width = "0%";
            r.layerEl.textContent = "";
        } else {
            r.fileEl.textContent = p.file || "\u2013";
            r.fileEl.title = p.file || "";
            var bits = [];
            if (p.progress_pct !== null && p.progress_pct !== undefined)
                bits.push(p.progress_pct + "%");
            if (p.remaining_s)
                bits.push("~" + Math.ceil(p.remaining_s / 60) + " min left");
            if (p.duration_s)
                bits.push(Math.floor(p.duration_s / 60) + " min printed");
            r.metaEl.textContent = bits.join(" \u00b7 ");
            r.fill.style.width = (p.progress_pct != null ? Math.min(100, p.progress_pct) : 0) + "%";
            r.layerEl.textContent = (p.layer && p.layer_count)
                ? "LAYER " + p.layer + " / " + p.layer_count +
                  (p.z_mm !== null && p.z_mm !== undefined ? "  \u00b7  Z " + p.z_mm + " mm" : "")
                : "";
        }

        var t = data.temps || {};
        r.nozzleEl.innerHTML = deg(t.nozzle_c) +
            (t.nozzle_target_c ? "<small>\u2192 " + Math.round(t.nozzle_target_c) + "\u00b0C</small>" : "");
        r.bedEl.innerHTML = deg(t.bed_c) +
            (t.bed_target_c ? "<small>\u2192 " + Math.round(t.bed_target_c) + "\u00b0C</small>" : "");
        r.klEl.textContent = data.klipper ? String(data.klipper).toUpperCase() : "\u2013";

        var cfs = data.cfs || {};
        r.cfsRow.innerHTML = "";
        var slots = cfs.slots || [];
        if (!cfs.connected || !slots.length) {
            r.cfsRow.appendChild(el("span", "pk-chip pk-empty", "CFS box not connected"));
        } else {
            slots.forEach(function (s) {
                var empty = !s.remaining_m || Number(s.remaining_m) === 0;
                var chip = el("span", "pk-chip" + (empty ? " pk-empty" : ""));
                var sw = el("span", "pk-swatch");
                sw.style.background = safeColor(s.color);
                chip.appendChild(sw);
                chip.appendChild(el("span", null, (s.slot || "").replace("T1", "")));
                chip.appendChild(el("span", "pk-rem",
                    (s.remaining_m != null ? s.remaining_m + " m" : "no spool")));
                r.cfsRow.appendChild(chip);
            });
        }

        var ago = data.stamp_unix ? Math.max(0, Math.round(Date.now() / 1000 - data.stamp_unix)) : null;
        r.foot.textContent = (data.hostname || "K2") + " \u00b7 updated " +
            (ago === null ? "?" : ago + "s ago") + (stale ? " \u00b7 STALE" : "") +
            " \u00b7 source: printfarm agent";
    }

    function tick() {
        try {
            fetch(API + "?t=" + Date.now(), { cache: "no-store" })
                .then(function (res) { return res.ok ? res.json() : null; })
                .then(function (data) { render(data); })
                .catch(function () {
                    render({ state: "offline", printer_online: false, cfs: { slots: [] } });
                });
        } catch (e) { /* never touch anything outside this card */ }
    }

    function init() {
        var root = document.getElementById("printer-card-root");
        if (!root) return; /* page has no card slot: do nothing at all */
        try {
            build(root);
            tick();
            setInterval(tick, POLL_MS);
        } catch (e) { /* card stays hidden; inference view unaffected */ }
    }

    if (document.readyState === "loading")
        document.addEventListener("DOMContentLoaded", init);
    else
        init();
})();
