/**
 * admin-auth.ts — IP filtering, session auth, login/setup pages for admin.
 *
 * No external dependencies — CIDR matching and session tokens are pure JS.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { verifyAdminPassword } from "./admin-credentials.js";
import type { Request, Response, NextFunction } from "express";
import type { AppConfig } from "./types.js";

// ── CIDR matching ──

function parseIPv4(ip: string): number | null {
    // Handle IPv4-mapped IPv6 like ::ffff:192.168.1.1
    const mapped = ip.replace(/^::ffff:/, "");
    if (isIP(mapped) !== 4) return null;
    const nums = mapped.split(".").map(Number);
    return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function cidrMatchIPv4(ip: string, cidr: string): boolean {
    const [network, prefixStr, ...rest] = cidr.split("/");
    if (rest.length || !/^\d+$/.test(prefixStr)) return false;
    const prefix = Number(prefixStr);
    const ipNum = parseIPv4(ip);
    const netNum = parseIPv4(network);
    if (ipNum === null || netNum === null || prefix > 32) return false;
    if (prefix === 0) return true;
    const mask = (~0 << (32 - prefix)) >>> 0;
    return (ipNum & mask) === (netNum & mask);
}

export function isAllowed(ip: string, cidrs: string[]): boolean {
    // Normalize
    const normalized = ip.replace(/^::ffff:/, "");

    for (const cidr of cidrs) {
        // IPv6 loopback
        if (cidr === "::1/128" && (ip === "::1" || normalized === "::1")) return true;
        // IPv4 CIDR
        if (cidrMatchIPv4(normalized, cidr)) return true;
        // Exact IP match
        if (cidr === normalized || cidr === ip) return true;
    }
    return false;
}

// ── Session tokens ──

const SESSION_COOKIE = "instapod_session";
const SESSION_MAX_AGE = 7 * 24 * 3600 * 1000; // 7 days

function createSessionToken(secret: string): string {
    const payload = JSON.stringify({
        iat: Date.now(),
        exp: Date.now() + SESSION_MAX_AGE,
    });
    const encoded = Buffer.from(payload).toString("base64url");
    const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
    return `${encoded}.${sig}`;
}

function verifySessionToken(token: string, secret: string): boolean {
    const [encoded, sig, ...rest] = token.split(".");
    if (!encoded || !sig || rest.length) return false;
    const expected = createHmac("sha256", secret).update(encoded).digest("base64url");
    const actual = Buffer.from(sig);
    if (actual.length !== expected.length || !timingSafeEqual(actual, Buffer.from(expected))) return false;
    try {
        const payload = JSON.parse(Buffer.from(encoded, "base64url").toString());
        return Number.isSafeInteger(payload.exp) && payload.exp > Date.now();
    } catch {
        return false;
    }
}

// ── Middleware: IP filter ──

export function createIpFilter(getConfig: () => AppConfig) {
    return (req: Request, res: Response, next: NextFunction): void => {
        const clientIp = req.ip || req.socket.remoteAddress || "";
        const cidrs = getConfig().admin?.allowed_cidrs || [];

        if (cidrs.length === 0 || isAllowed(clientIp, cidrs)) {
            next();
        } else {
            console.log(`[auth] Blocked ${req.method} ${req.originalUrl} from ${clientIp}`);
            res.status(403).send(render403Page(isIP(clientIp) ? clientIp : "unknown"));
        }
    };
}

// ── Middleware: Auth guard ──

export function createAuthGuard(getConfig: () => AppConfig) {
    return (req: Request, res: Response, next: NextFunction): void => {
        const config = getConfig();
        const hasPassword = Boolean(config.admin?.password_hash || config.admin?.password);
        const url = req.originalUrl.split("?", 1)[0].replace(/\/$/, "");
        const adminPage = req.method === "GET" && url === "/admin";

        // Setup endpoint is always accessible (within IP filter)
        if (url === "/api/admin/setup" && req.method === "POST") {
            next();
            return;
        }

        // No password set — only allow admin page (shows setup) and setup POST
        if (!hasPassword) {
            if (adminPage) {
                res.send(renderSetupPage());
                return;
            }
            res.status(403).json({ error: "Admin password not configured" });
            return;
        }

        // Login endpoint is always accessible
        if (url === "/api/admin/login" && req.method === "POST") {
            next();
            return;
        }

        // Check session cookie
        const cookies = parseCookies(req.headers.cookie || "");
        const token = cookies[SESSION_COOKIE];

        const secret = config.admin?.session_secret;
        if (secret && token && verifySessionToken(token, secret)) {
            next();
            return;
        }

        // No valid session — show login page for GET /admin, 401 for API
        if (adminPage) {
            res.send(renderLoginPage());
            return;
        }
        res.status(401).json({ error: "Authentication required" });
    };
}

// ── Auth route handlers ──

export async function handleLogin(
    req: Request,
    res: Response,
    getConfig: () => AppConfig
): Promise<void> {
    const clientIp = req.ip || req.socket.remoteAddress || "";

    // Rate limit login attempts
    if (isLoginRateLimited(clientIp)) {
        console.log(`[auth] Rate limited login from ${clientIp}`);
        res.status(429).json({ error: "Too many login attempts. Try again later." });
        return;
    }

    const { password } = req.body || {};
    const config = getConfig();

    const admin = config.admin;
    if (typeof password !== "string" || !password || !admin?.password_hash || !admin.session_secret ||
        !await verifyAdminPassword(password, admin.password_hash)) {
        res.status(401).json({ error: "Invalid password" });
        return;
    }

    clearLoginRateLimit(clientIp);
    issueSession(req, res, admin.session_secret);
    res.json({ status: "ok" });
}

export function issueSession(req: Request, res: Response, secret: string): void {
    res.cookie(SESSION_COOKIE, createSessionToken(secret), {
        secure: req.secure,
        httpOnly: true,
        maxAge: SESSION_MAX_AGE,
        sameSite: "lax",
        path: "/",
    });
}

export function handleSetup(
    req: Request,
    res: Response,
    getConfig: () => AppConfig,
    setConfig: (c: AppConfig) => void,
    saveConfigFn: (c: AppConfig) => AppConfig
): void {
    const config = getConfig();
    if (config.admin?.password_hash || config.admin?.password) {
        res.status(400).json({ error: "Password already set. Use login instead." });
        return;
    }

    const { password } = req.body || {};
    if (!password || typeof password !== "string" || password.length < 4) {
        res.status(400).json({ error: "Password must be at least 4 characters" });
        return;
    }

    const updated = saveConfigFn({ ...config, admin: { ...config.admin, password } });
    setConfig(updated);
    issueSession(req, res, updated.admin!.session_secret!);
    res.json({ status: "ok", message: "Password set successfully" });
}

export function handleLogout(req: Request, res: Response): void {
    res.clearCookie(SESSION_COOKIE, { path: "/", secure: req.secure, httpOnly: true, sameSite: "lax" });
    res.json({ status: "ok" });
}

// ── Rate limiting ──

const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_ATTEMPTS = 5;
const loginAttempts = new Map<string, { count: number; firstAttempt: number }>();

/**
 * Simple in-memory rate limiter for login attempts.
 * Returns true if the request should be blocked.
 */
export function isLoginRateLimited(ip: string): boolean {
    const now = Date.now();
    const entry = loginAttempts.get(ip);

    if (!entry || now - entry.firstAttempt > LOGIN_WINDOW_MS) {
        // Window expired or first attempt — reset
        loginAttempts.set(ip, { count: 1, firstAttempt: now });
        return false;
    }

    entry.count++;
    if (entry.count > LOGIN_MAX_ATTEMPTS) {
        return true;
    }
    return false;
}

/** Clear rate limit for an IP after successful login. */
export function clearLoginRateLimit(ip: string): void {
    loginAttempts.delete(ip);
}

// Periodically clean stale entries (every 5 minutes)
setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of loginAttempts) {
        if (now - entry.firstAttempt > LOGIN_WINDOW_MS) {
            loginAttempts.delete(ip);
        }
    }
}, 5 * 60 * 1000).unref();

// ── Helpers ──

function parseCookies(header: string): Record<string, string> {
    const cookies: Record<string, string> = {};
    header.split(";").forEach((part) => {
        const [key, ...rest] = part.trim().split("=");
        if (key) cookies[key] = rest.join("=");
    });
    return cookies;
}

// ── HTML Pages ──

function renderLoginPage(): string {
    return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<link rel="icon" href="data:,">
<title>Instapod — Sign in</title>
${authFontLinks()}
<style>${authPageStyles()}</style>
</head><body>
<main class="auth-container">
  <h1>Instapod</h1>
  <p class="subtitle">Sign in to manage your podcast.</p>
  <form onsubmit="return doLogin(event)">
    <label for="pw">Admin password</label>
    <input type="password" id="pw" autocomplete="current-password" aria-describedby="error" autofocus required>
    <button type="submit" id="btn">Sign In</button>
    <div id="error" class="error" role="alert"></div>
  </form>
</main>
<script>
const password = document.getElementById('pw');
password.addEventListener('input', () => {
  password.removeAttribute('aria-invalid');
  document.getElementById('error').textContent = '';
});
async function doLogin(e) {
  e.preventDefault();
  const btn = document.getElementById('btn');
  const err = document.getElementById('error');
  btn.disabled = true; btn.textContent = 'Signing in...';
  err.textContent = '';
  try {
    const r = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password.value })
    });
    if (r.ok) { window.location.href = '/admin'; }
    else {
      const d = await r.json();
      err.textContent = d.error || 'Login failed';
      if (r.status === 401) {
        password.setAttribute('aria-invalid', 'true');
        password.focus();
        password.select();
      }
    }
  } catch { err.textContent = 'Network error'; }
  btn.disabled = false; btn.textContent = 'Sign In';
}
</script></body></html>`;
}

function renderSetupPage(): string {
    return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<link rel="icon" href="data:,">
<title>Instapod — Setup</title>
${authFontLinks()}
<style>${authPageStyles()}</style>
</head><body>
<main class="auth-container">
  <h1>Instapod</h1>
  <p class="subtitle">Set an admin password to get started.</p>
  <form onsubmit="return doSetup(event)">
    <label for="pw">New password</label>
    <span id="hint">Use at least 4 characters.</span>
    <input type="password" id="pw" autocomplete="new-password" aria-describedby="hint" autofocus required minlength="4">
    <label for="pw2">Confirm password</label>
    <input type="password" id="pw2" autocomplete="new-password" aria-describedby="error" required minlength="4">
    <button type="submit" id="btn">Set Password</button>
    <div id="error" class="error" role="alert"></div>
  </form>
</main>
<script>
const confirmation = document.getElementById('pw2');
document.querySelector('form').addEventListener('input', () => {
  confirmation.removeAttribute('aria-invalid');
  document.getElementById('error').textContent = '';
});
async function doSetup(e) {
  e.preventDefault();
  const pw = document.getElementById('pw').value;
  const btn = document.getElementById('btn');
  const err = document.getElementById('error');
  if (pw !== confirmation.value) {
    err.textContent = 'Passwords do not match. Enter the same password in both fields.';
    confirmation.setAttribute('aria-invalid', 'true');
    confirmation.focus();
    confirmation.select();
    return;
  }
  btn.disabled = true; btn.textContent = 'Setting up...';
  err.textContent = '';
  try {
    const r = await fetch('/api/admin/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw })
    });
    if (r.ok) { window.location.href = '/admin'; }
    else { const d = await r.json(); err.textContent = d.error || 'Setup failed'; }
  } catch { err.textContent = 'Network error'; }
  btn.disabled = false; btn.textContent = 'Set Password';
}
</script></body></html>`;
}

function render403Page(ip: string): string {
    return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<link rel="icon" href="data:,">
<title>403 — Access Denied</title>
${authFontLinks()}
<style>${authPageStyles()}</style>
</head><body>
<main class="auth-container">
  <h1>Access denied</h1>
  <p class="subtitle">Your IP <code>${ip}</code> is not in the allowed list.</p>
  <p class="help">Connect from an allowed network or ask your Instapod administrator to review access for this address.</p>
</main>
</body></html>`;
}

function authFontLinks(): string {
    return `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap" rel="stylesheet">`;
}

function authPageStyles(): string {
    return `
:root {
  --bg: #f6f4ef;
  --surface: #ffffff;
  --surface2: #efece5;
  --input-bg: #fbfaf7;
  --border: #e3ded4;
  --text: #191917;
  --text2: #5f5d57;
  --accent: #1f4e43;
  --accent-hover: #173d34;
  --accent-fg: #f7f5f0;
  --danger: #b42318;
  --focus: rgba(31, 78, 67, 0.32);
  --font: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-display: 'Newsreader', Georgia, serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131412;
    --surface: #1b1d1a;
    --surface2: #242722;
    --input-bg: #151714;
    --border: #2c2f2a;
    --text: #eae8e2;
    --text2: #9d9b93;
    --accent: #74a38f;
    --accent-hover: #84b39f;
    --accent-fg: #0f1412;
    --danger: #f08d88;
    --focus: rgba(116, 163, 143, 0.38);
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: var(--font);
  background: var(--bg);
  color: var(--text);
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  padding: 20px;
  -webkit-font-smoothing: antialiased;
}
.auth-container {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 36px 32px;
  width: 100%;
  max-width: 380px;
  text-align: left;
}
h1 {
  font-family: var(--font-display);
  font-size: 1.85rem;
  font-weight: 500;
  letter-spacing: -0.02em;
  color: var(--text);
  margin-bottom: 6px;
}
.subtitle { color: var(--text2); margin-bottom: 22px; font-size: 0.9rem; line-height: 1.45; }
form { display: flex; flex-direction: column; gap: 8px; }
label { font-size: 0.9rem; font-weight: 500; }
input + label { margin-top: 8px; }
#hint, .help { font-size: 0.85rem; line-height: 1.5; color: var(--text2); }
input[aria-invalid="true"] { border-color: var(--danger); }
input {
  padding: 11px 13px;
  background: var(--input-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  font-size: 1rem;
  outline: none;
  font-family: inherit;
  transition: border-color 150ms ease;
}
input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--focus); }
button {
  margin-top: 4px;
  min-height: 44px;
  padding: 11px 16px;
  background: var(--accent);
  border: none;
  border-radius: 8px;
  color: var(--accent-fg);
  font-size: 0.9rem;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
  transition: background-color 150ms ease;
}
button:hover { background: var(--accent-hover); }
button:disabled { opacity: 0.55; cursor: default; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.error { color: var(--danger); font-size: 0.84rem; min-height: 1.2em; }
code { overflow-wrap: anywhere; background: var(--surface2); padding: 2px 6px; border-radius: 4px; font-size: 0.85rem; }
@media (prefers-reduced-motion: reduce) {
  input, button { transition: none; }
}
`;
}
