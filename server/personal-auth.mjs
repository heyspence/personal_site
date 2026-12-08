// personal-auth.mjs — small, dependency-free auth layer for the private
// personal assistant. Credentials are never shipped to the browser: the
// password is stored as a scrypt hash in server/.env, and successful logins
// receive an HMAC-signed, HttpOnly cookie.

import {
    createHash,
    createHmac,
    randomBytes,
    scryptSync,
    timingSafeEqual
} from "node:crypto";

export const SESSION_COOKIE = "personal_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const BLOCK_MS = 15 * 60 * 1000;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

function safeEqual(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    if (left.length !== right.length) return false;
    return timingSafeEqual(left, right);
}

function digest(value) {
    return createHash("sha256").update(String(value)).digest();
}

function parsePasswordHash(encoded) {
    const parts = String(encoded || "").split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") {
        throw new Error("PERSONAL_PASSWORD_HASH must use scrypt$N$r$p$salt$hash");
    }
    const [, n, r, p, salt, hash] = parts;
    const params = {
        N: Number(n),
        r: Number(r),
        p: Number(p)
    };
    if (!Number.isInteger(params.N) || !Number.isInteger(params.r) || !Number.isInteger(params.p)) {
        throw new Error("Invalid scrypt parameters in PERSONAL_PASSWORD_HASH");
    }
    return {
        ...params,
        salt: Buffer.from(salt, "base64url"),
        hash: Buffer.from(hash, "base64url")
    };
}

export function hashPassword(password, { N = 16384, r = 8, p = 1 } = {}) {
    const salt = randomBytes(16);
    const hash = scryptSync(String(password), salt, 64, { N, r, p, maxmem: SCRYPT_MAXMEM });
    return `scrypt$${N}$${r}$${p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifyPassword(password, encoded) {
    const parsed = parsePasswordHash(encoded);
    const candidate = scryptSync(String(password), parsed.salt, parsed.hash.length, {
        N: parsed.N,
        r: parsed.r,
        p: parsed.p,
        maxmem: SCRYPT_MAXMEM
    });
    return timingSafeEqual(candidate, parsed.hash);
}

function parseCookies(header) {
    const cookies = new Map();
    for (const part of String(header || "").split(";")) {
        const index = part.indexOf("=");
        if (index <= 0) continue;
        const name = part.slice(0, index).trim();
        const value = part.slice(index + 1).trim();
        if (name) cookies.set(name, value);
    }
    return cookies;
}

export class PersonalAuth {
    constructor({ username, passwordHash, sessionSecret, enabled = true }) {
        this.username = String(username || "").trim();
        this.passwordHash = passwordHash;
        this.sessionSecret = sessionSecret;
        this.enabled = Boolean(enabled && this.username && this.passwordHash && this.sessionSecret);
        this.attempts = new Map();

        if (this.enabled) {
            // Validate the hash at startup so a typo fails loudly in the log
            // instead of turning every login into a 500.
            parsePasswordHash(this.passwordHash);
        }
    }

    isAvailable() {
        return this.enabled;
    }

    clientKey(req) {
        // Key on X-Real-IP ONLY. nginx (sites-available/spencerheywood.com.conf)
        // overwrites X-Real-IP and X-Forwarded-For with $remote_addr on every
        // proxied request, and this proxy binds loopback-only, so the socket
        // address is authoritative whenever no trusted proxy is in front.
        // X-Forwarded-For is never trusted: clients can set it, and its
        // leftmost entry is attacker-chosen (rate-limit bypass).
        return String(req.headers["x-real-ip"] || req.socket.remoteAddress || "unknown").trim();
    }

    allowAttempt(key) {
        const now = Date.now();
        const entry = this.attempts.get(key);
        if (!entry) return { allowed: true };
        if (entry.blockedUntil > now) {
            return { allowed: false, retryAfterMs: entry.blockedUntil - now };
        }
        if (now - entry.firstAt > ATTEMPT_WINDOW_MS) {
            this.attempts.delete(key);
            return { allowed: true };
        }
        if (entry.count >= MAX_ATTEMPTS) {
            entry.blockedUntil = now + BLOCK_MS;
            return { allowed: false, retryAfterMs: BLOCK_MS };
        }
        return { allowed: true };
    }

    recordFailure(key) {
        const now = Date.now();
        const entry = this.attempts.get(key);
        if (!entry || now - entry.firstAt > ATTEMPT_WINDOW_MS) {
            this.attempts.set(key, { count: 1, firstAt: now, blockedUntil: 0 });
            return;
        }
        entry.count += 1;
        if (entry.count >= MAX_ATTEMPTS) entry.blockedUntil = now + BLOCK_MS;
    }

    recordSuccess(key) {
        this.attempts.delete(key);
    }

    verifyCredentials(username, password) {
        if (!this.enabled) return false;
        // Hash both sides so the comparison is constant-time even when the
        // username is wrong, and still run scrypt so timing does not reveal
        // whether the username matched.
        const usernameOk = timingSafeEqual(digest(username), digest(this.username));
        let passwordOk = false;
        try {
            passwordOk = verifyPassword(password, this.passwordHash);
        } catch {
            passwordOk = false;
        }
        return usernameOk && passwordOk;
    }

    sign(payload) {
        return createHmac("sha256", this.sessionSecret).update(payload).digest("base64url");
    }

    createSessionToken() {
        const payload = Buffer.from(JSON.stringify({
            u: this.username,
            iat: Date.now(),
            exp: Date.now() + SESSION_TTL_MS
        })).toString("base64url");
        return `${payload}.${this.sign(payload)}`;
    }

    verifySessionToken(token) {
        if (!this.enabled || typeof token !== "string") return null;
        const dot = token.lastIndexOf(".");
        if (dot <= 0) return null;
        const payload = token.slice(0, dot);
        const signature = token.slice(dot + 1);
        if (!safeEqual(signature, this.sign(payload))) return null;

        try {
            const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
            if (!data || data.u !== this.username) return null;
            if (!Number.isFinite(data.exp) || data.exp <= Date.now()) return null;
            return { username: data.u, expiresAt: data.exp };
        } catch {
            return null;
        }
    }

    sessionFromRequest(req) {
        const cookies = parseCookies(req.headers.cookie);
        return this.verifySessionToken(cookies.get(SESSION_COOKIE));
    }

    cookieHeader(req, token) {
        const secure = req.socket.encrypted
            || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https"
            || /(^|\.)spencerheywood\.com$/i.test(String(req.headers.host || "").split(":")[0]);
        const parts = [
            `${SESSION_COOKIE}=${token}`,
            "Path=/chat-proxy/personal",
            "HttpOnly",
            "SameSite=Strict",
            `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
        ];
        if (secure) parts.push("Secure");
        return parts.join("; ");
    }

    clearCookieHeader(req) {
        return this.cookieHeader(req, "").replace(`Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`, "Max-Age=0");
    }

    originAllowed(req) {
        const origin = req.headers.origin;
        if (!origin) return true; // non-browser clients (curl) have no Origin
        const host = String(req.headers.host || "").split(":")[0];
        const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
        const allowed = new Set([
            `https://${host}`,
            `http://${host}`,
            `https://${host}:443`,
            `http://${host}:80`
        ]);
        return allowed.has(origin);
    }

    // A custom header makes cross-site form/fetch CSRF impractical: browsers
    // must preflight it, and this proxy never answers CORS preflights.
    hasRequestMarker(req) {
        return req.headers["x-personal-request"] === "1";
    }
}
