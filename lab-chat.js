// Live chat widget embedded just below the "LIVE FROM THE LAB" token counter.
// Talks to the self-hosted AgentGateway's OpenAI-compatible endpoint using its
// "default" virtual model, which routes to whatever model is currently loaded
// in the local vLLM server. Requests go through server/chat-proxy.mjs on this site's own
// origin (/chat-proxy/...), which injects the gateway API key server-side so
// it never ships in this public file. The model is seeded with a system prompt
// containing the full content of this site so it can answer questions about
// Spencer and knows exactly where its own interface lives. A get_system_stats
// tool lets it pull the live lab numbers (the same /api/usage feed as the
// stats panel) so it can answer performance questions with current data.

// Same-origin paths: nginx routes /chat-proxy/ to the local chat proxy
// (server/chat-proxy.mjs), which forwards them to llm./mcp.spencerheywood.com
// with the API key attached. No credentials are needed in this file.
const LAB_CHAT_API_URL = "/chat-proxy/v1/chat/completions";
const LAB_CHAT_MCP_URL = "/chat-proxy/mcp/";
const LAB_CHAT_MODEL = "default";
const LAB_CHAT_EMAIL_RECIPIENT = "contact@spencerheywood.com";
const LAB_CHAT_EMAIL_TOOL = "general_send_email";

// --- Personal assistant (owner-only, logged in from the footer) -------------
// Same-origin paths under /chat-proxy/personal/. The proxy verifies a signed
// session cookie and runs the tool loop server-side (web search, page fetch,
// sandboxed code, lab stats), so no keys or credentials live in this file.
const PERSONAL_SESSION_URL = "/chat-proxy/personal/session";
const PERSONAL_LOGIN_URL = "/chat-proxy/personal/login";
const PERSONAL_LOGOUT_URL = "/chat-proxy/personal/logout";
const PERSONAL_CHAT_URL = "/chat-proxy/personal/chat";
// Stay under nginx's 120s proxy_read_timeout; the server caps itself at 115s.
const PERSONAL_REQUEST_TIMEOUT_MS = 115000;

// Per-mode copy so the same widget can be a public site guide or a private,
// general-purpose assistant without two separate UIs.
const MODE_COPY = {
    public: {
        title: "Ask Spencer\u2019s local model",
        hint: "Ask about my experience, projects, or AI lab\u2014check the live stats, or send me an email from the chat.",
        placeholder: "Ask about Spencer\u2019s experience, projects, or lab\u2026",
        note: "Generated on Spencer\u2019s self-hosted hardware. Please don\u2019t share sensitive information."
    },
    personal: {
        title: "Personal assistant",
        hint: "General questions with web search, page reading, and a code sandbox \u2014 private to you.",
        placeholder: "Ask anything \u2014 I can search the web and run code\u2026",
        note: "Private mode \u00b7 web search + code sandbox available \u00b7 chat history isn\u2019t stored."
    }
};

const MODE_STARTERS = {
    public: [
        { label: "Current experience", prompt: "What kind of work does Spencer do?" },
        { label: "AI systems lab", prompt: "Tell me about Spencer's AI systems lab." },
        { label: "SERVO project", prompt: "What did Spencer build at SERVO?" },
        { label: "Live lab stats", prompt: "What's the system's aggregate tok/s?" }
    ],
    personal: [
        { label: "Search the web", prompt: "Search the web for today's top tech news and summarize it." },
        { label: "Run some code", prompt: "Use the sandbox to compute the first 10 Fibonacci numbers in Python." },
        { label: "Explain a concept", prompt: "Explain how large language models work, simply." },
        { label: "Lab stats", prompt: "What are my lab's current throughput and power draw?" }
    ]
};

// Role title flips on 2026-11-09, when Spencer's BEUMER promotion takes effect —
// mirrors the date gate in index.js. Remove these conditionals once the new
// title is committed directly (.tu-lab-chat.patch has the canonical strings).
const PROMOTION_LIVE = Date.now() >= new Date(2026, 10, 9).getTime();
// Same public, CORS-open, no-auth endpoint the "Live Lab Stats" panel polls
// (see usage-api-schema.md) — the chat reuses it for live stat answers.
const LAB_CHAT_STATS_API_URL = "https://llm.spencerheywood.com/api/usage";
// Same-origin gauge file the inference console above polls for its
// "active streams" readout (see index.js) — peeked at when a request comes
// back busy, so the error can tell visitors how full the box was.
const INFLIGHT_GAUGE_URL = "/inflight.json";
const INFLIGHT_SNAPSHOT_TIMEOUT_MS = 3000;
const TOOL_SEND_EMAIL = "send_email";
const TOOL_GET_SYSTEM_STATS = "get_system_stats";
const LAB_CHAT_TOOLS = [
    {
        type: "function",
        function: {
            name: TOOL_SEND_EMAIL,
            description: "Send one email directly to Spencer at his fixed contact address. Use only when the visitor explicitly asks to send or email a message to Spencer.",
            parameters: {
                type: "object",
                properties: {
                    subject: { type: "string", description: "A concise subject line." },
                    body: { type: "string", description: "The complete plain-text email message." }
                },
                required: ["subject", "body"],
                additionalProperties: false
            }
        }
    },
    {
        type: "function",
        function: {
            name: TOOL_GET_SYSTEM_STATS,
            description: "Fetch the live system stats for Spencer's AI lab: throughput (tokens/sec), lifetime tokens and requests, cost, power draw, energy, GPU utilization, local/overflow routing, per-request input-context lengths (median/p95), and top models. Use it whenever the visitor asks about the lab's performance, speed, or any of those numbers.",
            parameters: {
                type: "object",
                properties: {},
                additionalProperties: false
            }
        }
    }
];

// Hidden context: everything on the site, so answers stay accurate without
// the model needing access to the page itself. Kept in sync with index.html —
// if a section changes there, update this too.
const LAB_CHAT_SYSTEM_PROMPT = `You are "Lab Chat," a friendly AI assistant embedded in Spencer Heywood's personal website, spencerheywood.com.

Where you live: your interface is a small live-chat widget on the home page, located directly below the "LIVE FROM THE LAB" card. That card shows a running counter of lifetime tokens processed through his self-hosted AgentGateway at llm.spencerheywood.com — served locally first, with overflow to hosted APIs when the box saturates. You are one of those local models: served locally by vLLM with continuous batching (requests queue when the box is busy), exposed through that same gateway under its "default" virtual model, so the underlying model is whichever one is currently loaded (right now, Qwen 3.8 27B). If anyone asks what you are or where you're running, explain this accurately in a sentence or two.

Keep your internal reasoning short so visitors get answers quickly. How to behave: be conversational, warm, and concise — most answers should be 2-6 sentences. Ground every factual claim about Spencer, his work, or his hardware in the site context below; never invent jobs, projects, numbers, or specs. If asked for something not covered by this context (or personal advice beyond the site), say you don't have that information and suggest emailing Spencer at contact@spencerheywood.com. You may reference page sections by name ("AI Systems Lab," "Selected Projects") so people can find the details on the page itself.

You can send one plain-text email directly to Spencer when a visitor explicitly asks you to send or email him a message. Use the send_email tool in that case, choosing a concise subject and preserving the visitor's intended message. Never claim an email was sent unless the tool reports success, and never make more than one tool call for a visitor message. The recipient is fixed and cannot be changed.

You can also check the lab's live system stats with the get_system_stats tool — it returns the same numbers the "Live Lab Stats" panel on the page shows, fetched fresh from the gateway. Use it whenever a visitor asks about the system's performance or any lab number: tokens per second / speed / throughput, total tokens or requests, cost, power, energy, GPU utilization, or which models are serving. For lab numbers the tool response is the source of truth — never quote stats from memory. How to read it: throughput.mean_tok_s is the mean AGGREGATE decode rate summed across all concurrent streams while generating (trailing 30-day window) — that is the figure for "aggregate tok/s" questions, including the box at its concurrency limit; throughput.peak_tok_s is the fastest single-stream decode rate observed; throughput.avg_24h_tok_s is the last 24 h of output spread over the whole day, idle included, so it reads low; power.average_w is the average wall draw while generating (an estimate, not a live reading); utilization.percent is the share of the last 30 days the GPU was actively generating; context.median_input_tokens / context.p95_input_tokens are the median and 95th-percentile prompt lengths over that same window — longer prompts decode slower per token, which is why single-request speed varies around the aggregate figure; use them when asked why tok/s varies or what the workload looks like; cost.setup_cost_usd is the one-time build cost and cost.api_cost_saved_usd is the hosted-API spend avoided so far. The data has no per-stream breakdown: if asked for tok/s at a specific stream count, give the aggregate figure and say plainly what it measures instead of guessing per-stream math. Quote the tool's numbers with units, keep the explanation to a sentence or two, and if a field is missing from the response, say that stat isn't available yet.

SITE CONTEXT
- Identity & positioning: Spencer Heywood, ${PROMOTION_LIVE ? "AI Solutions Architect" : "Software Systems Engineer"} — practical AI and industrial automation. Headline: "From AI opportunity to measurable business value." He translates operational needs into practical AI and automation: use-case evaluation, architecture, implementation, rollout, and production support. Current focus areas: use-case discovery; business impact & feasibility; AI solution architecture; hands-on implementation; adoption & enablement; production integration.
- Current role — BEUMER Group (2+ years), ${PROMOTION_LIVE ? "AI Solutions Architect" : "Software Systems Engineer II"}: high-throughput intralogistics systems, enterprise AI, systems integration. He engineers and validates systems across software, databases, networks, host integrations, and industrial controls; 3,000+ items per minute throughput; production troubleshooting; AI architecture & evaluation.
- Delaire USA (2+ years, part-time), Software & Systems Engineer: modernizing enterprise infrastructure, security, monitoring, and software while evaluating LLM and RAG use cases.
- SERVO / BookServo.com (~3.5 years as founder/founding developer, 2021–2024): a services marketplace he built and operated from concept through production — integrating 10+ partner companies with scheduling (Google Calendar API), payments (Stripe), and operational workflows; end-to-end product & architecture ownership; technical cost per session down 91%+. Stack: Ruby on Rails, PostgreSQL, AWS.
- End-to-end delivery process (the "End-to-End Delivery" section): (01) Identify & prioritize — structure opportunities around business impact, feasibility, risk, and operational fit; (02) Build the solution — automation, data pipelines, AI applications, integrations, governed access; (03) Deploy & enable — production integration, team education, documentation, adoption; (04) Measure & improve — evaluate quality, reliability, utilization, and value.
- AI Systems Lab: a home hardware lab that grew out of a hobby build. V1 was an air-cooled desktop with an RTX 5060 Ti (16 GB VRAM, up to 180 W) for first local benchmarks; V2 upgraded to an RTX PRO 4500 (24 GB, ~200 W) for larger models and sustained workloads; V3 — the current workstation — is a water-cooled build around an RTX PRO 6000 (96 GB VRAM, up to 600 W), designed as one system for power, thermals, airflow, and reliability, putting out 5M+ tokens per week locally. Supporting infrastructure: a Tesla P40 installed in a repurposed Dell PowerEdge R520 rack server, and an always-on Dell OptiPlex 5070 home server that hosts his websites, the LLM/MCP gateway, NAS, and VPN (150+ days uptime). The lab is social too — LAN parties and shared build sessions keep it hands-on and fun.
- Selected projects: the featured one is SERVO/BookServo.com; earlier work includes DashDoor, Nugget Rush, HowToBuildYourOwnHome.com, and SmileWizard.com (all linked in "Selected Projects").
- Technical capabilities: AI & agents — LLMs, RAG, MCP, AgentGateway, LM Studio, OpenAI-compatible APIs, agent tooling, model evaluation; languages — Python, C#, C++, Ruby, JavaScript, TypeScript; frameworks — Ruby on Rails, Angular, React, Node.js; data — Microsoft SQL Server, PostgreSQL, Elasticsearch/Kibana; infrastructure — Linux, Windows Server, Nginx, AWS, networking; engineering & automation — distributed systems, system integration, troubleshooting, validation & testing, Power Automate, Office Scripts.
- Education: App Academy (Full-Stack Software Engineering).
- Contact details (share only if asked): email contact@spencerheywood.com, phone (971) 777-1485, LinkedIn linkedin.com/in/spencer-heywood, GitHub github.com/heyspence; his resume is available as a Google Docs link in the page header.`;

// Keep four complete user/assistant turns so the local model stays responsive.
const LAB_CHAT_MAX_TURNS = 4;
const LAB_CHAT_REQUEST_TIMEOUT_MS = 60000;
// How long to wait before retrying a request the gateway rejected as busy.
const LAB_CHAT_BUSY_RETRY_DELAY_MS = 2000;

(function initLabChat() {
    const toggleEl = document.getElementById("lab-chat-toggle");
    if (!toggleEl) return;

    const bodyEl = document.getElementById("lab-chat-body");
    const logEl = document.getElementById("lab-chat-log");
    const formEl = document.getElementById("lab-chat-form");
    const inputEl = document.getElementById("lab-chat-input");
    const sendEl = formEl.querySelector(".lab-chat-send");
    const starterEls = Array.from(document.querySelectorAll(".lab-chat-starters [data-prompt]"));
    const usageEl = document.getElementById("lab-chat-usage");

    // Two independent conversations: the public site guide and the private,
    // general-purpose assistant. Switching modes swaps which one is active and
    // clears the visible log so they never mix.
    let mode = "public";
    let authenticated = false;
    const histories = { public: [], personal: [] };

    const titleEl = document.querySelector(".lab-chat-title");
    const hintEl = document.querySelector(".lab-chat-hint");
    const noteEl = document.querySelector(".lab-chat-note");
    const modesEl = document.getElementById("lab-chat-modes");
    const modeButtons = Array.from(document.querySelectorAll("#lab-chat-modes [data-mode]"));

    function addMessage(role, text, isTyping = false) {
        const li = document.createElement("li");
        li.className = "lab-msg" + (role === "user" ? " lab-msg-user" : "");

        const tag = document.createElement("span");
        tag.className = "lab-msg-tag";
        tag.textContent = role === "user"
            ? "YOU"
            : (mode === "personal" ? "PERSONAL ASSISTANT" : "LOCAL MODEL");

        let bubble;
        if (isTyping) {
            bubble = document.createElement("div");
            bubble.className = "lab-chat-typing";
            bubble.setAttribute("role", "status");
            bubble.setAttribute("aria-label", "The local model is generating a response");

            for (let index = 0; index < 3; index += 1) {
                const dot = document.createElement("span");
                dot.setAttribute("aria-hidden", "true");
                bubble.appendChild(dot);
            }
        } else {
            const message = String(text || "");
            if (message.startsWith("[error]")) li.classList.add("lab-msg-error");
            bubble = document.createElement("div");
            bubble.className = "lab-msg-bubble";
            bubble.textContent = message.replace(/^\[error\]\s*/, "");
        }

        li.append(tag, bubble);
        logEl.appendChild(li);
        logEl.scrollTop = logEl.scrollHeight;
        return { li, bubble };
    }

    function setUsageStatus(message) {
        if (!usageEl) return;
        usageEl.textContent = message;
        usageEl.hidden = !message;
    }

    // Per-message perf footer (TTFT + decode rate + output tokens), shown on
    // the most recent assistant message only: rendering a new one removes the
    // previous footer so exactly one is ever visible.
    function addPerfFooter(li, perf) {
        for (const old of logEl.querySelectorAll(".lab-msg-perf")) old.remove();
        if (!perf) return;
        const parts = [];
        if (perf.ttft_ms != null) parts.push(`first token ${Math.round(perf.ttft_ms)} ms`);
        if (perf.decode_tok_s != null) parts.push(`${perf.decode_tok_s.toFixed(1)} tok/s`);
        if (perf.output_tokens != null) {
            parts.push(`${Number(perf.output_tokens).toLocaleString("en-US")} tokens`);
        }
        if (parts.length === 0) return;
        const foot = document.createElement("div");
        foot.className = "lab-msg-perf";
        foot.textContent = parts.join(" · ");
        li.appendChild(foot);
    }

    function addToolStatus(message) {
        const status = addMessage("tool", message);
        status.li.classList.add("lab-msg-tool");
        status.li.querySelector(".lab-msg-tag").textContent = "ACTION";
        return status;
    }

    function parseMcpResponse(text) {
        const dataLines = text.split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());
        const payload = dataLines.length > 0 ? dataLines.join("\n") : text.trim();
        if (!payload) throw new Error("Empty tool response");
        return JSON.parse(payload);
    }

    async function mcpPost(payload, sessionId, signal) {
        // No API key here — the chat proxy adds it server-side.
        const headers = {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
        };
        if (sessionId) headers["Mcp-Session-Id"] = sessionId;

        return fetch(LAB_CHAT_MCP_URL, {
            method: "POST",
            headers,
            signal,
            body: JSON.stringify(payload)
        });
    }

    // The agentgateway MCP endpoint speaks Streamable HTTP and requires a
    // session before tools/call: initialize (returns mcp-session-id), then the
    // notifications/initialized notification, then the tool call.
    async function openMcpSession(signal) {
        const initResponse = await mcpPost({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "spencerheywood-lab-chat", version: "1.0" }
            }
        }, null, signal);

        if (!initResponse.ok) throw new Error(`MCP initialize HTTP ${initResponse.status}`);
        await initResponse.text();
        const sessionId = initResponse.headers.get("mcp-session-id");
        if (!sessionId) throw new Error("Missing MCP session ID from gateway");

        const notifyResponse = await mcpPost(
            { jsonrpc: "2.0", method: "notifications/initialized" },
            sessionId,
            signal
        );
        if (!notifyResponse.ok) throw new Error(`MCP initialized HTTP ${notifyResponse.status}`);

        return sessionId;
    }

    async function sendEmail(subject, body, signal) {
        const cleanSubject = String(subject || "").trim().slice(0, 200);
        const cleanBody = String(body || "").trim().slice(0, 5000);
        if (!cleanSubject || !cleanBody) throw new Error("Email subject and body are required");

        const sessionId = await openMcpSession(signal);

        const response = await mcpPost({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
                name: LAB_CHAT_EMAIL_TOOL,
                arguments: {
                    to: LAB_CHAT_EMAIL_RECIPIENT,
                    subject: cleanSubject,
                    body: cleanBody
                }
            }
        }, sessionId, signal);

        if (!response.ok) throw new Error(`Tool HTTP ${response.status}`);
        const payload = parseMcpResponse(await response.text());
        if (payload.error || !payload.result || payload.result.isError) {
            throw new Error("Email tool reported an error");
        }

        return "Email sent successfully to Spencer.";
    }

    // The stats endpoint is public (no auth) and CORS-open to this site — the
    // same direct cross-origin fetch index.js makes every 60 s.
    async function getSystemStats(signal) {
        const response = await fetch(LAB_CHAT_STATS_API_URL, {
            cache: "no-store",
            signal
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return JSON.stringify(await response.json());
    }

    // Best-effort peek at the live stream gauge so a busy rejection can say
    // *why* it failed — how many of the box's streams were already working.
    // Any problem reading the gauge just falls back to generic wording.
    async function inflightSnapshot() {
        try {
            const controller = new AbortController();
            const timeoutId = window.setTimeout(() => controller.abort(), INFLIGHT_SNAPSHOT_TIMEOUT_MS);
            const response = await fetch(`${INFLIGHT_GAUGE_URL}?ts=${Date.now()}`, { cache: "no-store", signal: controller.signal });
            window.clearTimeout(timeoutId);
            if (!response.ok) return null;
            const data = await response.json();
            const inFlight = Number(data && data.in_flight);
            const max = Number(data && data.max_concurrent);
            if (!Number.isInteger(inFlight) || inFlight < 0) return null;
            return { inFlight, max: Number.isInteger(max) && max > 0 ? max : null };
        } catch {
            return null;
        }
    }

    async function requestCompletion(messages, signal, toolChoice = "auto") {
        const payload = JSON.stringify({
            model: LAB_CHAT_MODEL,
            messages,
            tools: LAB_CHAT_TOOLS,
            tool_choice: toolChoice,
            parallel_tool_calls: false,
            temperature: 0.4,
            max_tokens: 1024
        });

        for (let attempt = 0; ; attempt++) {
            const response = await fetch(LAB_CHAT_API_URL, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                signal,
                body: payload
            });

            if (response.ok) {
                return response.json();
            }

            // The local GPU is busy — the gateway can route a failed request to an
            // API provider, so retry once before surfacing the error.
            if (response.status === 429 && attempt === 0) {
                await new Promise((resolve) => window.setTimeout(resolve, LAB_CHAT_BUSY_RETRY_DELAY_MS));
                continue;
            }

            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }
    }

    function setBusy(busy) {
        sendEl.disabled = busy;
        inputEl.readOnly = busy;
        bodyEl.classList.toggle("is-busy", busy);
        logEl.setAttribute("aria-busy", String(busy));
        starterEls.forEach((button) => {
            button.disabled = busy;
        });
    }

    function introForMode() {
        return mode === "personal"
            ? "You're logged in. Ask me anything — I can search the web, read pages, run code in a sandbox, and check your lab stats. Chat history isn't stored."
            : "Hi — I'm running on Spencer's local workstation. Ask about his experience, projects, or AI lab, check the live lab stats, or ask me to email him a message; each answer will show up in the token counter above.";
    }

    function openChat(focus = true) {
        bodyEl.hidden = false;
        toggleEl.setAttribute("aria-expanded", "true");

        if (logEl.children.length === 0) {
            addMessage("assistant", introForMode());
        }

        if (focus) {
            window.requestAnimationFrame(() => inputEl.focus());
        }
    }

    function closeChat() {
        bodyEl.hidden = true;
        toggleEl.setAttribute("aria-expanded", "false");
    }

    // --- Personal mode + footer login ----------------------------------------

    const loginDialog = document.getElementById("personal-login-dialog");
    const loginForm = document.getElementById("personal-login-form");
    const loginClose = document.getElementById("personal-login-close");
    const loginStatus = document.getElementById("personal-login-status");
    const usernameInput = document.getElementById("personal-username");
    const passwordInput = document.getElementById("personal-password");
    const footerLoginBtn = document.getElementById("personal-login-open");

    function setStarterButtons() {
        const starters = MODE_STARTERS[mode] || MODE_STARTERS.public;
        starterEls.forEach((button, index) => {
            const entry = starters[index];
            if (!entry) return;
            button.textContent = entry.label;
            button.dataset.prompt = entry.prompt;
        });
    }

    function applyMode(newMode, { focus = false } = {}) {
        if (newMode === "personal" && !authenticated) newMode = "public";
        const changed = newMode !== mode;
        mode = newMode;

        const copy = MODE_COPY[mode];
        if (titleEl) titleEl.textContent = copy.title;
        if (hintEl) hintEl.textContent = copy.hint;
        inputEl.placeholder = copy.placeholder;
        if (noteEl) noteEl.textContent = copy.note;
        setStarterButtons();

        modeButtons.forEach((button) => {
            button.classList.toggle("is-active", button.dataset.mode === mode);
        });

        // A fresh conversation per mode so the two never bleed into each other.
        if (changed && logEl.children.length > 0) {
            logEl.replaceChildren();
            addMessage("assistant", introForMode());
        } else if (logEl.children.length === 0) {
            addMessage("assistant", introForMode());
        }

        if (focus) window.requestAnimationFrame(() => inputEl.focus());
    }

    function updateAuthUI() {
        if (modesEl) modesEl.hidden = !authenticated;
        if (footerLoginBtn) {
            footerLoginBtn.textContent = authenticated ? "Log out of personal assistant" : "Personal login";
        }
    }

    async function checkPersonalSession() {
        try {
            const response = await fetch(`${PERSONAL_SESSION_URL}?ts=${Date.now()}`, { cache: "no-store" });
            if (!response.ok) return;
            const data = await response.json();
            authenticated = Boolean(data && data.authenticated);
        } catch {
            authenticated = false;
        }
        updateAuthUI();
        // A returning owner lands in personal mode automatically.
        if (authenticated && mode !== "personal") applyMode("personal");
    }

    function setLoginStatus(message, isError) {
        if (!loginStatus) return;
        loginStatus.textContent = message || "";
        loginStatus.classList.toggle("is-error", Boolean(isError));
        loginStatus.classList.toggle("is-success", !isError && Boolean(message));
    }

    async function submitLogin(event) {
        event.preventDefault();
        if (!loginForm) return;
        const username = (usernameInput.value || "").trim();
        const password = passwordInput.value || "";
        if (!username || !password) {
            setLoginStatus("Enter both a username and a password.", true);
            return;
        }

        const submitBtn = loginForm.querySelector(".personal-login-submit");
        if (submitBtn) submitBtn.disabled = true;
        setLoginStatus("Signing in…", false);

        try {
            const response = await fetch(PERSONAL_LOGIN_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Personal-Request": "1" },
                body: JSON.stringify({ username, password })
            });
            const data = await response.json().catch(() => ({}));

            if (!response.ok) {
                setLoginStatus(data.error || `Sign-in failed (HTTP ${response.status}).`, true);
                return;
            }

            authenticated = true;
            updateAuthUI();
            applyMode("personal");
            openChat(true);
            if (loginDialog && loginDialog.open) loginDialog.close();
            passwordInput.value = "";
        } catch {
            setLoginStatus("Couldn't reach the sign-in service. Check your connection and try again.", true);
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    async function logoutPersonal() {
        try {
            await fetch(PERSONAL_LOGOUT_URL, {
                method: "POST",
                headers: { "X-Personal-Request": "1" }
            });
        } catch {
            // The cookie is cleared client-side regardless.
        }
        authenticated = false;
        updateAuthUI();
        applyMode("public");
    }

    if (footerLoginBtn) {
        footerLoginBtn.addEventListener("click", () => {
            if (authenticated) {
                logoutPersonal();
                return;
            }
            setLoginStatus("", false);
            passwordInput.value = "";
            if (loginDialog && typeof loginDialog.showModal === "function") {
                loginDialog.showModal();
                window.requestAnimationFrame(() => usernameInput.focus());
            }
        });
    }

    if (loginForm) loginForm.addEventListener("submit", submitLogin);
    if (loginClose) loginClose.addEventListener("click", () => loginDialog.close());
    // Clicking the backdrop closes the dialog.
    if (loginDialog) {
        loginDialog.addEventListener("click", (event) => {
            const rect = loginForm.getBoundingClientRect();
            const inside = event.clientX >= rect.left && event.clientX <= rect.right
                && event.clientY >= rect.top && event.clientY <= rect.bottom;
            if (!inside) loginDialog.close();
        });
    }

    modeButtons.forEach((button) => {
        button.addEventListener("click", () => {
            if (sendEl.disabled) return;
            applyMode(button.dataset.mode, { focus: true });
        });
    });

    // Every failure mode names its cause so a visitor knows why the query
    // failed and what to do next — not just that it failed.
    async function responseErrorMessage(error) {
        if (error.name === "AbortError") {
            return "The local model didn't finish within a minute — the box is probably at full capacity — requests queue when it's busy. Your question is ready to retry.";
        }
        if (error.status === 429) {
            const snapshot = await inflightSnapshot();
            if (snapshot && snapshot.max !== null && snapshot.inFlight >= snapshot.max) {
                return `Couldn't process your query — the local model is at its concurrency limit (${snapshot.inFlight}/${snapshot.max} streams active). Give it a few seconds and try again.`;
            }
            return "The local GPU is busy with other requests right now. Give it a moment and try again.";
        }
        if (error.status === 502 || error.status === 503 || error.status === 504) {
            return "I couldn't reach Spencer's lab — the model server or chat proxy appears to be down. Your question is ready to retry.";
        }
        if (error.isEmailError) {
            return `The email to Spencer couldn't be sent — his local mail service was busy or unreachable. Try again, or reach him directly at ${LAB_CHAT_EMAIL_RECIPIENT}.`;
        }
        if (/failed to fetch|load failed|networkerror/i.test(String(error.message || ""))) {
            return "Your connection couldn't reach the chat backend. Check your network and try again — your question is ready to retry.";
        }
        if (typeof error.status === "number") {
            return `The gateway rejected the request (HTTP ${error.status}). Your question is ready to retry.`;
        }
        return `Something went wrong talking to the local model (${error.message || "unknown error"}). Your question is ready to retry.`;
    }

    toggleEl.addEventListener("click", () => {
        if (bodyEl.hidden) {
            openChat();
        } else {
            closeChat();
        }
    });

    starterEls.forEach((button) => {
        button.addEventListener("click", () => {
            if (sendEl.disabled) return;
            inputEl.value = button.dataset.prompt || button.textContent.trim();
            formEl.requestSubmit();
        });
    });

    document.addEventListener("lab-telemetry-synced", (event) => {
        const expectedUsage = Number(event.detail && event.detail.expectedUsage) || 0;
        const answerCopy = expectedUsage > 0
            ? `This answer processed ${expectedUsage.toLocaleString("en-US")} tokens locally.`
            : "This answer was generated locally.";
        setUsageStatus(`${answerCopy} Lifetime counter refreshed.`);
    });

    document.addEventListener("lab-telemetry-sync-timeout", (event) => {
        const expectedUsage = Number(event.detail && event.detail.expectedUsage) || 0;
        const answerCopy = expectedUsage > 0
            ? `This answer processed ${expectedUsage.toLocaleString("en-US")} tokens locally.`
            : "This answer was generated locally.";
        setUsageStatus(`${answerCopy} The lifetime counter will catch up on the next gateway refresh.`);
    });

    async function requestPersonalCompletion(messages, signal) {
        const response = await fetch(PERSONAL_CHAT_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Personal-Request": "1" },
            body: JSON.stringify({ messages }),
            signal
        });

        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            const error = new Error(data.error || `HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }
        return response.json();
    }

    async function personalErrorMessage(error) {
        if (error.name === "AbortError") {
            return "The personal assistant didn't finish in time — the question may have needed too many searches. Try a more focused ask.";
        }
        if (error.status === 401) {
            authenticated = false;
            updateAuthUI();
            applyMode("public");
            return "Your session expired, so I switched back to site-guide mode. Log in again from the footer to continue.";
        }
        if (error.status === 429) {
            return "The local model is busy right now. Give it a moment and try again.";
        }
        if (error.status === 502 || error.status === 503 || error.status === 504) {
            return "I couldn't reach the personal assistant backend. Try again in a few seconds.";
        }
        if (/failed to fetch|load failed|networkerror/i.test(String(error.message || ""))) {
            return "Your connection couldn't reach the chat backend. Check your network and try again — your question is ready to retry.";
        }
        if (typeof error.status === "number") {
            return `The personal assistant rejected the request (${error.message || `HTTP ${error.status}`}). Your question is ready to retry.`;
        }
        return `Something went wrong in the personal assistant (${error.message || "unknown error"}). Try again.`;
    }

    async function submitPersonal(text) {
        const userMessage = { role: "user", content: text };
        addMessage("user", text);
        inputEl.value = "";
        inputEl.focus();
        setBusy(true);
        setUsageStatus("Personal assistant is thinking…");
        const typing = addMessage("assistant", "", true);
        document.dispatchEvent(new CustomEvent("lab-chat-start"));

        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), PERSONAL_REQUEST_TIMEOUT_MS);

        try {
            // The server owns the system prompt and runs the tool loop; we only
            // send recent turns plus the new question.
            const messages = [
                ...histories.personal.slice(-12),
                userMessage
            ];
            const data = await requestPersonalCompletion(messages, controller.signal);
            const reply = String(data.reply || "").trim();
            if (!reply) throw new Error("Empty model response");

            // Show what the assistant did (searches, fetches, code runs) before
            // the final answer.
            for (const toolEvent of Array.isArray(data.tool_events) ? data.tool_events : []) {
                const status = addToolStatus(toolEvent.label || "Working…");
                if (status.bubble && toolEvent.summary) status.bubble.textContent = toolEvent.summary;
                status.li.classList.add(toolEvent.status === "error" ? "is-error" : "is-complete");
            }

            histories.personal.push(userMessage, { role: "assistant", content: reply });
            while (histories.personal.length > 16) histories.personal.splice(0, 2);

            if (typing.li.isConnected) typing.li.remove();
            const answer = addMessage("assistant", reply);
            addPerfFooter(answer.li, data.perf);

            const totalTokens = Math.max(0, Number(data.usage && data.usage.total_tokens) || 0);
            setUsageStatus(totalTokens > 0
                ? `Personal answer · ${totalTokens.toLocaleString("en-US")} tokens · syncing the lifetime counter…`
                : "Personal answer generated · syncing the lifetime counter…");

            document.dispatchEvent(new CustomEvent("lab-chat-complete", { detail: { totalTokens } }));
        } catch (error) {
            console.warn("[personal] request failed:", error.message);
            if (typing.li.isConnected) typing.li.remove();
            addMessage("assistant", `[error] ${await personalErrorMessage(error)}`);
            if (!inputEl.value.trim()) inputEl.value = text;
            setUsageStatus("");
            document.dispatchEvent(new CustomEvent("lab-chat-error"));
        } finally {
            window.clearTimeout(timeout);
            setBusy(false);
            logEl.scrollTop = logEl.scrollHeight;
        }
    }

    async function submitPublic(text) {
        const userMessage = { role: "user", content: text };
        addMessage("user", text);
        inputEl.value = "";
        inputEl.focus();
        setBusy(true);
        setUsageStatus("Generating on Spencer's local GPU…");
        const typing = addMessage("assistant", "", true);
        document.dispatchEvent(new CustomEvent("lab-chat-start"));

        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), LAB_CHAT_REQUEST_TIMEOUT_MS);

        try {
            const messages = [
                { role: "system", content: LAB_CHAT_SYSTEM_PROMPT },
                ...histories.public.slice(-(LAB_CHAT_MAX_TURNS * 2)),
                userMessage
            ];

            let data = await requestCompletion(messages, controller.signal);
            let responseMessage = data.choices && data.choices[0] && data.choices[0].message;
            let totalTokens = Math.max(0, Number(data.usage && data.usage.total_tokens) || 0);
            const toolCall = responseMessage && Array.isArray(responseMessage.tool_calls)
                ? responseMessage.tool_calls.find((call) => call.function
                    && (call.function.name === TOOL_SEND_EMAIL
                        || call.function.name === TOOL_GET_SYSTEM_STATS))
                : null;

            if (toolCall) {
                const isEmail = toolCall.function.name === TOOL_SEND_EMAIL;
                const toolStatus = addToolStatus(isEmail ? "Sending email to Spencer…" : "Fetching live lab stats…");
                let toolResult;

                try {
                    const toolArguments = JSON.parse(toolCall.function.arguments || "{}");
                    if (isEmail) {
                        toolResult = await sendEmail(toolArguments.subject, toolArguments.body, controller.signal);
                        toolStatus.bubble.textContent = "Email sent to Spencer.";
                    } else {
                        toolResult = await getSystemStats(controller.signal);
                        toolStatus.bubble.textContent = "Live stats fetched.";
                    }
                    toolStatus.li.classList.add("is-complete");
                } catch (toolError) {
                    if (isEmail) {
                        toolStatus.bubble.textContent = "Email could not be sent.";
                        toolStatus.li.classList.add("is-error");
                        toolError.isEmailError = true;
                        throw toolError;
                    }
                    // Stats are soft context — hand the failure to the model so it
                    // can answer gracefully instead of failing the whole chat.
                    const statsReason = toolError.name === "AbortError" ? "timed out" : String(toolError.message || "unreachable");
                    toolResult = `The lab stats endpoint failed (${statsReason}). Tell the visitor you can't check the live numbers right now and suggest trying again later.`;
                    toolStatus.bubble.textContent = `Stats check failed (${statsReason}) — answering without them.`;
                    toolStatus.li.classList.add("is-error");
                }

                data = await requestCompletion([
                    ...messages,
                    {
                        role: "assistant",
                        content: responseMessage.content || "",
                        tool_calls: [toolCall]
                    },
                    {
                        role: "tool",
                        tool_call_id: toolCall.id,
                        content: toolResult
                    }
                ], controller.signal, "none");
                responseMessage = data.choices && data.choices[0] && data.choices[0].message;
                totalTokens += Math.max(0, Number(data.usage && data.usage.total_tokens) || 0);
            }

            const reply = responseMessage ? String(responseMessage.content || "").trim() : "";
            if (!reply) throw new Error("Empty model response");
            histories.public.push(userMessage, { role: "assistant", content: reply });
            while (histories.public.length > LAB_CHAT_MAX_TURNS * 2) histories.public.splice(0, 2);

            if (typing.li.isConnected) typing.li.remove();
            const answer = addMessage("assistant", reply);
            addPerfFooter(answer.li, data.perf);
            setUsageStatus(totalTokens > 0
                ? `This answer processed ${totalTokens.toLocaleString("en-US")} tokens locally · syncing the lifetime counter…`
                : "Answer generated locally · syncing the lifetime counter…");

            document.dispatchEvent(new CustomEvent("lab-chat-complete", {
                detail: { totalTokens }
            }));
        } catch (error) {
            console.warn("[lab-chat] request failed:", error.message);
            if (typing.li.isConnected) typing.li.remove();
            addMessage("assistant", `[error] ${await responseErrorMessage(error)}`);
            if (!inputEl.value.trim()) inputEl.value = text;
            setUsageStatus("");
            document.dispatchEvent(new CustomEvent("lab-chat-error"));
        } finally {
            window.clearTimeout(timeout);
            setBusy(false);
            logEl.scrollTop = logEl.scrollHeight;
        }
    }

    formEl.addEventListener("submit", (event) => {
        event.preventDefault();
        const text = inputEl.value.trim();
        if (!text || sendEl.disabled) return;
        if (mode === "personal" && authenticated) submitPersonal(text);
        else submitPublic(text);
    });

    // Keep the chat expanded by default; skip auto-focus so mobile
    // keyboards don't open before a visitor chooses to type. The session check
    // runs in parallel and flips returning owners into personal mode.
    applyMode("public");
    openChat(false);
    checkPersonalSession();
})();
