// personal-tools.mjs — the tools available to Spencer's private assistant:
// public web search, public page fetch (SSRF-guarded), a local code sandbox,
// and the same live lab stats feed the public site uses.
//
// All network access happens here, in the proxy process. The code sandbox has
// no sockets at all.

import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { runSandboxed } from "./sandbox.mjs";

const USER_AGENT = "SpencerHeywoodPersonalAssistant/1.0 (+https://spencerheywood.com)";
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 12000;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 20000;

const PRIVATE_HOST_SUFFIXES = [
    ".localhost",
    ".local",
    ".internal",
    ".home",
    ".lan",
    ".corp",
    ".intranet",
    ".private",
    ".test",
    ".invalid",
    ".example"
];

function isPublicIPv4(address) {
    const parts = address.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
        return false;
    }
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
}

function isPublicIPv6(address) {
    const lower = address.toLowerCase().replace(/%.*$/, "");
    if (lower === "::" || lower === "::1") return false;
    if (lower.startsWith("::ffff:")) return isPublicIPv4(lower.slice(7));
    if (lower.startsWith("fc") || lower.startsWith("fd")) return false;
    if (/^fe[89ab]/.test(lower)) return false;
    if (lower.startsWith("ff")) return false;
    if (lower.startsWith("2001:db8")) return false;
    if (lower.startsWith("2002")) return false;
    if (lower.startsWith("64:ff9b")) return false;
    if (lower.startsWith("2001:0")) return false; // Teredo
    const first = parseInt(lower.split(":")[0], 16);
    return Number.isInteger(first) && first >= 0x2000 && first <= 0x3fff;
}

async function resolvePublicHost(hostname) {
    const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
    if (!host) throw new Error("URL has no hostname");
    if (host === "localhost" || PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
        throw new Error("Private or local hostnames are not allowed");
    }
    if (host === "metadata.google.internal") {
        throw new Error("Private or local hostnames are not allowed");
    }

    const literal = net.isIP(host);
    if (literal) {
        const ok = literal === 4 ? isPublicIPv4(host) : isPublicIPv6(host);
        if (!ok) throw new Error("Private or reserved IP addresses are not allowed");
        return [{ address: host, family: literal }];
    }

    const addresses = await dns.lookup(host, { all: true, verbatim: true });
    if (!addresses.length) throw new Error("Hostname did not resolve");
    for (const entry of addresses) {
        const ok = entry.family === 4 ? isPublicIPv4(entry.address) : isPublicIPv6(entry.address);
        if (!ok) throw new Error("Hostname resolves to a private or reserved address");
    }
    return addresses;
}

function decodeEntities(text) {
    const named = {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: "\"",
        apos: "'",
        nbsp: " ",
        ndash: "–",
        mdash: "—",
        hellip: "…",
        rsquo: "’",
        lsquo: "‘",
        rdquo: "”",
        ldquo: "“"
    };
    return String(text || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
        const lower = entity.toLowerCase();
        if (lower.startsWith("#x")) {
            const code = parseInt(lower.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (lower.startsWith("#")) {
            const code = parseInt(lower.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return named[lower] ?? match;
    });
}

export function stripHtml(html) {
    let text = String(html || "");
    text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
    text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
    text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ");
    text = text.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ");
    text = text.replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, " ");
    text = text.replace(/<!--[\s\S]*?-->/g, " ");
    text = text.replace(/<(?:br|hr)\b[^>]*>/gi, "\n");
    text = text.replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|blockquote)\s*>/gi, "\n");
    text = text.replace(/<[^>]+>/g, " ");
    text = decodeEntities(text);
    text = text.replace(/[ \t\f\v]+/g, " ");
    text = text.replace(/\n\s*\n+/g, "\n\n");
    return text.trim();
}

function extractTitle(html) {
    const match = String(html || "").match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    return match ? stripHtml(match[1]).slice(0, 300) : "";
}

function requestText(url, { signal, timeoutMs, maxBytes }) {
    return new Promise(async (resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            reject(new Error("Invalid URL"));
            return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            reject(new Error("Only http:// and https:// URLs are allowed"));
            return;
        }
        if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
            reject(new Error("Only ports 80 and 443 are allowed"));
            return;
        }

        let addresses;
        try {
            addresses = await resolvePublicHost(parsed.hostname);
        } catch (error) {
            reject(error);
            return;
        }

        if (signal && signal.aborted) {
            reject(new Error("Request cancelled"));
            return;
        }

        const library = parsed.protocol === "https:" ? https : http;
        const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
        const pinned = addresses[0];

        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            fn(value);
        };

        const request = library.request({
            protocol: parsed.protocol,
            hostname,
            port: parsed.port || undefined,
            path: `${parsed.pathname}${parsed.search}`,
            method: "GET",
            headers: {
                "User-Agent": USER_AGENT,
                "Accept": "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
                "Accept-Language": "en-US,en;q=0.9",
                "Accept-Encoding": "identity"
            },
            lookup: (host, options, callback) => {
                if (options && typeof options === "object" && options.all) {
                    callback(null, addresses);
                } else {
                    callback(null, pinned.address, pinned.family);
                }
            }
        }, (response) => {
            const status = Number(response.statusCode) || 0;
            const location = response.headers.location;
            if (status >= 300 && status < 400 && location) {
                response.resume();
                finish(resolve, { redirect: new URL(location, url).toString(), status });
                return;
            }

            const contentType = String(response.headers["content-type"] || "").toLowerCase();
            const textLike = !contentType
                || contentType.startsWith("text/")
                || contentType.includes("json")
                || contentType.includes("xml")
                || contentType.includes("xhtml");
            if (!textLike) {
                response.resume();
                finish(reject, new Error(`Unsupported content type: ${contentType}`));
                return;
            }

            let total = 0;
            const chunks = [];
            response.on("data", (chunk) => {
                total += chunk.length;
                if (total > maxBytes) {
                    response.destroy(new Error("Response is too large"));
                    return;
                }
                chunks.push(chunk);
            });
            response.on("end", () => {
                finish(resolve, {
                    status,
                    url,
                    contentType,
                    body: Buffer.concat(chunks).toString("utf8")
                });
            });
            response.on("error", (error) => finish(reject, error));
        });

        request.setTimeout(timeoutMs, () => request.destroy(new Error("Request timed out")));
        request.on("error", (error) => finish(reject, error));
        if (signal) {
            const onAbort = () => request.destroy(new Error("Request cancelled"));
            signal.addEventListener("abort", onAbort, { once: true });
            request.on("close", () => signal.removeEventListener("abort", onAbort));
        }
        request.end();
    });
}

async function safeFetchText(url, { signal, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = MAX_PAGE_BYTES } = {}) {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const result = await requestText(current, { signal, timeoutMs, maxBytes });
        if (result.redirect) {
            current = result.redirect;
            continue;
        }
        if (result.status >= 400) {
            throw new Error(`HTTP ${result.status} from ${current}`);
        }
        return result;
    }
    throw new Error("Too many redirects");
}

function decodeDuckDuckGoUrl(href) {
    try {
        const parsed = new URL(href, "https://duckduckgo.com");
        if (/(^|\.)duckduckgo\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith("/l/")) {
            const target = parsed.searchParams.get("uddg");
            if (target) return decodeURIComponent(target);
        }
        if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
    } catch {
        // fall through
    }
    return "";
}

function decodeBingUrl(href) {
    try {
        const parsed = new URL(decodeEntities(href), "https://www.bing.com");
        if (/(^|\.)bing\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith("/ck/a")) {
            const encoded = parsed.searchParams.get("u") || "";
            // Bing wraps the target as a1<base64>. The prefix is not part of
            // the payload.
            if (encoded.startsWith("a1")) {
                const decoded = Buffer.from(encoded.slice(2), "base64").toString("utf8");
                if (/^https?:\/\//i.test(decoded)) return decoded;
            }
        }
        if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
    } catch {
        // fall through
    }
    return "";
}

async function bingSearch(query, maxResults, signal) {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${maxResults}&setlang=en`;
    const page = await safeFetchText(url, { signal, maxBytes: MAX_PAGE_BYTES });
    const chunks = page.body.split(/<li[^>]+class="b_algo"/i).slice(1);
    const results = [];

    for (const chunk of chunks) {
        if (results.length >= maxResults) break;
        const anchor = chunk.match(/<h2[^>]*>\s*<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!anchor) continue;
        const href = decodeBingUrl(anchor[1]);
        if (!href) continue;
        const title = stripHtml(anchor[2]);
        if (!title) continue;

        let snippet = "";
        const afterTitle = chunk.slice(anchor.index + anchor[0].length);
        const snippetMatch = afterTitle.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
        if (snippetMatch) snippet = stripHtml(snippetMatch[1]).slice(0, 400);

        results.push({ title: title.slice(0, 200), url: href, snippet, source: "Bing" });
    }
    return results;
}

async function duckDuckGoSearch(query, maxResults, signal) {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const page = await safeFetchText(url, { signal, maxBytes: MAX_PAGE_BYTES });
    const chunks = page.body.split(/<div[^>]+class="[^"]*result\b/i).slice(1);
    const results = [];

    for (const chunk of chunks) {
        if (results.length >= maxResults) break;
        const anchor = chunk.match(/<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i)
            || chunk.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
        if (!anchor) continue;
        const hrefMatch = anchor[0].match(/href="([^"]+)"/i);
        if (!hrefMatch) continue;
        const href = decodeDuckDuckGoUrl(hrefMatch[1]);
        if (!href) continue;
        const title = stripHtml(anchor[1]);
        if (!title) continue;
        const snippetMatch = chunk.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i);
        const snippet = snippetMatch ? stripHtml(snippetMatch[1]).slice(0, 400) : "";
        results.push({ title: title.slice(0, 200), url: href, snippet, source: "DuckDuckGo" });
    }
    return results;
}

async function wikipediaSearch(query, maxResults, signal) {
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=${maxResults}&utf8=1`;
    const page = await safeFetchText(url, { signal, maxBytes: MAX_PAGE_BYTES });
    const data = JSON.parse(page.body);
    const rows = data && data.query && Array.isArray(data.query.search) ? data.query.search : [];
    return rows.slice(0, maxResults).map((row) => ({
        title: String(row.title || "").slice(0, 200),
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(row.title || "").replace(/ /g, "_"))}`,
        snippet: stripHtml(row.snippet || "").slice(0, 400),
        source: "Wikipedia"
    }));
}

function mergeResults(primary, secondary, limit) {
    const merged = [];
    const seenUrls = new Set();
    const seenTitles = new Set();
    for (const result of [...primary, ...secondary]) {
        if (!result || !result.url || !result.title) continue;
        const urlKey = result.url.replace(/[#?].*$/, "").toLowerCase();
        const titleKey = result.title.toLowerCase().replace(/\s+/g, " ").trim();
        if (seenUrls.has(urlKey) || seenTitles.has(titleKey)) continue;
        seenUrls.add(urlKey);
        seenTitles.add(titleKey);
        merged.push(result);
        if (merged.length >= limit) break;
    }
    return merged;
}

export async function searchWeb(query, maxResults = 4, signal) {
    const cleanQuery = String(query || "").trim().slice(0, 300);
    if (!cleanQuery) throw new Error("Search query is required");
    const limit = Math.max(1, Math.min(6, Number(maxResults) || 4));

    // Bing gives the broadest general-web coverage from this server; Wikipedia
    // fills in encyclopedia-style facts. Run them together so one slow or
    // blocked source does not cost a second round trip.
    const [bingResult, wikiResult] = await Promise.allSettled([
        bingSearch(cleanQuery, limit, signal),
        wikipediaSearch(cleanQuery, limit, signal)
    ]);

    let results = mergeResults(
        bingResult.status === "fulfilled" ? bingResult.value : [],
        wikiResult.status === "fulfilled" ? wikiResult.value : [],
        limit
    );

    if (!results.length) {
        // Last resort: DuckDuckGo's HTML endpoint (often bot-blocked, but it
        // works from some networks).
        try {
            results = await duckDuckGoSearch(cleanQuery, limit, signal);
        } catch {
            results = [];
        }
    }

    const sources = [...new Set(results.map((result) => result.source))];
    return {
        query: cleanQuery,
        source: sources.length ? sources.join(" + ") : "none",
        results
    };
}

export async function fetchPage(url, signal) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) throw new Error("URL is required");
    const page = await safeFetchText(cleanUrl, { signal, maxBytes: MAX_PAGE_BYTES });
    const text = stripHtml(page.body);
    return {
        url: page.url,
        title: extractTitle(page.body) || page.url,
        text: text.slice(0, MAX_TEXT_CHARS),
        truncated: text.length > MAX_TEXT_CHARS
    };
}

export async function getLabStats(statsUrl, signal) {
    const response = await fetch(statsUrl, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
}

export const PERSONAL_TOOLS = [
    {
        type: "function",
        function: {
            name: "web_search",
            description: "Search the public web. Use this for current events, facts, documentation, prices, or anything you are not sure about. Returns titles, URLs, and snippets.",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "The search query." },
                    max_results: { type: "integer", minimum: 1, maximum: 6, description: "How many results to return (default 4)." }
                },
                required: ["query"],
                additionalProperties: false
            }
        }
    },
    {
        type: "function",
        function: {
            name: "fetch_url",
            description: "Fetch a public web page and return its readable text. Use after web_search when a specific page needs to be read in detail.",
            parameters: {
                type: "object",
                properties: {
                    url: { type: "string", description: "An http:// or https:// URL." }
                },
                required: ["url"],
                additionalProperties: false
            }
        }
    },
    {
        type: "function",
        function: {
            name: "run_code",
            description: "Run a short Python or JavaScript snippet in a local sandbox with no internet access. Use it for calculations, data processing, or verifying code. The sandbox has a 15-second limit and cannot read private files.",
            parameters: {
                type: "object",
                properties: {
                    language: { type: "string", enum: ["python", "javascript"], description: "python or javascript." },
                    code: { type: "string", description: "The complete program to run. Print results to stdout." }
                },
                required: ["language", "code"],
                additionalProperties: false
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_lab_stats",
            description: "Fetch the live statistics for Spencer's self-hosted AI lab (tokens, throughput, power, cost, utilization, top models).",
            parameters: {
                type: "object",
                properties: {},
                additionalProperties: false
            }
        }
    }
];

function event(name, label, status, summary) {
    return { name, label, status, summary };
}

export async function executeTool(name, args, { signal, statsUrl }) {
    const input = args && typeof args === "object" ? args : {};

    if (name === "web_search") {
        const query = String(input.query || "").trim();
        const maxResults = Number(input.max_results) || 4;
        try {
            const data = await searchWeb(query, maxResults, signal);
            return {
                result: JSON.stringify(data),
                event: event(name, `Searched the web for “${query.slice(0, 80)}”`, "ok",
                    data.results.length ? `${data.results.length} result${data.results.length === 1 ? "" : "s"} · ${data.source}` : "No results")
            };
        } catch (error) {
            return {
                result: `Web search failed: ${error.message}`,
                event: event(name, `Web search failed for “${query.slice(0, 80)}”`, "error", error.message)
            };
        }
    }

    if (name === "fetch_url") {
        const url = String(input.url || "").trim();
        let host = url;
        try { host = new URL(url).hostname; } catch { /* keep raw */ }
        try {
            const data = await fetchPage(url, signal);
            return {
                result: JSON.stringify(data),
                event: event(name, `Read ${host}`, "ok", `${data.text.length.toLocaleString("en-US")} characters`)
            };
        } catch (error) {
            return {
                result: `Page fetch failed: ${error.message}`,
                event: event(name, `Could not read ${host}`, "error", error.message)
            };
        }
    }

    if (name === "run_code") {
        const language = String(input.language || "").toLowerCase();
        const code = String(input.code || "");
        try {
            const data = await runSandboxed({ language, code, timeoutMs: 15000 });
            const status = data.exitCode === 0 && !data.timedOut ? "ok" : "error";
            const summary = data.timedOut
                ? "Timed out after 15s"
                : `Exit ${data.exitCode ?? "?"}${data.signal ? ` · ${data.signal}` : ""}`;
            return {
                result: JSON.stringify(data),
                event: event(name, `Ran ${language === "python" ? "Python" : "JavaScript"} in the sandbox`, status, summary)
            };
        } catch (error) {
            return {
                result: `Code execution failed: ${error.message}`,
                event: event(name, "Code sandbox failed", "error", error.message)
            };
        }
    }

    if (name === "get_lab_stats") {
        try {
            const data = await getLabStats(statsUrl, signal);
            return {
                result: JSON.stringify(data),
                event: event(name, "Checked the live lab stats", "ok", "Stats fetched")
            };
        } catch (error) {
            return {
                result: `Lab stats failed: ${error.message}`,
                event: event(name, "Could not fetch lab stats", "error", error.message)
            };
        }
    }

    return {
        result: `Unknown tool: ${name}`,
        event: event(name, `Unknown tool: ${name}`, "error", "Unknown tool")
    };
}
