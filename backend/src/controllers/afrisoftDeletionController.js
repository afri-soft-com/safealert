/**
 * Deletion requests sent by the Compte AfriSoft ("Mon compte" page).
 * "verifier": may the person leave? If not, 409 with the reason, which is shown to them.
 * "supprimer": 7 days later, checked again, then erased. May arrive more than once.
 */
const crypto = require("crypto");
const { pool } = require("../config/database");
const { DeletionRefused, checkCanLeave, eraseUser, inTransaction } = require("../services/userDeletion");

const TOLERANCE_SECONDS = 300;

const isSigned = (req) => {
  const key = (process.env.COMPTE_AFRISOFT_SUPPRESSION_CLE || "").trim();
  const timestamp = req.get("x-afrisoft-timestamp") || "";
  if (!key || !req.rawBody || !/^\d{10}$/.test(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const path = req.originalUrl.split("?")[0];
  const expected = crypto.createHmac("sha256", key).update(`${timestamp}.POST.${path}.${req.rawBody}`).digest();
  const received = Buffer.from(req.get("x-afrisoft-signature") || "", "hex");
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
};

const handle = (sub, action) =>
  inTransaction(pool, async (db) => {
    const { rows } = await db.query("SELECT user_id FROM compte_afrisoft WHERE sub = $1", [sub]);
    const userId = rows[0]?.user_id;
    if (userId) {
      // Locked first: an SOS sent at this very moment is either seen below, or waits.
      if (action === "supprimer") await db.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
      await checkCanLeave(db, userId);
    }
    if (action !== "supprimer") return;
    if (userId) await eraseUser(db, userId);
    await db.query("DELETE FROM compte_afrisoft WHERE sub = $1", [sub]);
  });

/** The Compte AfriSoft expects 200 { resultat: "ok" } or 409 { raison }. Anything else counts as an outage. */
const receiveDeletion = async (req, res) => {
  if (!isSigned(req)) return res.status(401).json({ resultat: "refuse" });
  const { sub, action } = req.body || {};
  if (typeof sub !== "string" || !sub || !["verifier", "supprimer"].includes(action)) {
    return res.status(400).json({ resultat: "illisible" });
  }
  try {
    await handle(sub, action);
    return res.json({ resultat: "ok" });
  } catch (err) {
    if (err instanceof DeletionRefused) return res.status(409).json({ resultat: "refus", raison: err.message });
    console.error("compte afrisoft deletion:", err.message);
    return res.status(503).json({ resultat: "panne" });
  }
};

module.exports = { receiveDeletion };
