/** Leaving SafeAlert: what blocks a departure, and what is erased or kept. */

class DeletionRefused extends Error {}

// Older than this, an SOS, a trip or a payment was forgotten rather than still running.
const STILL_RUNNING = "24 hours";

/** Throws DeletionRefused, with the reason shown to the person, while someone may still depend on this account. */
const checkCanLeave = async (db, userId) => {
  const { rows } = await db.query(
    `SELECT u.role,
       EXISTS (SELECT 1 FROM incidents WHERE user_id = u.id AND incident_type = 'sos'
         AND status IN ('active','verified','acknowledged','in_progress')
         AND created_at > NOW() - INTERVAL '${STILL_RUNNING}') AS sos,
       EXISTS (SELECT 1 FROM safe_trips WHERE user_id = u.id AND status = 'active'
         AND GREATEST(eta_at, last_ping_at) > NOW() - INTERVAL '${STILL_RUNNING}') AS trip,
       EXISTS (SELECT 1 FROM safety_pings WHERE user_id = u.id AND status = 'pending'
         AND due_at > NOW() - INTERVAL '${STILL_RUNNING}') AS ping,
       EXISTS (SELECT 1 FROM premium_payment_intents WHERE user_id = u.id AND status = 'pending'
         AND created_at > NOW() - INTERVAL '${STILL_RUNNING}') AS payment
     FROM users u WHERE u.id = $1`,
    [userId]
  );
  const u = rows[0];
  if (!u) return;
  if (u.role !== "citizen") {
    throw new DeletionRefused("ce compte est celui d'un responsable, d'un agent ou d'un administrateur. Contactez l'équipe SafeAlert.");
  }
  if (u.sos) throw new DeletionRefused("un SOS est en cours. Terminez-le d'abord.");
  if (u.trip) throw new DeletionRefused("un trajet est suivi en ce moment. Terminez-le d'abord.");
  if (u.ping) throw new DeletionRefused("une vérification « Tout va bien ? » est prévue. Répondez-y ou annulez-la d'abord.");
  if (u.payment) throw new DeletionRefused("un paiement est en cours. Attendez sa réponse.");
};

/**
 * Erases the account. Call inside a transaction.
 * Kept: groups that still have members, and payments (accounting), without name or number.
 */
const eraseUser = async (db, userId) => {
  const { rows } = await db.query("SELECT phone FROM users WHERE id = $1 FOR UPDATE", [userId]);
  if (!rows[0]) return;
  const { phone } = rows[0];

  // A group belongs to its members: hand it over instead of deleting everyone's messages.
  await db.query(
    `UPDATE neighborhood_groups g SET created_by = heir.user_id
     FROM (
       SELECT DISTINCT ON (m.group_id) m.group_id, m.user_id
       FROM group_members m JOIN neighborhood_groups mine ON mine.id = m.group_id
       WHERE mine.created_by = $1 AND m.user_id <> $1
       ORDER BY m.group_id, (m.role = 'admin') DESC, m.joined_at, m.user_id
     ) heir
     WHERE g.id = heir.group_id`,
    [userId]
  );
  await db.query(
    `UPDATE group_members m SET role = 'admin'
     FROM neighborhood_groups g
     WHERE g.id = m.group_id AND g.created_by = m.user_id
       AND EXISTS (SELECT 1 FROM group_members mine WHERE mine.group_id = g.id AND mine.user_id = $1)`,
    [userId]
  );
  await db.query(
    `UPDATE neighborhood_groups g SET member_count = GREATEST(member_count - 1, 0)
     WHERE EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = $1)`,
    [userId]
  );

  // Copies held elsewhere: "SOS — Awa" in other people's inbox, number in the logs.
  await db.query(
    `DELETE FROM user_inbox WHERE payload->>'userId' = $1::text
       OR payload->>'incidentId' IN (SELECT id::text FROM incidents WHERE user_id = $1::uuid)`,
    [userId]
  );
  await db.query("UPDATE audit_logs SET metadata = metadata - 'phone' WHERE metadata->>'user_id' = $1::text", [userId]);
  for (const table of ["premium_payment_intents", "payment_intents"]) {
    await db.query(`UPDATE ${table} SET user_id = NULL, payer_phone = NULL WHERE user_id = $1`, [userId]);
  }

  if (phone) {
    await db.query("DELETE FROM otp_codes WHERE phone = $1", [phone]);
    await db.query("DELETE FROM trust_contacts WHERE contact_phone = $1", [phone]);
  }
  // Everything else follows (ON DELETE CASCADE): SOS, trips, contacts, medical card, devices, Compte AfriSoft link.
  await db.query("DELETE FROM users WHERE id = $1", [userId]);
};

const inTransaction = async (pool, work) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

module.exports = { DeletionRefused, checkCanLeave, eraseUser, inTransaction };
