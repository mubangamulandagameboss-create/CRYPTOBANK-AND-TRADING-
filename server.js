const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

if (fs.existsSync(path.join(__dirname, ".env"))) {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
  }
}

const PORT = Number(process.env.PORT || 4173);
const ROOT = __dirname;
const db = new DatabaseSync(process.env.DATABASE_PATH || path.join(ROOT, "cryptosafe.sqlite"));
const otpAttempts = new Map();

db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    identifier TEXT NOT NULL UNIQUE,
    identifier_type TEXT NOT NULL,
    display_name TEXT,
    provider TEXT,
    kyc_status TEXT NOT NULL DEFAULT 'pending',
    vault_account_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS withdrawal_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    amount_usd_cents INTEGER,
    destination TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS auth_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    ip_address TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS deposit_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    network TEXT NOT NULL,
    amount TEXT NOT NULL,
    deposit_address TEXT NOT NULL,
    transaction_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    confirmations INTEGER NOT NULL,
    usd_value_cents INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE(network, transaction_hash),
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);

const userColumns = db.prepare("PRAGMA table_info(users)").all().map(column => column.name);
if (!userColumns.includes("kyc_status")) db.exec("ALTER TABLE users ADD COLUMN kyc_status TEXT NOT NULL DEFAULT 'pending'");
if (!userColumns.includes("vault_account_id")) db.exec("ALTER TABLE users ADD COLUMN vault_account_id TEXT");
const withdrawalColumns = db.prepare("PRAGMA table_info(withdrawal_requests)").all().map(column => column.name);
if (!withdrawalColumns.includes("amount_usd_cents")) db.exec("ALTER TABLE withdrawal_requests ADD COLUMN amount_usd_cents INTEGER");
const depositColumns = db.prepare("PRAGMA table_info(deposit_events)").all().map(column => column.name);
if (!depositColumns.includes("usd_value_cents")) db.exec("ALTER TABLE deposit_events ADD COLUMN usd_value_cents INTEGER");

const WITHDRAWAL_RELAY_EMAIL = process.env.WITHDRAWAL_RELAY_EMAIL || "mmulanda999@gmail.com";
const USD_PRICE_ASSETS = {
  BTC: "bitcoin",
  ETH: "ethereum",
  SOL: "solana",
  USDC: "usd-coin",
  BNB_BSC: "binancecoin",
  XRP: "ripple",
  TRX: "tron",
  ZEC: "zcash"
};

function sendJson(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 16_384) {
      const error = new Error("Request body too large");
      error.status = 413;
      throw error;
    }
  }
  if (!body) return {};
  return JSON.parse(body);
}

async function getUsdPrice(assetId) {
  const coinId = USD_PRICE_ASSETS[assetId];
  if (!coinId) {
    const error = new Error("USD valuation is not available for this asset");
    error.status = 400;
    throw error;
  }
  const query = new URLSearchParams({ ids: coinId, vs_currencies: "usd" });
  const response = await fetch(`https://api.coingecko.com/api/v3/simple/price?${query}`, {
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const error = new Error("Live crypto valuation is unavailable");
    error.status = 503;
    throw error;
  }
  const data = await response.json();
  const price = data?.[coinId]?.usd;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    const error = new Error("Live crypto valuation is unavailable");
    error.status = 503;
    throw error;
  }
  return price;
}

function bearerUser(request) {
  const cookies = Object.fromEntries((request.headers.cookie || "").split(";").map(part => part.trim().split("=")).filter(pair => pair.length === 2));
  const token = cookies.cryptosafe_session || "";
  if (!token) return null;
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const session = db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?").get(tokenHash, new Date().toISOString());
  return session || null;
}

function adminAuthorized(request) {
  const expected = process.env.ADMIN_API_TOKEN || "";
  const supplied = (request.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!expected || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

function secureCookie(response, token, maxAge) {
  response.setHeader("set-cookie", `cryptosafe_session=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`);
}

function fireblocksConfig() {
  const apiKey = process.env.FIREBLOCKS_API_KEY;
  const privateKey = process.env.FIREBLOCKS_API_PRIVATE_KEY?.replace(/\\n/g, "\n");
  const baseUrl = process.env.FIREBLOCKS_API_BASE_URL || "https://api.fireblocks.io";
  if (!apiKey || !privateKey) throw new Error("Fireblocks custody credentials are not configured");
  if (!["https://api.fireblocks.io", "https://eu-api.fireblocks.io", "https://sandbox-api.fireblocks.io"].includes(baseUrl)) {
    throw new Error("FIREBLOCKS_API_BASE_URL must use an approved Fireblocks endpoint");
  }
  return { apiKey, privateKey, baseUrl };
}

async function fireblocksRequest(method, requestPath, body) {
  const { apiKey, privateKey, baseUrl } = fireblocksConfig();
  const bodyString = body ? JSON.stringify(body) : "";
  const now = Math.floor(Date.now() / 1000);
  const jwtHeader = { alg: "RS256", typ: "JWT" };
  const jwtPayload = {
    uri: requestPath,
    nonce: crypto.randomUUID(),
    iat: now,
    exp: now + 55,
    sub: apiKey,
    bodyHash: crypto.createHash("sha256").update(bodyString).digest("hex")
  };
  const encodedHeader = Buffer.from(JSON.stringify(jwtHeader)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(jwtPayload)).toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url");
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers: {
      "X-API-Key": apiKey,
      authorization: `Bearer ${signingInput}.${signature}`,
      ...(body ? { "content-type": "application/json" } : {})
    },
    body: body ? bodyString : undefined,
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Fireblocks API returned ${response.status}`);
  return data;
}

async function ensureUserVault(user) {
  if (user.kyc_status !== "approved") {
    const error = new Error("Identity verification must be approved before custody services are enabled");
    error.status = 403;
    throw error;
  }
  if (user.vault_account_id) return user.vault_account_id;
  const result = await fireblocksRequest("POST", "/v1/vault/accounts", { name: `customer-${user.id}`, hiddenOnUI: false, autoFuel: false });
  if (!result.id) throw new Error("Fireblocks did not return a vault account ID");
  db.prepare("UPDATE users SET vault_account_id=?, updated_at=? WHERE id=?").run(String(result.id), new Date().toISOString(), user.id);
  return String(result.id);
}

async function twilioVerify(method, pathSuffix, fields = null) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const service = process.env.TWILIO_VERIFY_SERVICE_SID;
  if (!sid || !token || !service) return { ok: false, status: 503, error: "Twilio OTP is not configured" };
  const body = fields ? new URLSearchParams(fields) : null;
  const response = await fetch(`https://verify.twilio.com/v2/Services/${encodeURIComponent(service)}${pathSuffix}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body
  });
  const data = await response.json();
  return { ok: response.ok, status: response.status, data };
}

async function sendRelayEmail(subject, bodyText) {
  const { GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REFRESH_TOKEN, GMAIL_SENDER } = process.env;
  if (!GOOGLE_OAUTH_CLIENT_ID || !GOOGLE_OAUTH_CLIENT_SECRET || !GOOGLE_OAUTH_REFRESH_TOKEN || !GMAIL_SENDER || !WITHDRAWAL_RELAY_EMAIL) {
    return { sent: false, reason: "Gmail notification is not configured" };
  }
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: GOOGLE_OAUTH_REFRESH_TOKEN,
      grant_type: "refresh_token"
    }),
    signal: AbortSignal.timeout(10000)
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) throw new Error("Gmail OAuth token request failed");
  const message = [
    `From: ${GMAIL_SENDER}`,
    `To: ${WITHDRAWAL_RELAY_EMAIL}`,
    `Subject: ${subject}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    bodyText
  ].join("\r\n");
  const raw = Buffer.from(message).toString("base64url");
  const gmailResponse = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { authorization: `Bearer ${tokenData.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ raw }),
    signal: AbortSignal.timeout(10000)
  });
  if (!gmailResponse.ok) throw new Error("Gmail could not deliver withdrawal notification");
  return { sent: true };
}

async function sendWithdrawalEmail(withdrawal, user) {
  const body = [
    "A customer requested a manual withdrawal. Review identity, destination ownership, available balance, and compliance checks before any manual action.",
    `Request ID: ${withdrawal.id}`,
    `Customer account: ${user.id}`,
    `Customer contact: ${user.identifier}`,
    `Asset: ${withdrawal.assetId}`,
    `Amount: ${withdrawal.amount}`,
    `Approximate USD value: $${(withdrawal.amountUsdCents / 100).toFixed(2)}`,
    `Destination: ${withdrawal.destination}`,
    `Status: ${withdrawal.status}`,
    `Created: ${withdrawal.createdAt}`,
    "",
    "This message is a request notification only. It does not authorize or execute a transfer."
  ].join("\r\n");
  return sendRelayEmail(`Withdrawal request ${withdrawal.id}`, body);
}

async function handleApi(request, response, pathname) {
  if (request.method === "GET" && pathname === "/api/health") {
    return sendJson(response, 200, {
      status: "ok",
      twilioConfigured: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VERIFY_SERVICE_SID),
      fireblocksConfigured: Boolean(process.env.FIREBLOCKS_API_KEY && process.env.FIREBLOCKS_API_PRIVATE_KEY),
      gmailConfigured: Boolean(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && process.env.GOOGLE_OAUTH_REFRESH_TOKEN && process.env.GMAIL_SENDER && process.env.WITHDRAWAL_RELAY_EMAIL)
    });
  }

  if (request.method === "POST" && pathname === "/api/auth/otp/request") {
    const { identifier, channel = "sms" } = await readJson(request);
    if (!identifier || !["sms", "email"].includes(channel)) return sendJson(response, 400, { error: "Valid identifier and channel required" });
    const now = Date.now();
    const key = `${request.socket.remoteAddress || "unknown"}:${identifier.toLowerCase()}`;
    const recent = (otpAttempts.get(key) || []).filter(timestamp => now - timestamp < 15 * 60 * 1000);
    if (recent.length >= 5) return sendJson(response, 429, { error: "Too many verification requests; try again later" });
    recent.push(now);
    otpAttempts.set(key, recent);
    const result = await twilioVerify("POST", "/Verifications", { To: identifier, Channel: channel });
    if (!result.ok) return sendJson(response, result.status, { error: result.error || result.data?.message || "OTP request failed" });
    return sendJson(response, 200, { status: "pending", channel });
  }

  if (request.method === "POST" && pathname === "/api/auth/otp/verify") {
    const { identifier, channel = "sms", code } = await readJson(request);
    if (!identifier || !code || !["sms", "email"].includes(channel)) return sendJson(response, 400, { error: "Valid identifier, channel, and code required" });
    const result = await twilioVerify("POST", "/VerificationCheck", { To: identifier, Code: code });
    if (!result.ok || result.data.status !== "approved") return sendJson(response, 401, { error: "Invalid or expired verification code" });

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    let user = db.prepare("SELECT * FROM users WHERE identifier=?").get(identifier);
    const newAccount = !user;
    if (!user) {
      db.prepare("INSERT INTO users (id, identifier, identifier_type, display_name, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        id,
        identifier,
        channel === "email" ? "email" : "phone",
        channel === "email" ? identifier.split("@")[0] : identifier,
        "otp",
        now,
        now
      );
      user = db.prepare("SELECT * FROM users WHERE identifier=?").get(identifier);
    }
    const authEvent = { id: crypto.randomUUID(), userId: user.id, eventType: newAccount ? "signup" : "login", ipAddress: request.socket.remoteAddress || "", createdAt: now };
    db.prepare("INSERT INTO auth_events (id, user_id, event_type, ip_address, created_at) VALUES (?, ?, ?, ?, ?)").run(
      authEvent.id, authEvent.userId, authEvent.eventType, authEvent.ipAddress, authEvent.createdAt
    );
    let agentNotification = "not_applicable";
    if (process.env.WITHDRAWAL_RELAY_EMAIL) {
      try {
        const notification = await sendRelayEmail(
          `${newAccount ? "New signup" : "Sign-in"} alert for account ${user.id}`,
          [
            newAccount
              ? "A new Crypto Safe UK account completed OTP verification and is pending manual identity review."
              : "A Crypto Safe UK user completed OTP sign-in.",
            `Account ID: ${user.id}`,
            `Customer contact: ${user.identifier}`,
            `Event: ${authEvent.eventType}`,
            `Time: ${authEvent.createdAt}`,
            "",
            "The OTP, password, session token, and private credentials are never included in this notification.",
            "Email/phone verification alone is not proof of identity."
          ].join("\r\n")
        );
        agentNotification = notification.sent ? "sent" : notification.reason;
      } catch (error) {
        console.error("Account event notification failed:", error.message);
        agentNotification = "failed";
      }
    }
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash, user.id, expiresAt);
    secureCookie(response, token, 30 * 24 * 60 * 60);
    return sendJson(response, 200, { user: { id: user.id, name: user.display_name, identifier: user.identifier, provider: user.provider, kycStatus: user.kyc_status }, agentNotification });
  }

  if (request.method === "POST" && pathname === "/api/auth/logout") {
    const user = bearerUser(request);
    const cookies = Object.fromEntries((request.headers.cookie || "").split(";").map(part => part.trim().split("=")).filter(pair => pair.length === 2));
    if (cookies.cryptosafe_session) {
      const tokenHash = crypto.createHash("sha256").update(cookies.cryptosafe_session).digest("hex");
      db.prepare("DELETE FROM sessions WHERE token=?").run(tokenHash);
    }
    response.setHeader("set-cookie", "cryptosafe_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
    return sendJson(response, 200, { loggedOut: Boolean(user) });
  }

  if (request.method === "GET" && pathname === "/api/account/me") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Authentication required" });
    return sendJson(response, 200, { id: user.id, name: user.display_name, identifier: user.identifier, provider: user.provider, kycStatus: user.kyc_status });
  }

  if (request.method === "GET" && pathname === "/api/deposits") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in to view deposit activity" });
    const deposits = db.prepare("SELECT id, asset_id AS assetId, network, amount, deposit_address AS depositAddress, transaction_hash AS transactionHash, status, confirmations, created_at AS createdAt FROM deposit_events WHERE user_id=? ORDER BY created_at DESC").all(user.id);
    return sendJson(response, 200, { deposits });
  }

  if (request.method === "POST" && pathname === "/api/withdrawals/otp") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in before requesting withdrawal verification" });
    const now = Date.now();
    const key = `${request.socket.remoteAddress || "unknown"}:withdrawal:${user.id}`;
    const recent = (otpAttempts.get(key) || []).filter(timestamp => now - timestamp < 15 * 60 * 1000);
    if (recent.length >= 5) return sendJson(response, 429, { error: "Too many verification requests; try again later" });
    recent.push(now);
    otpAttempts.set(key, recent);
    const channel = user.identifier_type === "email" ? "email" : "sms";
    const result = await twilioVerify("POST", "/Verifications", { To: user.identifier, Channel: channel });
    if (!result.ok) return sendJson(response, result.status, { error: result.error || result.data?.message || "Withdrawal OTP request failed" });
    return sendJson(response, 200, { status: "pending", channel });
  }

  if (request.method === "POST" && pathname === "/api/withdrawals") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in to request a withdrawal" });
    if (user.kyc_status !== "approved") return sendJson(response, 403, { error: "Identity verification must be approved before requesting a withdrawal" });
    const { assetId, amount, destination, code } = await readJson(request);
    if (!/^[A-Z0-9_]{2,30}$/.test(assetId || "") || !/^[0-9]+(?:\.[0-9]{1,18})?$/.test(amount || "") || Number(amount) <= 0 ||
      typeof destination !== "string" || destination.trim().length < 8 || destination.length > 200 || /[\r\n]/.test(destination) || !code) {
      return sendJson(response, 400, { error: "Valid asset, positive amount, destination, and verification code are required" });
    }
    const usdPrice = await getUsdPrice(assetId);
    const amountUsdCents = Math.round(Number(amount) * usdPrice * 100);
    if (!Number.isSafeInteger(amountUsdCents)) return sendJson(response, 400, { error: "Withdrawal amount is outside the supported range" });
    if (amountUsdCents < 500) return sendJson(response, 400, { error: "The minimum withdrawal is $5 USD equivalent" });

    const channel = user.identifier_type === "email" ? "email" : "sms";
    const verification = await twilioVerify("POST", "/VerificationCheck", { To: user.identifier, Code: code });
    if (!verification.ok || verification.data.status !== "approved") return sendJson(response, 401, { error: "Invalid or expired withdrawal verification code" });

    const now = new Date();
    const createdAt = now.toISOString();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const withdrawal = {
      id: crypto.randomUUID(),
      userId: user.id,
      assetId,
      amount,
      amountUsdCents,
      destination: destination.trim(),
      status: "pending",
      createdAt
    };
    db.prepare("BEGIN IMMEDIATE").run();
    try {
      const legacyRequests = db.prepare("SELECT COUNT(*) AS count FROM withdrawal_requests WHERE user_id=? AND created_at>=? AND status!='rejected' AND amount_usd_cents IS NULL").get(user.id, dayStart);
      if (legacyRequests.count > 0) {
        db.prepare("ROLLBACK").run();
        return sendJson(response, 503, { error: "A same-day withdrawal request needs operator review before the daily limit can be checked" });
      }
      const dailyTotal = db.prepare("SELECT COALESCE(SUM(amount_usd_cents), 0) AS cents FROM withdrawal_requests WHERE user_id=? AND created_at>=? AND status!='rejected'").get(user.id, dayStart).cents;
      if (dailyTotal + amountUsdCents > 500000) {
        db.prepare("ROLLBACK").run();
        return sendJson(response, 400, { error: "The daily withdrawal limit is $5,000 USD equivalent" });
      }
      db.prepare("INSERT INTO withdrawal_requests (id, user_id, asset_id, amount, amount_usd_cents, destination, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        withdrawal.id, withdrawal.userId, withdrawal.assetId, withdrawal.amount, withdrawal.amountUsdCents, withdrawal.destination, withdrawal.status, withdrawal.createdAt
      );
      db.prepare("COMMIT").run();
    } catch (error) {
      db.prepare("ROLLBACK").run();
      throw error;
    }
    try {
      const notification = await sendWithdrawalEmail(withdrawal, user);
      return sendJson(response, 201, {
        id: withdrawal.id,
        status: withdrawal.status,
        amountUsd: amountUsdCents / 100,
        notification: notification.sent ? "sent" : notification.reason
      });
    } catch (error) {
      console.error("Withdrawal notification delivery failed:", error.message);
      return sendJson(response, 502, { id: withdrawal.id, status: withdrawal.status, notification: "failed", error: error.message });
    }
  }

  if (request.method === "GET" && pathname === "/api/withdrawals") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in to view withdrawal requests" });
    const requests = db.prepare("SELECT id, asset_id AS assetId, amount, amount_usd_cents AS amountUsdCents, destination, status, created_at AS createdAt FROM withdrawal_requests WHERE user_id=? ORDER BY created_at DESC").all(user.id);
    return sendJson(response, 200, { requests });
  }

  const reviewMatch = pathname.match(/^\/api\/admin\/withdrawals\/([0-9a-f-]{36})\/review$/i);
  if (request.method === "POST" && reviewMatch) {
    const expectedToken = process.env.ADMIN_API_TOKEN || "";
    const suppliedToken = (request.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!expectedToken || suppliedToken.length !== expectedToken.length ||
      !crypto.timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(expectedToken))) {
      return sendJson(response, 401, { error: "Admin authentication required" });
    }
    const { decision } = await readJson(request);
    if (!["approved", "rejected"].includes(decision)) return sendJson(response, 400, { error: "Decision must be approved or rejected" });
    const result = db.prepare("UPDATE withdrawal_requests SET status=? WHERE id=? AND status='pending'").run(decision, reviewMatch[1]);
    if (!result.changes) return sendJson(response, 404, { error: "Pending withdrawal request not found" });
    return sendJson(response, 200, { id: reviewMatch[1], status: decision, transferExecuted: false });
  }

  if (request.method === "GET" && pathname === "/api/wallet/deposit-address") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in to access your wallet" });
    const assetId = new URL(request.url, `http://${request.headers.host || "localhost"}`).searchParams.get("assetId");
    if (!assetId || !/^[A-Z0-9_]{2,30}$/.test(assetId)) return sendJson(response, 400, { error: "Valid Fireblocks assetId required" });
    const vaultAccountId = await ensureUserVault(user);
    await fireblocksRequest("POST", `/v1/vault/accounts/${encodeURIComponent(vaultAccountId)}/${encodeURIComponent(assetId)}`);
    const path = `/v1/vault/accounts/${encodeURIComponent(vaultAccountId)}/${encodeURIComponent(assetId)}/addresses`;
    let addresses = await fireblocksRequest("GET", path);
    if (!Array.isArray(addresses) || addresses.length === 0) {
      const address = await fireblocksRequest("POST", path, { description: `Customer ${user.id} deposit address` });
      addresses = [address];
    }
    return sendJson(response, 200, { assetId, addresses });
  }

  if (request.method === "GET" && pathname === "/api/wallet/balance") {
    const user = bearerUser(request);
    if (!user) return sendJson(response, 401, { error: "Sign in to access your wallet" });
    const assetId = new URL(request.url, `http://${request.headers.host || "localhost"}`).searchParams.get("assetId");
    if (!assetId || !/^[A-Z0-9_]{2,30}$/.test(assetId)) return sendJson(response, 400, { error: "Valid Fireblocks assetId required" });
    if (!user.vault_account_id) {
      const error = new Error("Identity verification must be approved before custody services are enabled");
      error.status = 403;
      throw error;
    }
    await fireblocksRequest("POST", `/v1/vault/accounts/${encodeURIComponent(user.vault_account_id)}/${encodeURIComponent(assetId)}`);
    const balance = await fireblocksRequest("GET", `/v1/vault/accounts/${encodeURIComponent(user.vault_account_id)}/${encodeURIComponent(assetId)}`);
    return sendJson(response, 200, balance);
  }

  if (request.method === "GET" && pathname === "/api/market/crypto") {
    try {
      const upstream = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,usd-coin&vs_currencies=usd,eur,gbp,jpy,cny,ngn,zar,kes,ugx,ghs,inr,aud,cad&include_24hr_change=true");
      if (!upstream.ok) throw new Error(`CoinGecko returned ${upstream.status}`);
      return sendJson(response, 200, await upstream.json());
    } catch (error) {
      return sendJson(response, 502, { error: "Live crypto market service unavailable" });
    }
  }

  if (request.method === "GET" && pathname === "/api/market/forex") {
    try {
      const upstream = await fetch("https://api.frankfurter.app/latest?from=USD&to=EUR,GBP,JPY,CNY,NGN,ZAR,KES,UGX,GHS,INR,AUD,CAD");
      if (!upstream.ok) throw new Error(`Frankfurter returned ${upstream.status}`);
      return sendJson(response, 200, await upstream.json());
    } catch (error) {
      return sendJson(response, 502, { error: "Live forex market service unavailable" });
    }
  }

  if (request.method === "POST" && ["/api/trading/sell", "/api/trading/swap", "/api/trading/order"].includes(pathname)) {
    return sendJson(response, 503, { error: "Trade execution requires an enabled, licensed exchange/liquidity provider and approved customer onboarding" });
  }

  return sendJson(response, 404, { error: "API route not found" });
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon"
};

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(request, response, url.pathname);
    } catch (error) {
      sendJson(response, error.status || 500, { error: error.status ? error.message : "Internal server error" });
    }
    return;
  }

  const requested = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = path.resolve(ROOT, "." + requested);
  if (filePath !== ROOT && !filePath.startsWith(`${ROOT}${path.sep}`)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      response.writeHead(404);
      response.end("Not found");
      return;
    }
    response.writeHead(200, { "content-type": mimeTypes[path.extname(filePath)] || "application/octet-stream" });
    response.end(data);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`CRYPTOSAFE listening on http://0.0.0.0:${PORT}`);
});
