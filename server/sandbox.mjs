// sandbox.mjs — runs short Python/JavaScript snippets for the personal
// assistant inside the Landlock/seccomp wrapper in sandbox-exec.c.
//
// The wrapper is compiled on demand with the system C compiler (gcc). If it
// cannot be built, code execution is disabled rather than falling back to an
// unsandboxed child process.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(here, "sandbox-exec.c");
const BINARY = path.join(here, "sandbox-exec");
const MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const PYTHON_BIN = process.env.SANDBOX_PYTHON || "/usr/bin/python3";

let buildState = "unbuilt";
let buildError = null;

function buildSandbox() {
    if (buildState === "ready") return true;
    if (buildState === "failed") return false;

    try {
        const needsBuild = !existsSync(BINARY)
            || (existsSync(SOURCE) && statSync(SOURCE).mtimeMs > statSync(BINARY).mtimeMs);
        if (needsBuild) {
            const result = spawnSync("gcc", ["-O2", "-Wall", "-Wextra", "-o", BINARY, SOURCE], {
                cwd: here,
                encoding: "utf8",
                timeout: 30000
            });
            if (result.error || result.status !== 0) {
                buildState = "failed";
                buildError = result.error ? result.error.message : (result.stderr || "gcc failed");
                console.error("[sandbox] build failed:", buildError);
                return false;
            }
        }
        buildState = "ready";
        buildError = null;
        return true;
    } catch (error) {
        buildState = "failed";
        buildError = error.message;
        console.error("[sandbox] build failed:", buildError);
        return false;
    }
}

export function sandboxStatus() {
    const ready = buildSandbox();
    return { ready, error: ready ? null : buildError };
}

function truncate(text) {
    if (text.length <= MAX_OUTPUT_BYTES) return text;
    return `${text.slice(0, MAX_OUTPUT_BYTES)}\n… output truncated at ${MAX_OUTPUT_BYTES} bytes`;
}

function killGroup(child) {
    try {
        process.kill(-child.pid, "SIGKILL");
    } catch {
        try {
            child.kill("SIGKILL");
        } catch {
            // already gone
        }
    }
}

function runChild(command, args, workdir, timeoutMs) {
    return new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let outputLimitHit = false;

        const child = spawn(command, args, {
            cwd: workdir,
            detached: true,
            env: { PATH: "/usr/bin:/bin" },
            stdio: ["ignore", "pipe", "pipe"]
        });

        const collect = (target) => (chunk) => {
            const text = chunk.toString("utf8");
            if (target === "stdout") {
                if (stdout.length < MAX_OUTPUT_BYTES * 2) stdout += text;
            } else if (stderr.length < MAX_OUTPUT_BYTES * 2) {
                stderr += text;
            }
            if (stdout.length >= MAX_OUTPUT_BYTES * 2 || stderr.length >= MAX_OUTPUT_BYTES * 2) {
                outputLimitHit = true;
                killGroup(child);
            }
        };

        child.stdout.on("data", collect("stdout"));
        child.stderr.on("data", collect("stderr"));

        const timer = setTimeout(() => {
            timedOut = true;
            killGroup(child);
        }, timeoutMs);

        child.on("error", (error) => {
            clearTimeout(timer);
            resolve({
                exitCode: null,
                signal: null,
                stdout: truncate(stdout),
                stderr: truncate(`${stderr}\n${error.message}`.trim()),
                timedOut,
                outputLimitHit
            });
        });

        child.on("close", (code, signal) => {
            clearTimeout(timer);
            resolve({
                exitCode: code,
                signal,
                stdout: truncate(stdout),
                stderr: truncate(stderr),
                timedOut,
                outputLimitHit
            });
        });
    });
}

export async function runSandboxed({ language, code, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    if (!buildSandbox()) {
        throw new Error(`Code sandbox is unavailable (${buildError || "sandbox helper not built"})`);
    }

    const normalized = String(language || "").toLowerCase();
    if (normalized !== "python" && normalized !== "javascript" && normalized !== "node") {
        throw new Error("Unsupported language. Use 'python' or 'javascript'.");
    }
    if (typeof code !== "string" || !code.trim()) {
        throw new Error("Code is required.");
    }
    if (code.length > 20000) {
        throw new Error("Code is too long (max 20,000 characters).");
    }

    const isPython = normalized === "python";
    const extension = isPython ? "py" : "js";
    const workdir = mkdtempSync(path.join(os.tmpdir(), "personal-sandbox-"));
    const file = path.join(workdir, `main.${extension}`);

    try {
        writeFileSync(file, code, { mode: 0o600 });
        const command = isPython
            ? [PYTHON_BIN, "-I", "-S", file]
            : [process.execPath, "--no-warnings", file];
        const extraExec = isPython ? "-" : process.execPath;
        const result = await runChild(BINARY, [workdir, extraExec, ...command], workdir, timeoutMs);
        return { language: isPython ? "python" : "javascript", ...result };
    } finally {
        try {
            rmSync(workdir, { recursive: true, force: true });
        } catch {
            // best effort
        }
    }
}
