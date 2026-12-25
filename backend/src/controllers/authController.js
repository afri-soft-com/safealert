const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { sendSMS, isSMSConfigured } = require("../services/sms");
const { sanitizeSmsPourSerdiPay } = require("../services/smsSanitize");
const { normalizePhone, phoneLookupVariants } = require("../utils/phone");
const { log } = require("../utils/logger");
const { incrPhoneOtp } = require("../config/redis");
const { otpPhoneLimit } = require("../config/features");
const { writeAudit } = require("../services/audit");
const { verifyGoogleIdToken } = require("../services/googleAuth");
const { verifyAppleIdentityToken } = require("../services/appleAuth");

const promoteIfPlatformAdminPhone = async (user) => {
  const adminPhone = (process.env.PLATFORM_ADMIN_PHONE || "").trim();
  const normalizedAdmin = normalizePhone(adminPhone);
  if (!user || !normalizedAdmin) return user;
  if (normalizePhone(user.phone) !== normalizedAdmin) return user;
  if (user.role === "platform_admin") return user;
  const promoted = await pool.query(
    `UPDATE users SET role = 'platform_admin', updated_at = NOW() WHERE id = $1 RETURNING *`,
    [user.id]
  );
  return promoted.rows[0] || { ...user, role: "platform_admin" };
};

const createSessionToken = async (user, { deviceId, deviceLabel, fcmToken, afrisoftSub } = {}) => {
  const jti = crypto.randomUUID();
  const resolvedDeviceId = deviceId || crypto.randomUUID();
  const token = jwt.sign(
    {
      userId: user.id,
      role: user.role,
      jti,
      deviceId: resolvedDeviceId,
      ...(afrisoftSub ? { afs: afrisoftSub } : {}),
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "30d" }
  );

  try {
    await pool.query(
      `INSERT INTO user_devices (user_id, device_id, device_label, session_jti, fcm_token, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (user_id, device_id) DO UPDATE SET
         session_jti = EXCLUDED.session_jti,
         device_label = COALESCE(EXCLUDED.device_label, user_devices.device_label),
         fcm_token = COALESCE(EXCLUDED.fcm_token, user_devices.fcm_token),
         revoked_at = NULL,
         last_seen_at = NOW()`,
      [user.id, resolvedDeviceId, deviceLabel || null, jti, fcmToken || null]
    );
  } catch (err) {
    console.error("createSessionToken device upsert:", err.message);
  }

  return { token, deviceId: resolvedDeviceId, jti };
};

const publicSessionUser = (user) => ({
  id: user.id,
  phone: user.phone ?? null,
  email: user.email ?? null,
  pseudo: user.pseudo,
  role: user.role,
  sector_name: user.sector_name ?? null,
  is_discreet_mode: user.is_discreet_mode ?? false,
  share_presence: user.share_presence ?? true,
  sos_notify_groups: user.sos_notify_groups ?? true,
});

const sanitizePseudo = (name) => {
  const raw = String(name || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 50);
  return raw || "Citoyen";
};

const uniquePseudo = async (base) => {
  const root = sanitizePseudo(base);
  for (let i = 0; i < 10; i++) {
    const candidate =
      i === 0 ? root : `${root.slice(0, 40)}-${crypto.randomBytes(2).toString("hex")}`.slice(0, 50);
    const exists = await pool.query("SELECT 1 FROM users WHERE pseudo = $1 LIMIT 1", [candidate]);
    if (exists.rows.length === 0) return candidate;
  }
  return `Citoyen-${crypto.randomUUID().slice(0, 8)}`;
};

// 15 minutes: SMS often reach phones in DRC several minutes late.
const OTP_TTL_SECONDS = 15 * 60;
/** Tries allowed per code, from any IP. After that a new code is needed. */
const OTP_MAX_ATTEMPTS = 5;
const OTP_PHONE_MAX = Number(process.env.OTP_PHONE_MAX_PER_WINDOW || 5);
const ERR_PSEUDO_REQUIRED = "Pseudo requis pour créer un compte";
const ERR_NO_ACCOUNT =
  "Aucun compte pour ce numéro. Cochez « Nouveau compte » pour vous inscrire.";

/**
 * Latest usable code for this phone. Counts the try in the same statement, before the
 * code is compared, so parallel requests cannot get more than OTP_MAX_ATTEMPTS tries.
 */
const takeOtpAttempt = (phone) =>
  pool.query(
    `UPDATE otp_codes SET attempts = attempts + 1
     WHERE id = (
       SELECT id FROM otp_codes
       WHERE phone = $1 AND used_at IS NULL AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1
     ) AND used_at IS NULL AND attempts < $2
     RETURNING id, code_hash`,
    [phone, OTP_MAX_ATTEMPTS]
  );

const isTruthyFlag = (v) => v === true || v === "true" || v === 1 || v === "1";
const isFalsyFlag = (v) => v === false || v === "false" || v === 0 || v === "0";

/** Login vs register: explicit flag, else presence of `pseudo` (legacy clients). */
const parseIsNewAccount = (body = {}) => {
  const v = body.isNewAccount ?? body.is_new ?? body.is_new_account;
  if (isTruthyFlag(v)) return true;
  if (isFalsyFlag(v)) return false;
  return Object.prototype.hasOwnProperty.call(body, "pseudo");
};

const platformAdminPhone = () =>
  normalizePhone((process.env.PLATFORM_ADMIN_PHONE || "").trim());

const findUserByPhone = async (phone) => {
  const variants = phoneLookupVariants(phone);
  if (variants.length === 0) return null;
  const result = await pool.query("SELECT * FROM users WHERE phone = ANY($1::text[]) LIMIT 1", [
    variants,
  ]);
  return result.rows[0] || null;
};

/**
 * Temporary OTP bypass for admin / client testing without reliable SMS.
 * SECURITY: never enable by default. Only when ALLOW_DEV_OTP=true
 * (or OTP_BYPASS_ENABLED=true). When set, ALWAYS return/log `devCode`
 * even if SMS providers are also configured (SMS may still be attempted).
 * DISABLE as soon as AfriSoft hub SMS delivery works — otherwise OTP leaks
 * in API responses + logs.
 */
const isDevOtpBypassEnabled = () =>
  process.env.ALLOW_DEV_OTP === "true" ||
  process.env.OTP_BYPASS_ENABLED === "true";

/**
 * Expose OTP in API/logs when:
 * - ALLOW_DEV_OTP / OTP_BYPASS_ENABLED is true (incl. production + SMS on), OR
 * - non-production and SMS is not configured
 */
const shouldExposeDevOtp = () =>
  isDevOtpBypassEnabled() ||
  (process.env.NODE_ENV !== "production" && !isSMSConfigured());

const requestCode = async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: "Numéro de téléphone invalide" });

  try {
    if (otpPhoneLimit()) {
      const count = await incrPhoneOtp(phone);
      if (count !== null && count > OTP_PHONE_MAX) {
        return res.status(429).json({
          error: "Trop de codes demandés pour ce numéro, réessayez dans 15 minutes",
        });
      }
      // Fallback DB si Redis absent
      if (count === null) {
        const recent = await pool.query(
          `SELECT COUNT(*)::int AS n FROM otp_codes
           WHERE phone = $1 AND created_at > NOW() - INTERVAL '15 minutes'`,
          [phone]
        );
        if ((recent.rows[0]?.n ?? 0) >= OTP_PHONE_MAX) {
          return res.status(429).json({
            error: "Trop de codes demandés pour ce numéro, réessayez dans 15 minutes",
          });
        }
      }
    }

    // Invalider les codes non utilisés (conserver l'historique pour le rate-limit téléphone)
    await pool.query(
      `UPDATE otp_codes SET used_at = NOW()
       WHERE phone = $1 AND used_at IS NULL`,
      [phone]
    );
    await pool.query(
      "DELETE FROM otp_codes WHERE expires_at < NOW() - INTERVAL '1 hour'"
    );

    // Prefer random OTP; optional OTP_BYPASS_CODE only when bypass flag is on
    const bypassFixed =
      isDevOtpBypassEnabled() && process.env.OTP_BYPASS_CODE
        ? String(process.env.OTP_BYPASS_CODE).replace(/\D/g, "").slice(0, 6)
        : "";
    // App Store / Play review: fixed OTP for one dedicated phone only (no global leak)
    const reviewPhone = normalizePhone(
      (process.env.APP_STORE_REVIEW_PHONE || "").trim()
    );
    const reviewOtp = String(process.env.APP_STORE_REVIEW_OTP || "")
      .replace(/\D/g, "")
      .slice(0, 6);
    const reviewFixed =
      reviewPhone && reviewOtp.length === 6 && phone === reviewPhone
        ? reviewOtp
        : "";
    const code =
      reviewFixed.length === 6
        ? reviewFixed
        : bypassFixed.length === 6
          ? bypassFixed
          : String(crypto.randomInt(100000, 1000000));
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000);

    await pool.query(
      "INSERT INTO otp_codes (phone, code_hash, expires_at) VALUES ($1, $2, $3)",
      [phone, codeHash, expiresAt]
    );

    // Plain GSM text — SerdiPay rejects `<#>`, `@host #hash`, and sentence punctuation.
    // Autofill: Android SMS User Consent + iOS AutofillHints.oneTimeCode (no WebOTP lines).
    const otpMessage = sanitizeSmsPourSerdiPay(
      `SafeAlert ${code} est votre code Valide 15 min`
    );

    let smsSent = false;
    let smsFailed = false;
    try {
      const smsResult = await sendSMS(phone, otpMessage);
      if (smsResult && !smsResult.simulated && !smsResult.failed) {
        smsSent = true;
      } else if (isSMSConfigured()) {
        // Providers configured but fell through to simulation / failed flag.
        smsFailed = true;
      }
    } catch (smsErr) {
      smsFailed = true;
      console.error("requestCode SMS error (continuing):", smsErr.message || smsErr);
    }

    // Outside production a failed SMS still shows the code (local testing).
    // In production it never does: whoever asks for a code for someone else's
    // number would get into that account.
    const isProd = process.env.NODE_ENV === "production";
    const exposeDevOtp = shouldExposeDevOtp() || (smsFailed && !isProd);

    if (smsFailed && isProd && !exposeDevOtp && !reviewFixed) {
      await pool.query(
        `UPDATE otp_codes SET used_at = NOW()
         WHERE phone = $1 AND used_at IS NULL`,
        [phone]
      );
      return res.status(503).json({
        error: "Le SMS n'a pas pu être envoyé. Réessayez dans quelques minutes.",
        smsEnvoye: false,
      });
    }

    if (exposeDevOtp) {
      const smsNote = smsFailed
        ? "SMS hub/provider en échec — code exposé à l'écran (mode dégradé)."
        : isSMSConfigured()
          ? "SMS aussi configuré — code exposé via ALLOW_DEV_OTP (désactiver dès que SMS fiable)."
          : "SMS non configuré — bypass temporaire (ALLOW_DEV_OTP).";
      console.warn("");
      console.warn("══════════════════════════════════════════════");
      console.warn(`  [DEV OTP] ${phone} → ${code}  (valide 15 min)`);
      console.warn(`  ${smsNote}`);
      if (!smsFailed) {
        console.warn("  DÉSACTIVER ALLOW_DEV_OTP / OTP_BYPASS_CODE en prod réelle.");
      }
      console.warn("══════════════════════════════════════════════");
      console.warn("");
      log(`[DEV OTP] ${phone} → ${code}`);
    }

    const payload = {
      message: smsSent ? "Code envoyé" : smsFailed ? "SMS indisponible — code affiché" : "Code envoyé",
      expiresIn: OTP_TTL_SECONDS,
      smsEnvoye: smsSent,
    };
    if (exposeDevOtp) {
      payload.devCode = code;
      payload.codeOtp = code;
    }

    return res.json(payload);
  } catch (err) {
    console.error("requestCode error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const verifyCode = async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const { code, pseudo } = req.body;
  if (!phone || !code) {
    return res.status(400).json({ error: "Téléphone et code requis" });
  }

  try {
    const otpResult = await takeOtpAttempt(phone);

    if (otpResult.rows.length === 0) {
      return res.status(401).json({ error: "Code invalide ou expiré" });
    }

    const otpRow = otpResult.rows[0];
    const valid = await bcrypt.compare(String(code), otpRow.code_hash);
    if (!valid) {
      return res.status(401).json({ error: "Code invalide ou expiré" });
    }

    // Resolve user before consuming OTP so a missing pseudo / unknown phone
    // can be retried with the same code (admin-web and mobile first-login).
    let user = await findUserByPhone(phone);
    const isNewAccount = parseIsNewAccount(req.body);
    const pseudoTrimmed = pseudo != null ? String(pseudo).trim() : "";
    const isAdminNumber = phone === platformAdminPhone();

    if (!user) {
      // Superadmin phone always logs in (no pseudo, no « Nouveau compte »).
      if (isAdminNumber) {
        await pool.query("UPDATE otp_codes SET used_at = NOW() WHERE id = $1", [otpRow.id]);
        const created = await pool.query(
          "INSERT INTO users (phone, pseudo, role) VALUES ($1, $2, $3) RETURNING *",
          [phone, pseudoTrimmed || "Admin", "platform_admin"]
        );
        user = created.rows[0];
      } else if (!isNewAccount) {
        return res.status(404).json({ error: ERR_NO_ACCOUNT });
      } else if (!pseudoTrimmed) {
        return res.status(400).json({ error: ERR_PSEUDO_REQUIRED });
      } else {
        await pool.query("UPDATE otp_codes SET used_at = NOW() WHERE id = $1", [otpRow.id]);
        const created = await pool.query(
          "INSERT INTO users (phone, pseudo, role) VALUES ($1, $2, $3) RETURNING *",
          [phone, pseudoTrimmed, "citizen"]
        );
        user = created.rows[0];
      }
    } else {
      await pool.query("UPDATE otp_codes SET used_at = NOW() WHERE id = $1", [otpRow.id]);
    }

    user = await promoteIfPlatformAdminPhone(user);

    const { device_id, device_label, fcm_token } = req.body || {};
    const { token, deviceId } = await createSessionToken(user, {
      deviceId: device_id,
      deviceLabel: device_label,
      fcmToken: fcm_token,
    });

    return res.json({
      token,
      deviceId,
      user: publicSessionUser(user),
    });
  } catch (err) {
    console.error("verifyCode error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const googleAuthErrorStatus = (code) => {
  switch (code) {
    case "not_configured":
      return 503;
    case "bad_aud":
    case "unverified_email":
    case "invalid_token":
      return 401;
    default:
      return 401;
  }
};

const googleAuthErrorMessage = (code) => {
  switch (code) {
    case "not_configured":
      return "Connexion Google non configurée sur le serveur.";
    case "bad_aud":
      return "Identifiant Google non autorisé pour cette application.";
    case "unverified_email":
      return "L'adresse e-mail Google n'est pas vérifiée.";
    case "invalid_token":
      return "Connexion Google refusée. Réessayez.";
    default:
      return "Connexion Google impossible. Réessayez.";
  }
};

const appleAuthErrorStatus = (code) => {
  switch (code) {
    case "not_configured":
      return 503;
    case "bad_aud":
    case "invalid_token":
    case "unknown_kid":
      return 401;
    case "jwks_unavailable":
    case "jwks_empty":
      return 502;
    default:
      return 401;
  }
};

const appleAuthErrorMessage = (code) => {
  switch (code) {
    case "not_configured":
      return "Connexion Apple non configurée sur le serveur.";
    case "bad_aud":
      return "Identifiant Apple non autorisé pour cette application.";
    case "invalid_token":
    case "unknown_kid":
      return "Connexion Apple refusée. Réessayez.";
    default:
      return "Connexion Apple impossible. Réessayez.";
  }
};

/**
 * POST /api/auth/apple { identityToken, fullName? }
 * Sign in with Apple (App Store 4.8 when Google is offered).
 */
const appleLogin = async (req, res) => {
  const identityToken = String(
    req.body?.identityToken || req.body?.identity_token || ""
  ).trim();
  const displayName = String(req.body?.fullName || req.body?.nom || "").trim() || null;
  if (!identityToken) {
    return res.status(400).json({ error: "Jeton Apple requis" });
  }

  try {
    const profil = await verifyAppleIdentityToken(identityToken, displayName);
    const appleId = String(profil.appleId);
    const email = profil.email ? String(profil.email).trim().toLowerCase() : null;
    const name = profil.name || (email ? email.split("@")[0] : "Citoyen");

    let isNew = false;
    let user = null;

    const byApple = await pool.query("SELECT * FROM users WHERE apple_id = $1 LIMIT 1", [appleId]);
    user = byApple.rows[0] || null;

    if (!user && email) {
      const byEmail = await pool.query("SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1", [email]);
      user = byEmail.rows[0] || null;
      if (user) {
        if (user.apple_id && user.apple_id !== appleId) {
          return res.status(409).json({
            error: "Cet e-mail est déjà lié à un autre compte Apple.",
          });
        }
        const linked = await pool.query(
          `UPDATE users SET
             apple_id = COALESCE(apple_id, $1),
             email = COALESCE(email, $2),
             updated_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [appleId, email, user.id]
        );
        user = linked.rows[0] || user;
      }
    }

    if (!user) {
      const pseudo = await uniquePseudo(name);
      const created = await pool.query(
        `INSERT INTO users (phone, pseudo, role, email, apple_id)
         VALUES (NULL, $1, 'citizen', $2, $3)
         RETURNING *`,
        [pseudo, email, appleId]
      );
      user = created.rows[0];
      isNew = true;
    } else if (email && !user.email) {
      const updated = await pool.query(
        `UPDATE users SET email = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [email, user.id]
      );
      user = updated.rows[0] || user;
    }

    const { device_id, device_label, fcm_token } = req.body || {};
    const { token, deviceId } = await createSessionToken(user, {
      deviceId: device_id,
      deviceLabel: device_label,
      fcmToken: fcm_token,
    });

    return res.json({
      token,
      deviceId,
      isNew,
      needsPinSetup: true,
      user: publicSessionUser(user),
    });
  } catch (err) {
    if (err && err.code) {
      return res.status(appleAuthErrorStatus(err.code)).json({
        error: appleAuthErrorMessage(err.code),
        code: err.code,
      });
    }
    console.error("appleLogin error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

/**
 * POST /api/auth/google { idToken }
 * Verifies Google ID token, finds or creates a citizen user, issues SafeAlert JWT.
 * Never auto-promotes to admin/platform_admin.
 */
const googleLogin = async (req, res) => {
  const idToken = String(req.body?.idToken || req.body?.id_token || "").trim();
  if (!idToken) {
    return res.status(400).json({ error: "Jeton Google requis" });
  }

  try {
    const payload = await verifyGoogleIdToken(idToken);
    const googleId = String(payload.sub);
    const email = payload.email ? String(payload.email).trim().toLowerCase() : null;
    const displayName = payload.name || payload.given_name || (email ? email.split("@")[0] : "Citoyen");

    let isNew = false;
    let user = null;

    const byGoogle = await pool.query("SELECT * FROM users WHERE google_id = $1 LIMIT 1", [googleId]);
    user = byGoogle.rows[0] || null;

    if (!user && email) {
      const byEmail = await pool.query("SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1", [email]);
      user = byEmail.rows[0] || null;
      if (user) {
        if (user.google_id && user.google_id !== googleId) {
          return res.status(409).json({
            error: "Cet e-mail est déjà lié à un autre compte Google.",
          });
        }
        const linked = await pool.query(
          `UPDATE users SET
             google_id = COALESCE(google_id, $1),
             email = COALESCE(email, $2),
             updated_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [googleId, email, user.id]
        );
        user = linked.rows[0] || user;
      }
    }

    if (!user) {
      const pseudo = await uniquePseudo(displayName);
      const created = await pool.query(
        `INSERT INTO users (phone, pseudo, role, email, google_id)
         VALUES (NULL, $1, 'citizen', $2, $3)
         RETURNING *`,
        [pseudo, email, googleId]
      );
      user = created.rows[0];
      isNew = true;
    } else if (email && !user.email) {
      const updated = await pool.query(
        `UPDATE users SET email = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
        [email, user.id]
      );
      user = updated.rows[0] || user;
    }

    // Do not promote via Google — platform_admin stays phone-based.
    const { device_id, device_label, fcm_token } = req.body || {};
    const { token, deviceId } = await createSessionToken(user, {
      deviceId: device_id,
      deviceLabel: device_label,
      fcmToken: fcm_token,
    });

    return res.json({
      token,
      deviceId,
      isNew,
      needsPinSetup: true,
      user: publicSessionUser(user),
    });
  } catch (err) {
    if (err && err.code) {
      return res.status(googleAuthErrorStatus(err.code)).json({
        error: googleAuthErrorMessage(err.code),
        code: err.code,
      });
    }
    console.error("googleLogin error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

/**
 * POST /api/auth/link-phone { phone, code } (authenticated)
 * Attaches a +243 number after SMS OTP so SOS SMS identity still works.
 */
const linkPhone = async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const { code } = req.body;
  if (!phone || !code) {
    return res.status(400).json({ error: "Téléphone et code requis" });
  }

  try {
    const me = await pool.query("SELECT * FROM users WHERE id = $1", [req.userId]);
    if (me.rows.length === 0) {
      return res.status(404).json({ error: "Utilisateur non trouvé" });
    }
    let user = me.rows[0];
    if (user.phone && normalizePhone(user.phone) === phone) {
      return res.json({ message: "Numéro déjà associé", user: publicSessionUser(user) });
    }
    if (user.phone) {
      return res.status(409).json({
        error: "Un numéro est déjà associé à ce compte.",
      });
    }

    const otpResult = await takeOtpAttempt(phone);
    if (otpResult.rows.length === 0) {
      return res.status(401).json({ error: "Code invalide ou expiré" });
    }
    const otpRow = otpResult.rows[0];
    const valid = await bcrypt.compare(String(code), otpRow.code_hash);
    if (!valid) {
      return res.status(401).json({ error: "Code invalide ou expiré" });
    }

    const taken = await findUserByPhone(phone);
    if (taken && taken.id !== req.userId) {
      return res.status(409).json({
        error: "Ce numéro est déjà utilisé par un autre compte.",
      });
    }

    await pool.query("UPDATE otp_codes SET used_at = NOW() WHERE id = $1", [otpRow.id]);
    const updated = await pool.query(
      `UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [phone, req.userId]
    );
    user = updated.rows[0];
    user = await promoteIfPlatformAdminPhone(user);

    return res.json({
      message: "Numéro associé",
      user: publicSessionUser(user),
    });
  } catch (err) {
    console.error("linkPhone error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const getProfile = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, phone, email, google_id, pseudo, role, sector_name, avatar_url, is_discreet_mode, share_presence,
              sos_notify_groups, last_seen_at, created_at
       FROM users WHERE id = $1`,
      [req.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "Utilisateur non trouvé" });
    return res.json(result.rows[0]);
  } catch (err) {
    console.error("getProfile error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const updateProfile = async (req, res) => {
  const { pseudo, avatar_url, is_discreet_mode, share_presence, sos_notify_groups } = req.body;
  try {
    const result = await pool.query(
      `UPDATE users SET
        pseudo = COALESCE($1, pseudo),
        avatar_url = COALESCE($2, avatar_url),
        is_discreet_mode = COALESCE($3, is_discreet_mode),
        share_presence = COALESCE($4, share_presence),
        sos_notify_groups = COALESCE($5, sos_notify_groups),
        updated_at = NOW()
       WHERE id = $6 RETURNING id, phone, pseudo, role, avatar_url, is_discreet_mode, share_presence, sos_notify_groups`,
      [pseudo, avatar_url, is_discreet_mode, share_presence, sos_notify_groups, req.userId]
    );
    return res.json(result.rows[0]);
  } catch (err) {
    console.error("updateProfile error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const updatePosition = async (req, res) => {
  const { lat, lng } = req.body;
  if (lat == null || lng == null) {
    return res.status(400).json({ error: "Latitude et longitude requises" });
  }
  try {
    const userRes = await pool.query("SELECT share_presence FROM users WHERE id = $1", [req.userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: "Utilisateur non trouvé" });
    }
    if (userRes.rows[0].share_presence === false) {
      return res.json({ message: "Partage de présence désactivé" });
    }

    await pool.query(
      `UPDATE users SET last_lat = $1, last_lng = $2, last_seen_at = NOW(), updated_at = NOW()
       WHERE id = $3`,
      [lat, lng, req.userId]
    );
    return res.json({ message: "Position mise à jour" });
  } catch (err) {
    console.error("updatePosition error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const updateFCMToken = async (req, res) => {
  const { fcm_token, device_id, device_label, apns_token } = req.body;
  if (!fcm_token) return res.status(400).json({ error: "FCM token requis" });
  const apns =
    typeof apns_token === "string" && apns_token.trim().length >= 32
      ? apns_token.trim().replace(/\s/g, "")
      : null;
  try {
    await pool.query("UPDATE users SET fcm_token = $1, updated_at = NOW() WHERE id = $2", [
      fcm_token,
      req.userId,
    ]);

    const deviceId = device_id || req.deviceId || crypto.randomUUID();
    try {
      await pool.query(
        `INSERT INTO user_devices (user_id, device_id, device_label, session_jti, fcm_token, apns_token, last_seen_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (user_id, device_id) DO UPDATE SET
           fcm_token = EXCLUDED.fcm_token,
           apns_token = COALESCE(EXCLUDED.apns_token, user_devices.apns_token),
           device_label = COALESCE(EXCLUDED.device_label, user_devices.device_label),
           session_jti = COALESCE(EXCLUDED.session_jti, user_devices.session_jti),
           last_seen_at = NOW(),
           revoked_at = NULL`,
        [req.userId, deviceId, device_label || null, req.sessionJti || null, fcm_token, apns]
      );
    } catch (devErr) {
      // Pre-migrate DBs without apns_token: upsert FCM only.
      console.error("updateFCMToken device upsert:", devErr.message);
      try {
        await pool.query(
          `INSERT INTO user_devices (user_id, device_id, device_label, session_jti, fcm_token, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (user_id, device_id) DO UPDATE SET
             fcm_token = EXCLUDED.fcm_token,
             device_label = COALESCE(EXCLUDED.device_label, user_devices.device_label),
             session_jti = COALESCE(EXCLUDED.session_jti, user_devices.session_jti),
             last_seen_at = NOW(),
             revoked_at = NULL`,
          [req.userId, deviceId, device_label || null, req.sessionJti || null, fcm_token]
        );
      } catch (fallbackErr) {
        console.error("updateFCMToken device fallback:", fallbackErr.message);
      }
    }

    return res.json({ message: "Token mis à jour", deviceId, apns: Boolean(apns) });
  } catch (err) {
    console.error("updateFCMToken error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const listDevices = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, device_id, device_label, last_seen_at, created_at,
              (session_jti = $2) AS is_current
       FROM user_devices
       WHERE user_id = $1 AND revoked_at IS NULL
       ORDER BY last_seen_at DESC NULLS LAST`,
      [req.userId, req.sessionJti || ""]
    );
    return res.json({ data: result.rows });
  } catch (err) {
    console.error("listDevices error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

/** Revoke all sessions except optionally the current one. */
const revokeAllSessions = async (req, res) => {
  const keepCurrent = req.body?.keep_current !== false;
  try {
    if (keepCurrent && req.sessionJti) {
      await pool.query(
        `UPDATE user_devices SET revoked_at = NOW(), fcm_token = NULL
         WHERE user_id = $1 AND (session_jti IS DISTINCT FROM $2) AND revoked_at IS NULL`,
        [req.userId, req.sessionJti]
      );
    } else {
      await pool.query(
        `UPDATE user_devices SET revoked_at = NOW(), fcm_token = NULL
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [req.userId]
      );
      await pool.query(`UPDATE users SET fcm_token = NULL, updated_at = NOW() WHERE id = $1`, [
        req.userId,
      ]);
    }
    await writeAudit({
      actorId: req.userId,
      action: "sessions.revoke_all",
      entityType: "user",
      entityId: req.userId,
      ip: req.ip,
      metadata: { keepCurrent },
    });
    return res.json({
      message: keepCurrent
        ? "Autres appareils déconnectés"
        : "Tous les appareils ont été déconnectés",
    });
  } catch (err) {
    console.error("revokeAllSessions error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const revokeDevice = async (req, res) => {
  const { deviceId } = req.params;
  try {
    const result = await pool.query(
      `UPDATE user_devices SET revoked_at = NOW(), fcm_token = NULL
       WHERE user_id = $1 AND device_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [req.userId, deviceId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Appareil introuvable" });
    }
    return res.json({ message: "Appareil déconnecté" });
  } catch (err) {
    console.error("revokeDevice error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

const deleteAccount = async (req, res) => {
  try {
    await pool.query("DELETE FROM otp_codes WHERE phone = (SELECT phone FROM users WHERE id = $1)", [req.userId]);
    await pool.query("DELETE FROM incidents WHERE user_id = $1", [req.userId]);
    await pool.query("DELETE FROM trust_contacts WHERE user_id = $1 OR contact_phone = (SELECT phone FROM users WHERE id = $1)", [req.userId]);
    await pool.query("DELETE FROM user_devices WHERE user_id = $1", [req.userId]);
    await pool.query("DELETE FROM users WHERE id = $1", [req.userId]);
    return res.json({ message: "Compte supprimé" });
  } catch (err) {
    console.error("deleteAccount error:", err);
    return res.status(500).json({ error: "Une erreur est survenue. Réessayez." });
  }
};

module.exports = {
  createSessionToken,
  findUserByPhone,
  platformAdminPhone,
  publicSessionUser,
  uniquePseudo,
  requestCode,
  verifyCode,
  googleLogin,
  appleLogin,
  linkPhone,
  getProfile,
  updateProfile,
  updatePosition,
  updateFCMToken,
  listDevices,
  revokeAllSessions,
  revokeDevice,
  deleteAccount,
};
