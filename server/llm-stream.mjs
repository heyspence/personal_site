// llm-stream.mjs — shared OpenAI-style *streaming* chat-completion client.
//
// The lab-chat widget speaks plain (non-streaming) JSON, but reporting a real
// time-to-first-token and decode throughput needs the engine's SSE stream.
// Both the public proxy (chat-proxy.mjs) and the personal assistant
// (personal-assistant.mjs) ask the gateway for `stream: true` here and
// aggregate the deltas back into the exact JSON shape a non-streaming caller
// expects — plus a `perf` block measured at this layer:
//
//   ttft_ms         request issued -> first generated delta (content or
//                   reasoning; the engine's own time-to-first-token)
//   generation_ms   first delta -> last delta (the decode window)
//   decode_tok_s    usage.completion_tokens / generation_ms, rounded
//   output_tokens   usage.completion_tokens when the engine reported it
//
// Non-SSE upstream responses (errors, proxies that ignore stream) fall back
// to parsed JSON with perf = null rather than throwing.

const SSE_DONE = "[DONE]";

function parseDeltaChunk(line) {
    // "data: {...}" — the gateway emits one JSON object per data line.
    if (!line.startsWith("data:")) return null;
    const payload = line.slice(5).trim();
    if (!payload || payload === SSE_DONE) return null;
    try {
        return JSON.parse(payload);
    } catch {
        return null;  // keep-alive comments / partial frames are skipped
    }
}

export async function streamChatCompletion({ llmUrl, apiKey, payload, signal }) {
    const startedAt = Date.now();
    const requestPayload = {
        ...payload,
        stream: true,
        stream_options: { ...(payload.stream_options || {}), include_usage: true }
    };

    const response = await fetch(llmUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify(requestPayload),
        signal
    });

    if (!response.ok) {
        const text = await response.text().then((b) => b.slice(0, 300)).catch(() => "");
        const error = new Error(`HTTP ${response.status}${text ? `: ${text}` : ""}`);
        error.status = response.status;
        throw error;
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream")) {
        // Upstream ignored the stream flag: behave like a plain call.
        const data = await response.json();
        return { data, perf: null };
    }

    let content = "";
    let finishReason = null;
    let usage = null;
    let firstDeltaAt = null;
    let lastDeltaAt = null;
    // Tool-call fragments arrive per index; reassemble in first-seen order.
    const toolCalls = [];
    const toolByIndex = new Map();

    const decoder = new TextDecoder();
    let buffer = "";
    // Explicit reader loop: Node 18.18's Readable.fromWeb + async iteration
    // proved flaky for this caller (buffering + a core dump once), and the
    // web ReadableStream reader is fully deterministic about backpressure.
    const reader = response.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, "");
            buffer = buffer.slice(newline + 1);
            const parsed = parseDeltaChunk(line);
            if (!parsed) continue;
            if (parsed.usage) usage = parsed.usage;
            const choice = parsed.choices && parsed.choices[0];
            if (!choice) continue;
            const delta = choice.delta || {};
            // First-token / decode-window signal: any generated text chunk.
            // vLLM spells reasoning deltas `reasoning` on this stack (some
            // servers use `reasoning_content`); both count as generation.
            if (delta.content || delta.reasoning || delta.reasoning_content) {
                const now = Date.now();
                if (firstDeltaAt === null) firstDeltaAt = now;
                lastDeltaAt = now;
                if (delta.content) content += delta.content;
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const fragment of delta.tool_calls) {
                    const index = Number(fragment.index) || 0;
                    let entry = toolByIndex.get(index);
                    if (!entry) {
                        entry = {
                            index,
                            id: fragment.id || null,
                            type: fragment.type || "function",
                            function: { name: "", arguments: "" }
                        };
                        toolByIndex.set(index, entry);
                        toolCalls.push(entry);
                    }
                    if (fragment.id) entry.id = fragment.id;
                    if (fragment.function) {
                        if (fragment.function.name) entry.function.name += fragment.function.name;
                        if (fragment.function.arguments) entry.function.arguments += fragment.function.arguments;
                    }
                }
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
        }
    }

    const outputTokens = Number(usage && usage.completion_tokens) || 0;
    const generationMs = (firstDeltaAt !== null && lastDeltaAt !== null)
        ? lastDeltaAt - firstDeltaAt : 0;
    const perf = {
        ttft_ms: firstDeltaAt !== null ? firstDeltaAt - startedAt : null,
        generation_ms: generationMs > 0 ? generationMs : null,
        decode_tok_s: (generationMs > 0 && outputTokens > 0)
            ? Math.round((outputTokens / (generationMs / 1000)) * 10) / 10
            : null,
        output_tokens: outputTokens > 0 ? outputTokens : null
    };

    const message = { role: "assistant", content };
    if (toolCalls.length > 0) {
        message.tool_calls = toolCalls.map(({ index, id, type, function: fn }) => ({
            index, id, type, function: { name: fn.name, arguments: fn.arguments }
        }));
    }
    const data = {
        id: `chatcmpl-stream-${startedAt}`,
        object: "chat.completion",
        created: Math.floor(startedAt / 1000),
        model: requestPayload.model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
    };
    if (usage) data.usage = usage;
    return { data, perf };
}
