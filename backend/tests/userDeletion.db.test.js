/** Real database (CI provides one): npm run migrate, then DATABASE_URL=postgresql://…@localhost/… npm test */
const crypto = require("crypto");
const request = require("supertest");

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || "");
process.env.JWT_SECRET ||= "test-secret-deletion-32-characters";
process.env.NODE_ENV = "test";

describe.skipIf(!local)("deletion", { timeout: 30_000 }, () => {
  const KEY = "test-deletion-key";
  const PATH = "/api/auth/afrisoft/suppression";
  const { pool } = require("../src/config/database");
  const { app } = require("../src/server");
  const { createSessionToken } = require("../src/controllers/authController");
  const created = [];

  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const count = async (table, where, params) => (await one(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${where}`, params)).n;
  const person = async (o = {}) => {
    const x = crypto.randomBytes(5).toString("hex");
    const u = await one("INSERT INTO users (phone, pseudo, role) VALUES ($1, $2, $3) RETURNING *", [
      `+24399${crypto.randomInt(1e6, 1e7)}`, `Test-${x}`, o.role || "citizen",
    ]);
    u.sub = `sub-${x}`;
    await pool.query("INSERT INTO compte_afrisoft (sub, user_id) VALUES ($1, $2)", [u.sub, u.id]);
    created.push(u.id);
    return u;
  };
  const ask = (action, sub, { key = KEY, at = Math.floor(Date.now() / 1000), path = PATH } = {}) => {
    const body = JSON.stringify({ action, sub });
    return request(app).post(PATH).set({
      "Content-Type": "application/json",
      "X-AfriSoft-Timestamp": String(at),
      "X-AfriSoft-Signature": crypto.createHmac("sha256", key).update(`${at}.POST.${path}.${body}`).digest("hex"),
    }).send(body);
  };
  const sos = (id, o = {}) =>
    one("INSERT INTO incidents (user_id, incident_type, lat, lng, status, created_at) VALUES ($1, $2, 0.5, 29.4, $3, $4) RETURNING *",
      [id, o.type || "sos", o.status || "active", o.at || new Date()]);
  const payment = (id, status, at = new Date()) =>
    one("INSERT INTO premium_payment_intents (id, user_id, amount_cdf, payer_phone, status, created_at) VALUES (gen_random_uuid(), $1, 5000, '+243990000000', $2, $3) RETURNING *",
      [id, status, at]);
  const group = async (owner, ...members) => {
    const g = await one("INSERT INTO neighborhood_groups (name, created_by, invite_code, member_count) VALUES ('Test', $1, $2, $3) RETURNING *",
      [owner.id, crypto.randomBytes(5).toString("hex"), members.length + 1]);
    for (const [i, m] of [owner, ...members].entries()) {
      await pool.query("INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES ($1, $2, $3, NOW() + $4 * INTERVAL '1 second')",
        [g.id, m.id, i ? "member" : "admin", i]);
    }
    return g;
  };

  beforeAll(() => { process.env.COMPTE_AFRISOFT_SUPPRESSION_CLE = KEY; });
  afterAll(async () => {
    delete process.env.COMPTE_AFRISOFT_SUPPRESSION_CLE;
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [created]);
    await pool.query("DELETE FROM premium_payment_intents WHERE user_id IS NULL AND amount_cdf = 5000");
  });

  it("refuses a request that the Compte AfriSoft did not sign", async () => {
    const u = await person();
    const now = Math.floor(Date.now() / 1000);
    for (const o of [{ key: "wrong" }, { at: now - 301 }, { at: now + 302 }, { path: "/api/auth/other" }]) {
      expect((await ask("supprimer", u.sub, o)).status).toBe(401);
    }
    expect((await request(app).post(PATH).send({ action: "supprimer", sub: u.sub })).status).toBe(401);
    delete process.env.COMPTE_AFRISOFT_SUPPRESSION_CLE;
    expect((await ask("supprimer", u.sub, { key: "" })).status).toBe(401);
    process.env.COMPTE_AFRISOFT_SUPPRESSION_CLE = KEY;
    expect((await ask("effacer", u.sub)).status).toBe(400);
    expect(await count("users", "id = $1", [u.id])).toBe(1);
  });

  it("refuses, with the reason, while someone may still depend on the account", async () => {
    const cases = [
      [/SOS/, (id) => sos(id)],
      [/SOS/, (id) => sos(id, { status: "in_progress" })],
      [/trajet/, (id) => pool.query("INSERT INTO safe_trips (user_id, origin_lat, origin_lng, dest_lat, dest_lng, eta_at) VALUES ($1, 0, 0, 1, 1, NOW())", [id])],
      [/vérification/, (id) => pool.query("INSERT INTO safety_pings (user_id, due_at) VALUES ($1, NOW() + INTERVAL '1 hour')", [id])],
      [/paiement/, (id) => payment(id, "pending")],
    ];
    for (const [reason, prepare] of cases) {
      const u = await person();
      await prepare(u.id);
      for (const action of ["verifier", "supprimer"]) {
        const r = await ask(action, u.sub);
        expect(r.status).toBe(409);
        expect(r.body.raison).toMatch(reason);
        expect(r.body.raison.length).toBeLessThanOrEqual(200);
      }
      expect(await count("users", "id = $1", [u.id])).toBe(1);
    }
    for (const role of ["leader", "agent", "admin", "platform_admin"]) {
      expect((await ask("verifier", (await person({ role })).sub)).body.raison).toMatch(/équipe/);
    }
  });

  it("a forgotten SOS or payment does not hold someone forever", async () => {
    const u = await person();
    const old = new Date(Date.now() - 3 * 86_400_000);
    await sos(u.id, { at: old });
    await payment(u.id, "pending", old);
    expect((await ask("verifier", u.sub)).body).toEqual({ resultat: "ok" });
  });

  it("erases the person, keeps the groups of others and the payments", async () => {
    const [u, admin, member] = [await person(), await person(), await person()];
    const shared = await group(u, member, admin);
    await pool.query("UPDATE group_members SET role = 'admin' WHERE group_id = $1 AND user_id = $2", [shared.id, admin.id]);
    const small = await group(u, member);
    const alone = await group(u);
    const elsewhere = await group(member, u);
    for (const who of [u, member]) await pool.query("INSERT INTO group_messages (group_id, user_id, content) VALUES ($1, $2, 'Bonjour')", [shared.id, who.id]);
    const incident = await sos(u.id, { status: "resolved" });
    await pool.query("INSERT INTO incident_evidence (incident_id, user_id, media_type, storage_key, retention_until) VALUES ($1, $2, 'audio', 'data:x', NOW())", [incident.id, u.id]);
    await pool.query("INSERT INTO medical_cards (user_id, blood_type) VALUES ($1, 'O+')", [u.id]);
    await pool.query("INSERT INTO trust_contacts (user_id, contact_user_id, contact_name, contact_phone) VALUES ($1, $2, 'Lui', $3)", [member.id, u.id, u.phone]);
    for (const [key, payload] of [["a", { userId: u.id }], ["b", { incidentId: incident.id }], ["c", { userId: admin.id }]]) {
      await pool.query("INSERT INTO user_inbox (user_id, dedupe_key, title, payload) VALUES ($1, $2, 'SOS', $3)", [member.id, key, payload]);
    }
    await pool.query("INSERT INTO audit_logs (action, entity_type, metadata) VALUES ('group.member', 'group', $1)", [{ user_id: u.id, phone: u.phone }]);
    const paid = await payment(u.id, "completed");

    expect((await ask("verifier", u.sub)).status).toBe(200);
    expect(await count("users", "id = $1", [u.id])).toBe(1);
    expect((await ask("supprimer", u.sub)).body).toEqual({ resultat: "ok" });

    for (const [table, column] of [["users", "id"], ["incidents", "user_id"], ["incident_evidence", "user_id"], ["medical_cards", "user_id"],
      ["group_messages", "user_id"], ["group_members", "user_id"], ["compte_afrisoft", "user_id"]]) {
      expect([table, await count(table, `${column} = $1`, [u.id])]).toEqual([table, 0]);
    }
    expect(await count("trust_contacts", "contact_phone = $1", [u.phone])).toBe(0);
    expect((await pool.query("SELECT dedupe_key FROM user_inbox WHERE user_id = $1", [member.id])).rows).toEqual([{ dedupe_key: "c" }]);
    expect(await count("audit_logs", "metadata->>'phone' = $1", [u.phone])).toBe(0);

    const g = (id) => one("SELECT created_by, member_count FROM neighborhood_groups WHERE id = $1", [id]);
    expect(await g(shared.id)).toEqual({ created_by: admin.id, member_count: 2 });
    expect(await g(small.id)).toEqual({ created_by: member.id, member_count: 1 });
    expect((await one("SELECT role FROM group_members WHERE group_id = $1", [small.id])).role).toBe("admin");
    expect(await g(elsewhere.id)).toEqual({ created_by: member.id, member_count: 1 });
    expect(await g(alone.id)).toBeUndefined();
    expect(await count("group_messages", "group_id = $1", [shared.id])).toBe(1);
    expect(await one("SELECT user_id, payer_phone, amount_cdf, status FROM premium_payment_intents WHERE id = $1", [paid.id]))
      .toEqual({ user_id: null, payer_phone: null, amount_cdf: 5000, status: "completed" });

    expect((await ask("supprimer", u.sub)).body).toEqual({ resultat: "ok" });
    expect((await ask("verifier", "never-seen")).body).toEqual({ resultat: "ok" });
  });

  it("an SOS sent at the very moment of deletion is never lost silently", async () => {
    const u = await person();
    const c = await pool.connect();
    await c.query("BEGIN");
    await c.query("INSERT INTO incidents (user_id, incident_type, lat, lng) VALUES ($1, 'sos', 0, 0)", [u.id]);
    const answer = ask("supprimer", u.sub).then((r) => r);
    await new Promise((r) => setTimeout(r, 300));
    await c.query("COMMIT");
    c.release();
    expect((await answer).status).toBe(409);
    expect(await count("incidents", "user_id = $1", [u.id])).toBe(1);
  });

  it("deleting from the app keeps other people's groups too", async () => {
    const [u, member] = [await person(), await person()];
    const g = await group(u, member);
    const { token } = await createSessionToken(u, {});
    expect((await request(app).delete("/api/auth/account").set("Authorization", `Bearer ${token}`)).status).toBe(200);
    expect(await count("users", "id = $1", [u.id])).toBe(0);
    expect((await one("SELECT created_by FROM neighborhood_groups WHERE id = $1", [g.id])).created_by).toBe(member.id);
  });
});
