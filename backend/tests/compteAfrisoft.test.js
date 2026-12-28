const crypto = require("crypto");
const path = require("path");
const jwt = require("jsonwebtoken");
const request = require("supertest");

const mockQuery = vi.fn();
const dbPath = path.resolve(__dirname, "../src/config/database.js");
require.cache[dbPath] = {
  exports: { pool: { query: mockQuery, connect: vi.fn(), on: vi.fn() } },
};
process.env.JWT_SECRET = "test-secret-compte-afrisoft-32chars";
process.env.JWT_EXPIRES_IN = "1h";
process.env.NODE_ENV = "test";

const service = require("../src/services/compteAfrisoft");
const { app } = require("../src/server");

const URL_COMPTE = "https://compte.test";
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-384" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1" };
const VERIFIER = "v".repeat(43);

const idToken = (claims = {}, options = {}) =>
  jwt.sign(
    { sub: "sub-1", phone_number: "243811234567", phone_number_verified: true, name: "Ada", ...claims },
    options.key || privateKey,
    { algorithm: "ES384", keyid: "k1", issuer: `${URL_COMPTE}/oidc`, audience: "client-1", expiresIn: 600, ...options.sign }
  );

const user = (o = {}) => ({ id: "u1", phone: "+243811234567", pseudo: "Ada", role: "citizen", is_active: true, ...o });

/** Fake database: `linked` = account already tied to sub-1, `byPhone` = account with that number. */
const db = ({ linked, byPhone, lastSeen = new Date(), phoneSub, session } = {}) => {
  mockQuery.mockImplementation(async (sql, params) => {
    const q = String(sql);
    if (q.includes("JOIN users u ON u.id = c.user_id")) return { rows: linked ? [linked] : [] };
    if (q.includes("phone = ANY")) return { rows: byPhone ? [byPhone] : [] };
    if (q.includes("GREATEST")) return { rows: [{ at: lastSeen }] };
    if (q.includes("SELECT sub FROM compte_afrisoft")) return { rows: phoneSub ? [{ sub: phoneSub }] : [] };
    if (q.includes("AS due")) return { rows: session ? [session] : [] };
    if (q.includes("RETURNING refresh_token")) return { rows: session?.token ? [{ refresh_token: session.token }] : [] };
    if (q.includes("INSERT INTO users")) return { rows: [user({ id: "new", phone: params[0], pseudo: params[1] })] };
    return { rows: [] };
  });
};
const ran = (part) => mockQuery.mock.calls.filter(([q]) => String(q).includes(part));

let tokenReply;
let me;
let status;
beforeEach(() => {
  mockQuery.mockReset();
  db();
  process.env.COMPTE_AFRISOFT_URL = URL_COMPTE;
  process.env.COMPTE_AFRISOFT_CLIENT_ID = "client-1";
  process.env.COMPTE_AFRISOFT_CLIENT_SECRET = "secret-1";
  process.env.COMPTE_AFRISOFT_RETOUR_URL = "https://api.test/api/auth/afrisoft/retour";
  tokenReply = () => Response.json({ id_token: idToken(), refresh_token: "r1" });
  me = () => Response.json({ sub: "sub-1", identities: {} });
  status = () => Response.json({ socialConnectors: [{ target: "apple" }, { target: "google" }] });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = String(url);
    if (u.endsWith("/jwks")) return Response.json({ keys: [jwk] });
    if (u.endsWith("/oidc/me")) return me();
    if (u.endsWith("/sign-in-exp")) return status();
    return tokenReply();
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["URL", "CLIENT_ID", "CLIENT_SECRET", "RETOUR_URL"]) delete process.env[`COMPTE_AFRISOFT_${k}`];
});

const login = () => request(app).post("/api/auth/afrisoft").send({ code: "c1", codeVerifier: VERIFIER });

describe("switch", () => {
  it("is off without settings", async () => {
    delete process.env.COMPTE_AFRISOFT_CLIENT_SECRET;
    expect((await request(app).get("/api/auth/afrisoft/config")).body).toEqual({ enabled: false });
    expect((await login()).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives the app its settings, never the secret", async () => {
    const res = await request(app).get("/api/auth/afrisoft/config");
    expect(res.body).toMatchObject({ enabled: true, methods: ["phone", "google", "apple"] });
    expect(res.body.scope).toContain("identities");
    expect(JSON.stringify(res.body)).not.toContain("secret-1");
  });

  it("turns off while the central service is down, so the app shows its former sign-in", async () => {
    process.env.COMPTE_AFRISOFT_URL = "https://down.test";
    status = () => new Response("", { status: 502 });
    expect((await request(app).get("/api/auth/afrisoft/config")).body).toEqual({ enabled: false });
  });
});

describe("sign-in", () => {
  it("creates a citizen for an unknown number", async () => {
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ isNew: true, user: { phone: "+243811234567", role: "citizen" } });
    expect(jwt.decode(res.body.token).afs).toBe("sub-1");
  });

  it("opens the linked account", async () => {
    db({ linked: user() });
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body.isNew).toBe(false);
  });

  it("never stores the refresh token in clear", async () => {
    await login();
    const [, params] = ran("INSERT INTO compte_afrisoft (sub, refresh_token")[0];
    expect(params[1]).not.toContain("r1");
  });

  it("asks before linking an existing account", async () => {
    db({ byPhone: user() });
    const res = await login();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("consent_required");
    expect(res.body.token).toBeUndefined();
    expect(ran("SET user_id")).toHaveLength(0);

    const refused = await request(app).post("/api/auth/afrisoft/lier").send({ ticket: res.body.ticket, consent: "true" });
    expect(refused.body.code).toBe("consent_required");
    const ok = await request(app).post("/api/auth/afrisoft/lier").send({ ticket: res.body.ticket, consent: true });
    expect(ok.status).toBe(200);
    expect(ran("SET user_id")).toHaveLength(1);
  });

  it("asks for proof after a long absence; a session of that same account is the proof", async () => {
    db({ byPhone: user(), lastSeen: new Date(Date.now() - 200 * 86_400_000) });
    const { body } = await login();
    expect(body.code).toBe("proof_required");
    const send = (id) => {
      const r = request(app).post("/api/auth/afrisoft/lier");
      if (id) r.set("Authorization", `Bearer ${jwt.sign({ userId: id, role: "citizen" }, process.env.JWT_SECRET)}`);
      return r.send({ ticket: body.ticket, consent: true });
    };
    expect((await send(null)).body.code).toBe("proof_required");
    expect((await send("someone-else")).body.code).toBe("proof_required");
    expect((await send("u1")).status).toBe(200);
  });

  it("recognises an old Google or Apple account, even unused for long and without a number", async () => {
    for (const [identities, column] of [
      [{ google: { userId: "g-1" } }, "google_id"],
      [{ apple: { userId: "a-1" } }, "apple_id"],
    ]) {
      db({ byPhone: user({ phone: null, [column]: Object.values(identities)[0].userId }), lastSeen: null });
      me = () => Response.json({ sub: "sub-1", identities });
      const res = await login();
      expect(res.body.code).toBe("consent_required");
      const ok = await request(app).post("/api/auth/afrisoft/lier").send({ ticket: res.body.ticket, consent: true });
      expect(ok.status).toBe(200);
      expect(ran("SET phone = $2").at(-1)[1]).toEqual(["u1", "+243811234567"]);
    }
  });

  it("creates nothing when it cannot tell whether an account exists", async () => {
    for (const reply of [() => new Response("", { status: 500 }), () => Response.json({ sub: "someone-else", identities: {} })]) {
      me = reply;
      expect((await login()).body.code).toBe("unavailable");
    }
    expect(ran("INSERT INTO users")).toHaveLength(0);
    db({ linked: user() });
    expect((await login()).status).toBe(200);
  });

  it("does not take a number tied to another Compte AfriSoft", async () => {
    db({ byPhone: user(), phoneSub: "sub-2" });
    expect((await login()).body.code).toBe("support");
  });

  it.each(["admin", "platform_admin"])("never opens a %s account", async (role) => {
    db({ byPhone: user({ role }) });
    expect((await login()).body.code).toBe("staff");
    db({ linked: user({ role }) });
    expect((await login()).body.code).toBe("staff");
  });

  it("refuses a disabled account and an unverified number", async () => {
    db({ linked: user({ is_active: false }) });
    expect((await login()).body.code).toBe("inactive");
    db();
    tokenReply = () => Response.json({ id_token: idToken({ phone_number_verified: false }), refresh_token: "r" });
    expect((await login()).body.code).toBe("phone_not_verified");
  });

  it("refuses forged, foreign or expired identity tokens", async () => {
    const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey;
    for (const t of [
      idToken({}, { key: other }),
      idToken({}, { sign: { audience: "another-app" } }),
      idToken({}, { sign: { issuer: "https://evil.test/oidc" } }),
      idToken({}, { sign: { expiresIn: -120 } }),
    ]) {
      tokenReply = () => Response.json({ id_token: t, refresh_token: "r" });
      const res = await login();
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("invalid_token");
    }
  });

  it("suggests the SMS code when the central service is down", async () => {
    fetch.mockRejectedValue(new Error("down"));
    const res = await login();
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/SMS/);
  });

  it("a link ticket is not a session, and a session is not a ticket", async () => {
    const ticket = service.signTicket({ sub: "sub-1", phone: "243811234567" });
    expect((await request(app).get("/api/auth/profile").set("Authorization", `Bearer ${ticket}`)).status).toBe(401);
    expect(() => service.readTicket(jwt.sign({ phone: "x" }, process.env.JWT_SECRET))).toThrow();
  });

  it("returns to the app only, with known fields", async () => {
    const res = await request(app).get("/api/auth/afrisoft/retour").query({ code: "a b", state: "s", next: "https://evil.test" });
    expect(res.headers.location).toBe("safealert://afrisoft?code=a+b&state=s");
  });
});

describe("open sessions", () => {
  const iat = Math.floor(Date.now() / 1000) - 3600;
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const storedToken = async () => {
    await login();
    const token = ran("INSERT INTO compte_afrisoft (sub, refresh_token")[0][1][1];
    mockQuery.mockClear();
    return token;
  };

  it("ordinary sessions never touch the table", async () => {
    expect(await service.isSessionAllowed({ userId: "u1", iat })).toBe(true);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("closes sessions opened before the withdrawal, not the ones after", async () => {
    db({ session: { revoked_at: new Date(), due: false } });
    expect(await service.isSessionAllowed({ afs: "sub-1", iat })).toBe(false);
    expect(await service.isSessionAllowed({ afs: "sub-1", iat: Math.floor(Date.now() / 1000) + 1 })).toBe(true);
  });

  it("closes the session when the link is gone", async () => {
    expect(await service.isSessionAllowed({ afs: "sub-1", iat })).toBe(false);
  });

  it("records a withdrawal, and only a withdrawal", async () => {
    const token = await storedToken();
    db({ session: { revoked_at: null, due: true, token } });
    for (const [reply, expected] of [
      [() => Response.json({ error: "invalid_grant" }, { status: 400 }), 1],
      [() => Response.json({ error: "invalid_client" }, { status: 401 }), 0],
      [() => new Response("", { status: 503 }), 0],
      [() => { throw new Error("down"); }, 0],
    ]) {
      mockQuery.mockClear();
      tokenReply = reply;
      expect(await service.isSessionAllowed({ afs: "sub-1", iat })).toBe(true);
      await settle();
      expect(ran("SET revoked_at")).toHaveLength(expected);
    }
  });

  it("keeps the person signed in when the database check fails", async () => {
    mockQuery.mockRejectedValue(new Error("db"));
    expect(await service.isSessionAllowed({ afs: "sub-1", iat })).toBe(true);
  });
});
