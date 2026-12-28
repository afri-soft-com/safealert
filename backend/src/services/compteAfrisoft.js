/**
 * Compte AfriSoft: one sign-in shared by AfriSoft apps (OpenID Connect).
 * Off until COMPTE_AFRISOFT_URL, _CLIENT_ID, _CLIENT_SECRET and _RETOUR_URL are all set.
 */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");

const CHECK_EVERY = "15 minutes";
const RETRY_AFTER = "1 minute";
const STALE_ACCOUNT_DAYS = 180;
const TICKET_TTL_SECONDS = 600;
const HTTP_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 3000;
const STATUS_TTL_MS = 30_000;

class AfrisoftError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const settings = () => {
  const url = (process.env.COMPTE_AFRISOFT_URL || "").trim().replace(/\/+$/, "");
  const clientId = (process.env.COMPTE_AFRISOFT_CLIENT_ID || "").trim();
  const clientSecret = (process.env.COMPTE_AFRISOFT_CLIENT_SECRET || "").trim();
  const redirectUri = (process.env.COMPTE_AFRISOFT_RETOUR_URL || "").trim();
  if (!url || !clientId || !clientSecret || !redirectUri) return null;
  return { url, issuer: `${url}/oidc`, clientId, clientSecret, redirectUri };
};

const requireSettings = () => {
  const s = settings();
  if (!s) throw new AfrisoftError("disabled");
  return s;
};

// Separate keys: a ticket must never pass as a session token.
const derivedKey = (use) =>
  crypto.createHmac("sha256", process.env.JWT_SECRET).update(`compte-afrisoft:${use}`).digest();

const encrypt = (text) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", derivedKey("refresh"), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
};

const decrypt = (stored) => {
  const raw = Buffer.from(stored, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", derivedKey("refresh"), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
};

const tokenRequest = (s, body) =>
  fetch(`${s.issuer}/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${s.clientId}:${s.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

let keyCache = { url: null, keys: [], at: 0 };
const signingKey = async (s, kid) => {
  const find = () => (keyCache.url === s.url ? keyCache.keys.find((k) => k.kid === kid) : null);
  // Unknown key: refetch, at most every 30 s.
  if (!find() && (keyCache.url !== s.url || Date.now() - keyCache.at > 30_000)) {
    const r = await fetch(`${s.issuer}/jwks`, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!r.ok) throw new AfrisoftError("unavailable");
    keyCache = { url: s.url, keys: (await r.json()).keys || [], at: Date.now() };
  }
  const jwk = find();
  if (!jwk) throw new AfrisoftError("invalid_token");
  return crypto.createPublicKey({ key: jwk, format: "jwk" });
};

const verifyIdToken = async (s, idToken) => {
  const kid = jwt.decode(idToken, { complete: true })?.header?.kid;
  const key = await signingKey(s, kid);
  try {
    return jwt.verify(idToken, key, {
      algorithms: ["ES384", "RS256"],
      issuer: s.issuer,
      audience: s.clientId,
      clockTolerance: 60,
    });
  } catch {
    throw new AfrisoftError("invalid_token");
  }
};

/** Google and Apple ids tied to the Compte AfriSoft: they find accounts opened here before. Null: no answer. */
const readExternalIds = async (s, accessToken, sub) => {
  try {
    const r = await fetch(`${s.issuer}/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const me = r.ok ? await r.json() : null;
    if (me?.sub !== sub) return null;
    const id = (target) => {
      const v = me.identities?.[target]?.userId;
      return typeof v === "string" && v ? v : null;
    };
    return { googleId: id("google"), appleId: id("apple") };
  } catch {
    return null;
  }
};

let status = { url: null, at: 0, methods: null };
/** Ways to sign in that are open on the Compte AfriSoft, or null when it is down. Kept 30 s. */
const openMethods = (s) => {
  if (status.url !== s.url || Date.now() - status.at > STATUS_TTL_MS) {
    const read = async () => {
      const r = await fetch(`${s.url}/api/.well-known/sign-in-exp`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      if (!r.ok) return null;
      const { socialConnectors = [] } = await r.json();
      return ["phone", ...["google", "apple"].filter((m) => socialConnectors.some((c) => c.target === m))];
    };
    status = { url: s.url, at: Date.now(), methods: read().catch(() => null) };
  }
  return status.methods;
};

/** Exchanges the one-time code. Returns the verified identity and keeps the refresh token. */
const exchangeCode = async ({ code, codeVerifier }) => {
  const s = requireSettings();
  let r;
  try {
    r = await tokenRequest(s, {
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      redirect_uri: s.redirectUri,
    });
  } catch {
    throw new AfrisoftError("unavailable");
  }
  const body = await r.json().catch(() => ({}));
  if (r.status >= 500) throw new AfrisoftError("unavailable");
  if (!r.ok) throw new AfrisoftError(body.error === "invalid_grant" ? "invalid_code" : "misconfigured");
  if (!body.id_token || !body.refresh_token) throw new AfrisoftError("misconfigured");

  let claims;
  try {
    claims = await verifyIdToken(s, body.id_token);
  } catch (err) {
    throw err instanceof AfrisoftError ? err : new AfrisoftError("unavailable");
  }
  // Access withdrawn since the last check? Record it before the old token is replaced,
  // or a thief's sessions would stay open. revoked_at is never cleared.
  const previous = await pool.query("SELECT refresh_token FROM compte_afrisoft WHERE sub = $1", [claims.sub]);
  if (previous.rows[0]?.refresh_token) await refreshAccess(claims.sub, previous.rows[0].refresh_token);
  await pool.query(
    `INSERT INTO compte_afrisoft (sub, refresh_token, checked_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (sub) DO UPDATE SET
       refresh_token = EXCLUDED.refresh_token, checked_at = NOW(), check_started_at = NULL`,
    [claims.sub, encrypt(body.refresh_token)]
  );
  return {
    sub: claims.sub,
    phone: claims.phone_number_verified === true ? claims.phone_number : null,
    name: claims.name || null,
    external: await readExternalIds(s, body.access_token, claims.sub),
  };
};

const signTicket = (identity) =>
  jwt.sign({ phone: identity.phone, name: identity.name, external: identity.external }, derivedKey("ticket"), {
    subject: identity.sub,
    expiresIn: TICKET_TTL_SECONDS,
  });

const readTicket = (ticket) => {
  try {
    const t = jwt.verify(String(ticket || ""), derivedKey("ticket"), { algorithms: ["HS256"] });
    return { sub: t.sub, phone: t.phone, name: t.name, external: t.external };
  } catch {
    throw new AfrisoftError("ticket_expired");
  }
};

/**
 * What to do with a verified identity. `found`: accounts with the same number, Google or Apple.
 * Two accounts are never merged on a phone number alone: operators give old numbers to new people.
 * `proof`: same Google or Apple, or a session of that very account.
 */
const decideLink = ({ identity, linkedUser, found, foundSub, lastActivity, consent, proof, now = Date.now() }) => {
  if (linkedUser) return "login";
  if (!identity.phone) return "phone_not_verified";
  // Without this answer we could open a second account for the same person.
  if (!identity.external) return "unavailable";
  if (found.length === 0) return "create";
  if (found.length > 1) return "several_accounts";
  if (foundSub && foundSub !== identity.sub) return "support";
  const days = lastActivity ? (now - new Date(lastActivity).getTime()) / 86_400_000 : Infinity;
  if (days > STALE_ACCOUNT_DAYS && proof !== true) return "proof_required";
  return consent === true ? "link" : "consent_required";
};

/** Central service answered that access was withdrawn: end the sessions opened before now. */
const refreshAccess = async (sub, stored) => {
  const s = settings();
  if (!s) return;
  let r;
  try {
    r = await tokenRequest(s, { grant_type: "refresh_token", refresh_token: decrypt(stored) });
  } catch {
    return; // Outage: sessions stay open. SOS must never depend on the central service.
  }
  const body = await r.json().catch(() => ({}));
  if (r.ok) {
    // Only if no newer sign-in replaced the token meanwhile.
    await pool.query(
      `UPDATE compte_afrisoft SET checked_at = NOW(), check_started_at = NULL,
         refresh_token = $3 WHERE sub = $1 AND refresh_token = $2`,
      [sub, stored, body.refresh_token ? encrypt(body.refresh_token) : stored]
    );
  } else if (body.error === "invalid_grant") {
    await pool.query(
      `UPDATE compte_afrisoft SET revoked_at = NOW(), check_started_at = NULL
       WHERE sub = $1 AND refresh_token = $2`,
      [sub, stored]
    );
  } else {
    console.error("compte afrisoft check:", r.status, body.error || "");
  }
};

/**
 * False when this session was opened through a Compte AfriSoft whose access was withdrawn.
 * The central check runs in the background, so no request (SOS included) waits for it.
 */
const isSessionAllowed = async (decoded) => {
  if (!decoded?.afs) return true;
  try {
    const { rows } = await pool.query(
      `SELECT revoked_at, checked_at < NOW() - INTERVAL '${CHECK_EVERY}' AS due
       FROM compte_afrisoft WHERE sub = $1`,
      [decoded.afs]
    );
    const row = rows[0];
    if (!row) return false;
    if (row.revoked_at && decoded.iat < Math.floor(new Date(row.revoked_at).getTime() / 1000)) return false;
    if (row.due) {
      // One check at a time, across all requests and servers.
      const claimed = await pool.query(
        `UPDATE compte_afrisoft SET check_started_at = NOW()
         WHERE sub = $1 AND checked_at < NOW() - INTERVAL '${CHECK_EVERY}'
           AND (check_started_at IS NULL OR check_started_at < NOW() - INTERVAL '${RETRY_AFTER}')
         RETURNING refresh_token`,
        [decoded.afs]
      );
      if (claimed.rows[0]) {
        refreshAccess(decoded.afs, claimed.rows[0].refresh_token).catch((err) =>
          console.error("compte afrisoft check:", err.message)
        );
      }
    }
    return true;
  } catch (err) {
    console.error("compte afrisoft session:", err.message);
    return true;
  }
};

module.exports = {
  AfrisoftError,
  settings,
  openMethods,
  exchangeCode,
  signTicket,
  readTicket,
  decideLink,
  isSessionAllowed,
};
