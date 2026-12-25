const { pool } = require("../config/database");
const { normalizePhone } = require("../utils/phone");
const afrisoft = require("../services/compteAfrisoft");
const {
  createSessionToken,
  findUserByPhone,
  platformAdminPhone,
  publicSessionUser,
  uniquePseudo,
} = require("./authController");
const { isStaffRole } = require("../services/appSettings");

const APP_LINK = "safealert://afrisoft";

const ERRORS = {
  disabled: [404, "Le Compte AfriSoft n'est pas disponible."],
  invalid_code: [401, "Connexion expirée. Recommencez."],
  invalid_token: [401, "Connexion refusée. Recommencez."],
  ticket_expired: [401, "Délai dépassé. Recommencez la connexion."],
  phone_not_verified: [403, "Votre numéro n'est pas vérifié sur le Compte AfriSoft."],
  support: [409, "Ce numéro est déjà lié à un autre Compte AfriSoft. Contactez l'assistance."],
  staff: [403, "Les comptes de l'équipe se connectent par code SMS."],
  inactive: [403, "Ce compte a été désactivé."],
  proof_required: [
    409,
    "Votre compte SafeAlert n'a pas servi depuis longtemps. Connectez-vous d'abord comme d'habitude, puis liez votre Compte AfriSoft.",
  ],
  consent_required: [409, "Un compte SafeAlert existe déjà avec ce numéro. Voulez-vous le lier à votre Compte AfriSoft ?"],
  unavailable: [503, "Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS."],
  misconfigured: [503, "Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS."],
};

const fail = (res, err) => {
  const known = err instanceof afrisoft.AfrisoftError && ERRORS[err.code];
  if (!known || err.code === "misconfigured") console.error("compte afrisoft:", err.code || err.message);
  if (!known) return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  return res.status(known[0]).json({ error: known[1], code: err.code });
};

const lastActivity = async (user) => {
  const r = await pool.query(
    `SELECT GREATEST(u.last_seen_at, MAX(d.last_seen_at)) AS at
     FROM users u LEFT JOIN user_devices d ON d.user_id = u.id
     WHERE u.id = $1 GROUP BY u.id`,
    [user.id]
  );
  return r.rows[0]?.at || null;
};

const resolveUser = async (identity, { consent, proofUserId }) => {
  const linked = await pool.query(
    `SELECT u.* FROM compte_afrisoft c JOIN users u ON u.id = c.user_id WHERE c.sub = $1`,
    [identity.sub]
  );
  const phone = identity.phone ? normalizePhone(identity.phone) : null;
  const phoneUser = !linked.rows[0] && phone ? await findUserByPhone(phone) : null;
  const target = linked.rows[0] || phoneUser;
  // Team accounts keep their own sign-in: a central account must not open the admin side.
  if ((target && isStaffRole(target.role)) || (!target && phone && phone === platformAdminPhone())) {
    throw new afrisoft.AfrisoftError("staff");
  }
  if (target && target.is_active === false) throw new afrisoft.AfrisoftError("inactive");

  const existing = phoneUser
    ? await pool.query("SELECT sub FROM compte_afrisoft WHERE user_id = $1", [phoneUser.id])
    : { rows: [] };
  const action = afrisoft.decideLink({
    identity: { ...identity, phone },
    linkedUser: linked.rows[0],
    phoneUser,
    phoneUserSub: existing.rows[0]?.sub,
    lastActivity: phoneUser ? await lastActivity(phoneUser) : null,
    consent,
    proof: Boolean(phoneUser && proofUserId === phoneUser.id),
  });

  if (action === "login") return { user: linked.rows[0], isNew: false };
  if (action === "link") {
    await pool.query("UPDATE compte_afrisoft SET user_id = $2 WHERE sub = $1", [identity.sub, phoneUser.id]);
    return { user: phoneUser, isNew: false };
  }
  if (action === "create") {
    const pseudo = await uniquePseudo(identity.name);
    // One statement: no user without its link.
    const created = await pool.query(
      `WITH u AS (
         INSERT INTO users (phone, pseudo, role) VALUES ($1, $2, 'citizen') RETURNING *
       ), l AS (
         INSERT INTO compte_afrisoft (sub, user_id) SELECT $3, id FROM u
         ON CONFLICT (sub) DO UPDATE SET user_id = EXCLUDED.user_id
       )
       SELECT * FROM u`,
      [phone, pseudo, identity.sub]
    );
    return { user: created.rows[0], isNew: true };
  }
  throw new afrisoft.AfrisoftError(action);
};

const openSession = async (req, res, { user, isNew }, sub) => {
  const { device_id, device_label, fcm_token } = req.body || {};
  const { token, deviceId } = await createSessionToken(user, {
    deviceId: device_id,
    deviceLabel: device_label,
    fcmToken: fcm_token,
    afrisoftSub: sub,
  });
  return res.json({ token, deviceId, isNew, needsPinSetup: true, user: publicSessionUser(user) });
};

/** What the app needs to open the sign-in page. */
const getConfig = (_req, res) => {
  const s = afrisoft.settings();
  if (!s) return res.json({ enabled: false });
  return res.json({
    enabled: true,
    authorizeUrl: `${s.issuer}/auth`,
    clientId: s.clientId,
    redirectUri: s.redirectUri,
    scope: "openid profile phone offline_access",
  });
};

/** The sign-in page comes back here; the browser then reopens the app. */
const callback = (req, res) => {
  const out = new URLSearchParams();
  for (const k of ["code", "state", "error"]) {
    if (typeof req.query[k] === "string") out.set(k, req.query[k].slice(0, 512));
  }
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  return res.redirect(302, `${APP_LINK}?${out}`);
};

const login = async (req, res) => {
  let identity;
  try {
    const { code, codeVerifier } = req.body || {};
    if (typeof code !== "string" || !code || typeof codeVerifier !== "string" || codeVerifier.length < 43) {
      throw new afrisoft.AfrisoftError(afrisoft.settings() ? "invalid_code" : "disabled");
    }
    identity = await afrisoft.exchangeCode({ code, codeVerifier });
    return await openSession(req, res, await resolveUser(identity, {}), identity.sub);
  } catch (err) {
    if (identity && (err.code === "consent_required" || err.code === "proof_required")) {
      const [status, error] = ERRORS[err.code];
      return res.status(status).json({ error, code: err.code, ticket: afrisoft.signTicket(identity) });
    }
    return fail(res, err);
  }
};

/** Links an existing account, with the person's consent. A signed-in session is the proof. */
const link = async (req, res) => {
  try {
    if (!afrisoft.settings()) throw new afrisoft.AfrisoftError("disabled");
    const identity = afrisoft.readTicket(req.body?.ticket);
    const result = await resolveUser(identity, {
      consent: req.body?.consent === true,
      proofUserId: req.userId || null,
    });
    return await openSession(req, res, result, identity.sub);
  } catch (err) {
    return fail(res, err);
  }
};

module.exports = { getConfig, callback, login, link };
