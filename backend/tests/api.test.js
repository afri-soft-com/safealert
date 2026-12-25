const request = require("supertest");
const path = require("path");
const bcrypt = require("bcryptjs");

// Pre-populate Node's module cache so controllers get our mock pool
const mockQuery = vi.fn();
const mockRelease = vi.fn();
const mockClient = { query: mockQuery, release: mockRelease };
const mockConnect = vi.fn();
const mockOn = vi.fn();
const mockPool = { query: mockQuery, connect: mockConnect, on: mockOn };

const dbPath = path.resolve(__dirname, "../src/config/database.js");
require.cache[dbPath] = {
  exports: { pool: mockPool },
};

const jwt = require("jsonwebtoken");
process.env.JWT_SECRET = "test-secret";
process.env.JWT_EXPIRES_IN = "1h";

const { app } = require("../src/server");

const validToken = jwt.sign({ userId: "user-1", role: "citizen" }, process.env.JWT_SECRET);
const user2Token = jwt.sign({ userId: "user-2", role: "citizen" }, process.env.JWT_SECRET);
const leaderToken = jwt.sign({ userId: "leader-1", role: "leader" }, process.env.JWT_SECRET);
const adminToken = jwt.sign({ userId: "admin-1", role: "platform_admin" }, process.env.JWT_SECRET);
const staffToken = jwt.sign({ userId: "admin-2", role: "admin" }, process.env.JWT_SECRET);

let validOtpHash;

beforeAll(async () => {
  validOtpHash = await bcrypt.hash("123456", 4);
});

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  mockConnect.mockResolvedValue(mockClient);
  mockRelease.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ address: { suburb: "Gombe" } }),
    })
  );
});

describe("Health", () => {
  it("GET /health returns ok", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("GET /health/ready returns ready when DB responds", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ready");
    expect(res.body.db).toBe("ok");
  });

  it("GET /health/ready returns 503 when DB fails", async () => {
    mockQuery.mockRejectedValueOnce(new Error("connection refused"));
    const res = await request(app).get("/health/ready");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("not_ready");
  });
});

describe("Auth", () => {
  it("POST /api/auth/request-code returns code sent", async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const res = await request(app)
      .post("/api/auth/request-code")
      .send({ phone: "+243811234567" });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Code envoyé");
    expect(res.body.expiresIn).toBe(900);
  }, 15000);

  it("POST /api/auth/request-code returns fixed OTP_BYPASS_CODE as devCode", async () => {
    const prevAllow = process.env.ALLOW_DEV_OTP;
    const prevBypass = process.env.OTP_BYPASS_CODE;
    process.env.ALLOW_DEV_OTP = "true";
    process.env.OTP_BYPASS_CODE = "123456";
    mockQuery.mockResolvedValue({ rows: [] });
    try {
      const res = await request(app)
        .post("/api/auth/request-code")
        .send({ phone: "+243810000001" });
      expect(res.status).toBe(200);
      expect(res.body.devCode).toBe("123456");
    } finally {
      if (prevAllow === undefined) delete process.env.ALLOW_DEV_OTP;
      else process.env.ALLOW_DEV_OTP = prevAllow;
      if (prevBypass === undefined) delete process.env.OTP_BYPASS_CODE;
      else process.env.OTP_BYPASS_CODE = prevBypass;
    }
  }, 15000);

  it("POST /api/auth/verify-code counts each try, at most 5 per code", async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] });
    const wrong = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "000000" });
    expect(wrong.status).toBe(401);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/SET attempts = attempts \+ 1/);
    expect(sql).toMatch(/attempts < \$2/);
    expect(params).toEqual(["+243811234567", 5]);

    // No row left (5 tries used): refused even with the right code.
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
    const spent = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "123456" });
    expect(spent.status).toBe(401);
  });

  it("POST /api/auth/request-code fails without phone", async () => {
    const res = await request(app).post("/api/auth/request-code").send({});
    expect(res.status).toBe(400);
  });

  it("POST /api/auth/verify-code creates user and returns JWT", async () => {
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] })
      // SELECT user (not found)
      .mockResolvedValueOnce({ rows: [] })
      // UPDATE otp used
      .mockResolvedValueOnce({ rows: [] })
      // INSERT user
      .mockResolvedValueOnce({ rows: [{ id: "u1", phone: "+243811234567", pseudo: "Test", role: "citizen" }] });
    const res = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "123456", pseudo: "Test", isNewAccount: true });
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("token");
  });

  it("POST /api/auth/verify-code logs in existing user without pseudo", async () => {
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] })
      .mockResolvedValueOnce({
        rows: [{ id: "u-exist", phone: "+243811234567", pseudo: "Existing", role: "citizen" }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "123456", isNewAccount: false });
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("token");
    expect(res.body.user.pseudo).toBe("Existing");
    expect(res.body.user.id).toBe("u-exist");
  });

  it("POST /api/auth/verify-code unknown phone without isNewAccount returns no-account", async () => {
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "123456" });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/aucun compte pour ce numéro/i);
    expect(res.body.error).not.toMatch(/pseudo requis/i);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("POST /api/auth/verify-code isNewAccount true without pseudo requires pseudo", async () => {
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "123456", isNewAccount: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/pseudo requis/i);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("POST /api/auth/verify-code superadmin phone logs in without pseudo", async () => {
    const prevAdmin = process.env.PLATFORM_ADMIN_PHONE;
    process.env.PLATFORM_ADMIN_PHONE = "+243971163574";
    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: "u-admin",
          phone: "+243971163574",
          pseudo: "Admin",
          role: "platform_admin",
        }],
      });
    try {
      const res = await request(app)
        .post("/api/auth/verify-code")
        .send({ phone: "+243971163574", code: "123456", isNewAccount: false });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("token");
      expect(res.body.user.role).toBe("platform_admin");
    } finally {
      if (prevAdmin === undefined) delete process.env.PLATFORM_ADMIN_PHONE;
      else process.env.PLATFORM_ADMIN_PHONE = prevAdmin;
    }
  });

  it("POST /api/auth/verify-code rejects invalid OTP", async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "otp1", code_hash: validOtpHash }] });
    const res = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "000000" });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalide|expiré/i);
  });

  it("POST /api/auth/verify-code rejects missing OTP", async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/auth/verify-code")
      .send({ phone: "+243811234567", code: "123456" });
    expect(res.status).toBe(401);
  });

  it("PUT /api/auth/position updates user location", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ share_presence: true }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .put("/api/auth/position")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ lat: -4.3, lng: 15.3 });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe("Position mise à jour");
  });
});

describe("Annuaire", () => {
  it("GET /api/annuaire returns numbers", async () => {
    mockQuery.mockResolvedValue({
      rows: [{ id: "1", service_name: "Police", phone_number: "112", service_type: "police" }],
    });
    const res = await request(app).get("/api/annuaire");
    expect(res.status).toBe(200);
    expect(res.body[0].service_name).toBe("Police");
  });
});

describe("Incidents", () => {
  it("GET /api/map/incidents returns list", async () => {
    mockQuery.mockResolvedValue({
      rows: [{ id: "i1", incident_type: "agression", lat: -4.3, lng: 15.3, status: "active" }],
    });
    const res = await request(app).get("/api/map/incidents");
    expect(res.status).toBe(200);
    expect(res.body[0].incident_type).toBe("agression");
  });

  it("GET /api/map/incidents never returns SOS rows (public endpoint)", async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await request(app).get("/api/map/incidents?hours=24&lat=-4.3&lng=15.3&radius_km=5");
    const sql = mockQuery.mock.calls.map((c) => String(c[0])).find((q) => q.includes("FROM incidents i"));
    expect(sql).toContain("i.incident_type NOT IN ('sos','sos_discret')");
  });

  it("GET /api/map/incidents filters by severity and includes safe resolved", async () => {
    mockQuery.mockResolvedValue({
      rows: [
        { id: "i1", incident_type: "agression", severity: "danger", status: "active" },
        { id: "i2", incident_type: "autre", severity: "safe", status: "resolved" },
      ],
    });
    const res = await request(app).get("/api/map/incidents?severity=danger,safe");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    const sql = mockQuery.mock.calls[0][0];
    expect(sql).toMatch(/severity = ANY/i);
    expect(sql).toMatch(/severity = 'safe'/i);
    expect(sql).toMatch(/status = 'resolved'/i);
    const params = mockQuery.mock.calls[0][1];
    expect(params).toEqual(expect.arrayContaining([["active", "verified", "acknowledged", "in_progress"]]));
    expect(params).toEqual(expect.arrayContaining([["danger", "alert"]]));
  });

  it("GET /api/map/incidents maps danger filter to danger+alert", async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const res = await request(app).get("/api/map/incidents?severity=danger");
    expect(res.status).toBe(200);
    const params = mockQuery.mock.calls[0][1];
    expect(params).toEqual(expect.arrayContaining([["danger", "alert"]]));
  });

  it("POST /api/map/incidents requires auth", async () => {
    const res = await request(app)
      .post("/api/map/incidents")
      .send({ lat: -4.3, lng: 15.3, incident_type: "vol" });
    expect(res.status).toBe(401);
  });

  it("POST /api/map/incidents/:id/verify rejects duplicate vote", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ verified_by: 1, status: "active" }] })
      .mockResolvedValueOnce({ rows: [{ id: "v1" }] });
    const res = await request(app)
      .post("/api/map/incidents/i1/verify")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/déjà confirmé/i);
  });

  it("POST /api/map/incidents/:id/verify records vote and increments count", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ verified_by: 0, status: "active", severity: "vigilance", reliability_score: 50, user_id: "u1" }],
      })
      .mockResolvedValueOnce({ rows: [] }) // existing verification
      .mockResolvedValueOnce({ rows: [] }) // insert verification
      .mockResolvedValueOnce({ rows: [] }) // bump reporter score
      .mockResolvedValueOnce({ rows: [{ id: "i1", verified_by: 1, status: "active", severity: "vigilance" }] });
    const res = await request(app)
      .post("/api/map/incidents/i1/verify")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.verified_by).toBe(1);
  });

  it("POST /api/map/incidents/:id/verify sets danger when 3 confirmations", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ verified_by: 2, status: "active", severity: "vigilance", reliability_score: 50, user_id: "u1" }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: "i1", verified_by: 3, status: "verified", severity: "danger" }] });
    const res = await request(app)
      .post("/api/map/incidents/i1/verify")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.severity).toBe("danger");
    expect(res.body.status).toBe("verified");
  });
});

describe("Admin", () => {
  it("GET /api/admin/users rejects citizen", async () => {
    const res = await request(app)
      .get("/api/admin/users")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(403);
  });

  it("GET /api/admin/users allows admin", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .get("/api/admin/users")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  it("GET /api/admin/users allows platform_admin", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id: "u1", phone: "+243811234567", role: "citizen" }] });
    const res = await request(app)
      .get("/api/admin/users")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("GET /api/admin/premium lists subscriptions for staff", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ active: 1, expired: 0, expiring_7d: 0 }] })
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [{
          id: "u1",
          phone: "+243811234567",
          pseudo: "A",
          role: "citizen",
          premium_until: new Date().toISOString(),
        }],
      });
    const res = await request(app)
      .get("/api/admin/premium")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("GET /api/admin/settings returns maintenance flag", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .get("/api/admin/settings")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("maintenance");
    expect(res.body.is_super_admin).toBe(true);
  });

  it("PATCH /api/admin/users/:id/active updates is_active", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "u2", phone: "+243811234568", pseudo: "Leader", role: "leader", is_active: false }],
    });
    const res = await request(app)
      .patch("/api/admin/users/u2/active")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ is_active: false });
    expect(res.status).toBe(200);
    expect(res.body.is_active).toBe(false);
  });

  it("PATCH /api/admin/users/:id/active rejects admin role", async () => {
    const res = await request(app)
      .patch("/api/admin/users/u2/active")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ is_active: false });
    expect(res.status).toBe(403);
  });

  it("PATCH /api/admin/users/:id/role updates role", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "u2", phone: "+243811234568", pseudo: "Leader", role: "leader", sector_name: null }],
    });
    const res = await request(app)
      .patch("/api/admin/users/u2/role")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ role: "leader" });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe("leader");
  });

  it("POST /api/partner/register rejects citizen", async () => {
    const res = await request(app)
      .post("/api/partner/register")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ partner_name: "Test" });
    expect(res.status).toBe(403);
  });

  it("GET /api/admin/stats returns dashboard metrics", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 10 }] })
      .mockResolvedValueOnce({ rows: [{ total: 50 }] })
      .mockResolvedValueOnce({ rows: [{ total: 5 }] })
      .mockResolvedValueOnce({ rows: [{ total: 2 }] })
      .mockResolvedValueOnce({ rows: [{ total: 3 }] });
    const res = await request(app)
      .get("/api/admin/stats")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.users).toBe(10);
    expect(res.body.incidents).toBe(50);
  });

  it("GET /api/admin/emergency-numbers lists entries", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "e1", service_name: "Police", phone_number: "112" }],
    });
    const res = await request(app)
      .get("/api/admin/emergency-numbers")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("GET /api/admin/incidents returns paginated list", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [{ id: "i1", incident_type: "vol", status: "active", zone_name: "Gombe" }],
      });
    const res = await request(app)
      .get("/api/admin/incidents")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("GET /api/admin/trips returns paginated list", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [{
          id: "11111111-1111-4111-8111-111111111111",
          status: "active",
          trip_mode: "destination",
          dest_label: "Gombe",
          traveler_pseudo: "A",
        }],
      });
    const res = await request(app)
      .get("/api/admin/trips")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("POST /api/admin/trips creates a trip for a user", async () => {
    const uid = "22222222-2222-4222-8222-222222222222";
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: uid }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: "33333333-3333-4333-8333-333333333333",
          user_id: uid,
          status: "active",
          dest_label: "Kin",
        }],
      })
      .mockResolvedValueOnce({ rows: [] }); // audit
    const res = await request(app)
      .post("/api/admin/trips")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({
        user_id: uid,
        origin_lat: -4.32,
        origin_lng: 15.31,
        dest_lat: -4.33,
        dest_lng: 15.32,
        dest_label: "Kin",
        eta_minutes: 45,
      });
    expect(res.status).toBe(201);
    expect(res.body.dest_label).toBe("Kin");
  });

  it("DELETE /api/admin/trips/:id requires super admin", async () => {
    const res = await request(app)
      .delete("/api/admin/trips/33333333-3333-4333-8333-333333333333")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(403);
  });

  it("GET /api/admin/groups returns paginated list", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [{
          id: "g1",
          name: "Quartier Nord",
          member_count: 3,
          admin_count: 1,
          invite_code: "ABCD1234",
        }],
      });
    const res = await request(app)
      .get("/api/admin/groups")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it("POST /api/admin/groups requires super admin", async () => {
    const res = await request(app)
      .post("/api/admin/groups")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ name: "Test" });
    expect(res.status).toBe(403);
  });

  it("POST /api/admin/groups creates a group for platform_admin", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: "55555555-5555-4555-8555-555555555555",
          name: "Gombe Voisins",
          invite_code: "AABBCCDD",
          created_by: "admin-1",
        }],
      })
      .mockResolvedValueOnce({ rows: [] }) // insert creator admin
      .mockResolvedValueOnce({ rows: [] }) // recount
      .mockResolvedValueOnce({
        rows: [{
          id: "55555555-5555-4555-8555-555555555555",
          name: "Gombe Voisins",
          invite_code: "AABBCCDD",
          member_count: 1,
        }],
      })
      .mockResolvedValueOnce({ rows: [] }); // audit
    const res = await request(app)
      .post("/api/admin/groups")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Gombe Voisins", zone_name: "Gombe" });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe("Gombe Voisins");
  });

  it("POST /api/admin/groups/:id/admins promotes a member by phone", async () => {
    const gid = "55555555-5555-4555-8555-555555555555";
    const uid = "66666666-6666-4666-8666-666666666666";
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: gid, name: "Gombe" }] })
      .mockResolvedValueOnce({
        rows: [{ id: uid, phone: "+243811111111", pseudo: "Chef", role: "citizen" }],
      })
      .mockResolvedValueOnce({ rows: [] }) // existing member?
      .mockResolvedValueOnce({ rows: [] }) // insert admin
      .mockResolvedValueOnce({ rows: [] }) // recount
      .mockResolvedValueOnce({ rows: [] }); // audit
    const res = await request(app)
      .post(`/api/admin/groups/${gid}/admins`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ phone: "+243811111111" });
    expect(res.status).toBe(201);
    expect(res.body.user.id).toBe(uid);
    expect(res.body.created).toBe(true);
  });
});

describe("SOS", () => {
  it("POST /api/sos/trigger with auth creates alert", async () => {
    mockQuery.mockResolvedValue({ rows: [{ id: "sos1", incident_type: "sos", status: "active" }] });
    const res = await request(app)
      .post("/api/sos/trigger")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ lat: -4.3, lng: 15.3 });
    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty("incident");
  });

  it("POST /api/sos/cancel cancels latest within window", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: "sos1",
          status: "active",
          severity: "alert",
          created_at: new Date().toISOString(),
          lat: -4.3,
          lng: 15.3,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ id: "sos1", status: "false_alarm" }] });
    const res = await request(app)
      .post("/api/sos/cancel")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/fausse alerte|annul/i);
  });

  it("POST /api/sos/cancel rejects after 2-minute window", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: "sos1",
        status: "active",
        severity: "alert",
        created_at: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
        lat: -4.3,
        lng: 15.3,
      }],
    });
    const res = await request(app)
      .post("/api/sos/cancel")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/2 minutes/i);
  });
});

describe("Contacts", () => {
  it("GET /api/contacts requires auth", async () => {
    const res = await request(app).get("/api/contacts");
    expect(res.status).toBe(401);
  });

  it("GET /api/contacts with auth returns list", async () => {
    mockQuery.mockResolvedValue({ rows: [{ id: "c1", contact_name: "Marie" }] });
    const res = await request(app)
      .get("/api/contacts")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].contact_name).toBe("Marie");
    expect(res.body.contacts_max).toBeDefined();
  });
});

describe("Leader", () => {
  it("GET /api/leader/sector/incidents rejects citizen", async () => {
    const res = await request(app)
      .get("/api/leader/sector/incidents")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(403);
  });

  it("GET /api/leader/sector/incidents allows leader", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ sector_name: null }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .get("/api/leader/sector/incidents")
      .set("Authorization", `Bearer ${leaderToken}`);
    expect(res.status).toBe(200);
  });

  it("PUT /api/leader/sector/incidents/:id/acknowledge sets acknowledged", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ status: "active" }] })
      .mockResolvedValueOnce({ rows: [{ id: "i1", status: "acknowledged" }] });
    const res = await request(app)
      .put("/api/leader/sector/incidents/i1/acknowledge")
      .set("Authorization", `Bearer ${leaderToken}`);
    expect(res.status).toBe(200);
    expect(res.body.incident.status).toBe("acknowledged");
  });

  it("PUT /api/leader/sector/incidents/:id/acknowledge moves to in_progress", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ status: "acknowledged" }] })
      .mockResolvedValueOnce({ rows: [{ id: "i1", status: "in_progress" }] });
    const res = await request(app)
      .put("/api/leader/sector/incidents/i1/acknowledge")
      .set("Authorization", `Bearer ${leaderToken}`);
    expect(res.status).toBe(200);
    expect(res.body.incident.status).toBe("in_progress");
  });
});

describe("Groups join requests", () => {
  it("POST /api/groups/join adds member immediately with invite code", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "g1", name: "Voisins" }] })
      .mockResolvedValueOnce({ rows: [] }) // not already member
      .mockResolvedValueOnce({ rows: [] }) // insert member
      .mockResolvedValueOnce({ rows: [] }) // bump count
      .mockResolvedValueOnce({ rows: [] }); // clear requests
    const res = await request(app)
      .post("/api/groups/join")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({ invite_code: "safealert://group/ABCD1234" });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("joined");
    expect(res.body.group_name).toBe("Voisins");
  });

  it("POST /api/groups/join returns already_member when duplicate", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "g1", name: "Voisins" }] })
      .mockResolvedValueOnce({ rows: [{ id: "m1", role: "member" }] });
    const res = await request(app)
      .post("/api/groups/join")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({ invite_code: "ABCD1234" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("already_member");
  });

  it("GET /api/groups/:id/join-requests rejects non-admin", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .get("/api/groups/g1/join-requests")
      .set("Authorization", `Bearer ${user2Token}`);
    expect(res.status).toBe(403);
  });

  it("GET /api/groups/:id/join-requests allows group admin", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({
        rows: [{ id: "r1", user_id: "user-2", pseudo: "Jean", phone: "+243811111111", status: "pending" }],
      });
    const res = await request(app)
      .get("/api/groups/g1/join-requests")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body[0].pseudo).toBe("Jean");
  });

  it("PUT /api/groups/join-requests/:id/approve adds member", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: "r1", group_id: "g1", user_id: "user-2", status: "pending", group_name: "Voisins" }],
      })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .put("/api/groups/join-requests/r1/approve")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("approved");
  });

  it("PUT /api/groups/join-requests/:id/reject updates status", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "r1", group_id: "g1", user_id: "user-2", status: "pending" }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .put("/api/groups/join-requests/r1/reject")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("rejected");
  });

  it("POST /api/groups/:id/join creates request for public group", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "g1", name: "Public", is_public: true }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/groups/g1/join")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({});
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("pending");
  });

  it("POST /api/groups/:id/join rejects private group", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: "g1", name: "Privé", is_public: false }] });
    const res = await request(app)
      .post("/api/groups/g1/join")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({});
    expect(res.status).toBe(403);
  });

  it("GET /api/groups/:id/members requires membership", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .get("/api/groups/g1/members")
      .set("Authorization", `Bearer ${user2Token}`);
    expect(res.status).toBe(403);
  });

  it("GET /api/groups/:id/members returns masked phones for members", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: "u2", pseudo: "Jean", phone: "+243811111111", role: "member", joined_at: "2025-01-01" }],
      });
    const res = await request(app)
      .get("/api/groups/g1/members")
      .set("Authorization", `Bearer ${user2Token}`);
    expect(res.status).toBe(200);
    expect(res.body[0].phone).toContain("***");
  });

  it("POST /api/groups/:id/messages creates message for member", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ name: "Voisins" }] })
      .mockResolvedValueOnce({ rows: [{ pseudo: "Jean" }] })
      .mockResolvedValueOnce({
        rows: [{
          id: "m1",
          group_id: "g1",
          user_id: "user-2",
          content: "Bonjour",
          created_at: "2025-01-01T00:00:00Z",
        }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/groups/g1/messages")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({ content: "Bonjour" });
    expect(res.status).toBe(201);
    expect(res.body.content).toBe("Bonjour");
  });

  it("POST /api/groups/:id/alerts creates alert for member", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ name: "Voisins" }] })
      .mockResolvedValueOnce({ rows: [{ pseudo: "Jean" }] })
      .mockResolvedValueOnce({
        rows: [{
          id: "a1",
          group_id: "g1",
          author_id: "user-2",
          type: "help_needed",
          title: "Coupure courant",
          body: null,
          lat: null,
          lng: null,
          created_at: "2025-01-01T00:00:00Z",
        }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/groups/g1/alerts")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({ type: "help_needed", title: "Coupure courant" });
    expect(res.status).toBe(201);
    expect(res.body.type).toBe("help_needed");
  });
});

describe("Inbox", () => {
  it("GET /api/inbox requires auth", async () => {
    const res = await request(app).get("/api/inbox");
    expect(res.status).toBe(401);
  });
});

describe("History", () => {
  it("GET /api/history requires auth", async () => {
    const res = await request(app).get("/api/history");
    expect(res.status).toBe(401);
  });

  it("GET /api/history returns user incidents", async () => {
    mockQuery.mockResolvedValue({
      rows: [{ id: "i1", incident_type: "sos", status: "active", created_at: "2025-01-01T00:00:00Z" }],
    });
    const res = await request(app)
      .get("/api/history")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data[0].incident_type).toBe("sos");
    expect(res.body.history_limit).toBeDefined();
  });
});

describe("Structured group alerts", () => {
  it("POST /api/groups/:id/alerts accepts power_outage", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ name: "Voisins" }] })
      .mockResolvedValueOnce({ rows: [{ pseudo: "Jean" }] })
      .mockResolvedValueOnce({
        rows: [{
          id: "a2",
          group_id: "g1",
          author_id: "user-2",
          type: "power_outage",
          title: "Plus de courant",
          body: null,
          lat: null,
          lng: null,
          created_at: "2025-01-01T00:00:00Z",
        }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/groups/g1/alerts")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({ type: "power_outage", title: "Plus de courant" });
    expect(res.status).toBe(201);
    expect(res.body.type).toBe("power_outage");
  });
});

describe("Circle invites", () => {
  it("POST /api/invites/circle creates invite", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: "inv1",
        code: "ABCD1234",
        expires_at: "2025-01-03T00:00:00Z",
        max_uses: 5,
        use_count: 0,
        created_at: "2025-01-01T00:00:00Z",
      }],
    });
    const res = await request(app)
      .post("/api/invites/circle")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ ttl_hours: 48 });
    expect(res.status).toBe(201);
    expect(res.body.invite.code).toBe("ABCD1234");
    expect(res.body.share_url).toMatch(/\/invite\//);
  });
});

describe("Public trip follow", () => {
  it("GET /api/public/trips/:token returns read-only trip", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        id: "t1",
        status: "active",
        dest_label: "Maison",
        eta_at: "2025-01-01T01:00:00Z",
        origin_lat: -4.3,
        origin_lng: 15.3,
        dest_lat: -4.31,
        dest_lng: 15.31,
        last_lat: -4.305,
        last_lng: 15.305,
        last_ping_at: "2025-01-01T00:30:00Z",
        abnormal_stop_at: null,
        share_expires_at: "2025-01-02T00:00:00Z",
        created_at: "2025-01-01T00:00:00Z",
        arrived_at: null,
        traveler_pseudo: "Marie",
      }],
    });
    const res = await request(app).get("/api/public/trips/abc123token99");
    expect(res.status).toBe(200);
    expect(res.body.read_only).toBe(true);
    expect(res.body.trip.traveler_pseudo).toBe("Marie");
  });
});

describe("App version", () => {
  const prev = {};
  beforeEach(() => {
    for (const k of ["APP_LATEST_VERSION", "APP_MIN_VERSION", "APP_FORCE_UPDATE", "APP_STORE_URL"]) {
      prev[k] = process.env[k];
    }
  });
  afterEach(() => {
    for (const k of Object.keys(prev)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("GET /api/app/version defaults latest versions when env is empty", async () => {
    delete process.env.APP_LATEST_VERSION;
    delete process.env.ADMIN_WEB_VERSION;
    const {
      DEFAULT_MOBILE_VERSION,
      DEFAULT_ADMIN_WEB_VERSION,
    } = require("../src/controllers/appVersionController");
    const res = await request(app).get("/api/app/version");
    expect(res.status).toBe(200);
    expect(res.body.latestVersion).toBe(DEFAULT_MOBILE_VERSION);
    expect(res.body.adminWebVersion).toBe(DEFAULT_ADMIN_WEB_VERSION);
    expect(res.body.iosStoreUrl).toContain("apps.apple.com");
    expect(res.body.adminWebUrl).toContain("safealert-admin");
  });

  it("GET /api/app/version returns policy from env", async () => {
    process.env.APP_LATEST_VERSION = "1.0.2";
    process.env.APP_MIN_VERSION = "1.0.0";
    process.env.APP_FORCE_UPDATE = "false";
    process.env.APP_STORE_URL = "https://play.google.com/store/apps/details?id=com.safealert.safealert";
    const res = await request(app).get("/api/app/version");
    expect(res.status).toBe(200);
    expect(res.body.latestVersion).toBe("1.0.2");
    expect(res.body.minVersion).toBe("1.0.0");
    expect(res.body.forceUpdate).toBe(false);
    expect(res.body.storeUrl).toContain("com.safealert.safealert");
  });

  it("GET /api/app/version forceUpdate when APP_FORCE_UPDATE=true", async () => {
    process.env.APP_FORCE_UPDATE = "true";
    process.env.APP_LATEST_VERSION = "1.0.2";
    const res = await request(app).get("/api/app/version");
    expect(res.status).toBe(200);
    expect(res.body.forceUpdate).toBe(true);
  });

  it("GET /api/app/config returns flags and maintenance banner fields", async () => {
    process.env.FEATURE_MAINTENANCE_MODE = "false";
    process.env.FEATURE_SOS_ENABLED = "true";
    process.env.APP_LATEST_VERSION = "1.0.2";
    const res = await request(app).get("/api/app/config");
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("sosEnabled", true);
    expect(res.body).toHaveProperty("maintenance", false);
    expect(res.body).toHaveProperty("features");
    expect(res.body.features).toHaveProperty("liveStatus");
    expect(res.body.features).toHaveProperty("heatmap");
    expect(res.body.features).toHaveProperty("homeTiles");
    expect(res.body.features).toHaveProperty("neighborhoodWatch");
    expect(res.body.features).toHaveProperty("liveCircles");
    expect(res.body.features.homeTiles).toHaveProperty("neighborhood");
    expect(res.body.latestVersion).toBe("1.0.2");
  });
});

describe("Admin home tiles visibility", () => {
  it("GET /api/admin/settings/home-tiles lists services", async () => {
    const { clearHomeTilesCache } = require("../src/services/homeTiles");
    clearHomeTilesCache();
    mockQuery.mockResolvedValue({ rows: [] });
    const res = await request(app)
      .get("/api/admin/settings/home-tiles")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.tiles)).toBe(true);
    expect(res.body.tiles.some((t) => t.key === "neighborhood")).toBe(true);
    expect(res.body.tiles.some((t) => t.key === "live_circles")).toBe(true);
  });

  it("PUT /api/admin/settings/home-tiles hides a tile", async () => {
    const { clearHomeTilesCache } = require("../src/services/homeTiles");
    clearHomeTilesCache();
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // read overrides
      .mockResolvedValueOnce({ rows: [] }) // upsert
      .mockResolvedValueOnce({ rows: [{ value: JSON.stringify({ neighborhood: false }) }] }) // re-read
      .mockResolvedValueOnce({ rows: [] }); // audit
    const res = await request(app)
      .put("/api/admin/settings/home-tiles")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tiles: { neighborhood: false, live_circles: true } });
    expect(res.status).toBe(200);
    const nb = res.body.tiles.find((t) => t.key === "neighborhood");
    expect(nb.visible).toBe(false);
  });

  it("PUT /api/admin/settings/home-tiles forbidden for staff admin", async () => {
    const res = await request(app)
      .put("/api/admin/settings/home-tiles")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ tiles: { neighborhood: false } });
    expect(res.status).toBe(403);
  });
});

describe("Admin audit logs", () => {
  it("GET /api/admin/audit-logs returns paginated rows", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "a1",
            actor_id: "admin-1",
            action: "user.role_update",
            entity_type: "user",
            entity_id: "user-1",
            metadata: {},
            ip: "127.0.0.1",
            created_at: new Date().toISOString(),
            actor_pseudo: "Admin",
            actor_phone: "+243811111111",
          },
        ],
      });
    const res = await request(app)
      .get("/api/admin/audit-logs?page=1&limit=10")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].action).toBe("user.role_update");
    expect(res.body.total).toBe(1);
  });
});

describe("Sessions revoke", () => {
  it("POST /api/auth/sessions/revoke-all revokes other devices", async () => {
    const sessionToken = jwt.sign(
      { userId: "user-1", role: "citizen", jti: "jti-current", deviceId: "dev-1" },
      process.env.JWT_SECRET
    );
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "dev-row" }] }) // session check in authenticate
      .mockResolvedValueOnce({ rows: [] }) // revoke update
      .mockResolvedValueOnce({ rows: [] }); // audit (optional)
    const res = await request(app)
      .post("/api/auth/sessions/revoke-all")
      .set("Authorization", `Bearer ${sessionToken}`)
      .send({ keep_current: true });
    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/déconnectés/i);
  });
});

describe("Safe trips", () => {
  const tripBody = {
    origin_lat: -4.3217,
    origin_lng: 15.3125,
    dest_lat: -4.33,
    dest_lng: 15.32,
    dest_label: "Gombe",
    eta_minutes: 20,
    transport_mode: "moto",
  };

  it("POST /api/trips starts a trip without contacts or premium", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: "trip-1", status: "active", dest_label: "Gombe" }],
      })
      .mockResolvedValue({ rows: [] });
    const res = await request(app)
      .post("/api/trips")
      .set("Authorization", `Bearer ${validToken}`)
      .send(tripBody);
    expect(res.status).toBe(201);
    expect(res.body.trip.id).toBe("trip-1");
    expect(res.body.share_url).toMatch(/\/t\//);
    const insertSql = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes("INSERT INTO safe_trips")
    )?.[0];
    expect(insertSql).toBeTruthy();
    expect(insertSql).not.toMatch(/\$10::text/);
    expect(insertSql).toMatch(/\$11::int/);
  });

  it("POST /api/trips requires origin and destination", async () => {
    const res = await request(app)
      .post("/api/trips")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ origin_lat: -4.3, origin_lng: 15.3 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/origine|destination/i);
  });

  it("POST /api/trips rejects the same origin and destination", async () => {
    const res = await request(app)
      .post("/api/trips")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        origin_lat: -4.3217,
        origin_lng: 15.3125,
        dest_lat: -4.3217,
        dest_lng: 15.3125,
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/distinct/i);
  });

  it("POST /api/trips returns 409 when a trip is already active", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "trip-active", status: "active" }],
    });
    const res = await request(app)
      .post("/api/trips")
      .set("Authorization", `Bearer ${validToken}`)
      .send(tripBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/déjà en cours/i);
  });

  it("POST /api/trips falls back when share_token types conflict (42P08)", async () => {
    const typeErr = Object.assign(
      new Error("inconsistent types deduced for parameter $10"),
      { code: "42P08" }
    );
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(typeErr)
      .mockResolvedValueOnce({ rows: [{ id: "trip-2", status: "active" }] })
      .mockResolvedValue({ rows: [] });
    const res = await request(app)
      .post("/api/trips")
      .set("Authorization", `Bearer ${validToken}`)
      .send(tripBody);
    expect(res.status).toBe(201);
    expect(res.body.trip.id).toBe("trip-2");
  });

  it("POST /api/trips lets staff start even at the free weekly cap", async () => {
    const prev = process.env.FEATURE_PREMIUM;
    process.env.FEATURE_PREMIUM = "true";
    try {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: "trip-staff", status: "active" }] })
        .mockResolvedValue({ rows: [] });
      const res = await request(app)
        .post("/api/trips")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ ...tripBody, eta_minutes: 200 });
      expect(res.status).toBe(201);
      expect(res.body.trip.id).toBe("trip-staff");
    } finally {
      if (prev === undefined) delete process.env.FEATURE_PREMIUM;
      else process.env.FEATURE_PREMIUM = prev;
    }
  });

  it("POST /api/trips returns a precise 403 when the free weekly cap is reached", async () => {
    const prev = process.env.FEATURE_PREMIUM;
    process.env.FEATURE_PREMIUM = "true";
    try {
      mockQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ c: 3 }] });
      const res = await request(app)
        .post("/api/trips")
        .set("Authorization", `Bearer ${validToken}`)
        .send(tripBody);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/Limite de trajets/i);
      expect(res.body.code).toBe("PREMIUM_REQUIRED");
    } finally {
      if (prev === undefined) delete process.env.FEATURE_PREMIUM;
      else process.env.FEATURE_PREMIUM = prev;
    }
  });

  it("POST /api/trips/:id/places names a place for followers", async () => {
    const tripId = "44444444-4444-4444-8444-444444444444";
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: tripId,
          user_id: "user-1",
          status: "active",
          last_lat: -4.32,
          last_lng: 15.31,
          origin_lat: -4.32,
          origin_lng: 15.31,
          escort_contact_ids: [],
        }],
      })
      .mockResolvedValueOnce({
        rows: [{
          id: "place-1",
          label: "Marché central",
          lat: -4.32,
          lng: 15.31,
          created_at: new Date().toISOString(),
        }],
      })
      .mockResolvedValueOnce({ rows: [] }) // trust circle
      .mockResolvedValueOnce({ rows: [] }) // track
      .mockResolvedValueOnce({ rows: [] }); // places reload
    const res = await request(app)
      .post(`/api/trips/${tripId}/places`)
      .set("Authorization", `Bearer ${validToken}`)
      .send({ label: "Marché central" });
    expect(res.status).toBe(201);
    expect(res.body.place.label).toBe("Marché central");
  });
});

describe("Heatmap slots", () => {
  it("GET /api/map/heatmap accepts slot=evening", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ zone_name: "Gombe", total: 2, alerts: 1, vigilance: 1, danger: 0, avg_lat: -4.3, avg_lng: 15.3 }] })
      .mockResolvedValueOnce({ rows: [{ total: 0, alerts: 0 }] });
    const res = await request(app).get("/api/map/heatmap?days=7&slot=evening");
    expect(res.status).toBe(200);
    expect(res.body.slot).toBe("evening");
    expect(res.body.available_slots).toContain("weekend");
  });
});

describe("Neighborhood veille", () => {
  it("kinshasaHour returns 0–23", () => {
    const { kinshasaHour, kinshasaParts, minuteSlot } = require("../src/controllers/neighborhoodController");
    const h = kinshasaHour(new Date("2026-06-15T12:00:00.000Z"));
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(23);
    // Kinshasa = UTC+1 → 13:00
    expect(h).toBe(13);
    const parts = kinshasaParts(new Date("2026-06-15T13:30:00.000Z"));
    expect(parts.hour).toBe(14);
    expect(parts.minute).toBe(30);
    expect(minuteSlot(30)).toBe(30);
    expect(minuteSlot(37)).toBe(30);
  });

  it("POST /api/neighborhood/subscribe requires GPS to disambiguate cities", async () => {
    const res = await request(app)
      .post("/api/neighborhood/subscribe")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ quartier: "Gombe", digest_hour: 15 });
    expect(res.status).toBe(400);
  });

  it("POST /api/neighborhood/subscribe stores GPS + digest_minute 30", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "sub-1",
          quartier: "Gombe",
          city: "Kinshasa",
          digest_hour: 15,
          digest_minute: 30,
          lat: -4.3,
          lng: 15.3,
          radius_m: 5000,
        },
      ],
    });
    const res = await request(app)
      .post("/api/neighborhood/subscribe")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        quartier: "Gombe",
        city: "Kinshasa",
        digest_hour: 15,
        digest_minute: 30,
        lat: -4.3,
        lng: 15.3,
        radius_m: 5000,
      });
    expect(res.status).toBe(201);
    expect(res.body.digest_minute).toBe(30);
    expect(mockQuery.mock.calls[0][1][6]).toBe(15);
    expect(mockQuery.mock.calls[0][1][7]).toBe(30);
  });

  it("POST /api/neighborhood/subscribe rejects digest_minute 20", async () => {
    const res = await request(app)
      .post("/api/neighborhood/subscribe")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        quartier: "Gombe",
        digest_hour: 15,
        digest_minute: 20,
        lat: -4.3,
        lng: 15.3,
      });
    expect(res.status).toBe(400);
  });

  it("POST /api/neighborhood/subscribe defaults to hour 18 when omitted", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "sub-2", quartier: "Limete", digest_hour: 18, digest_minute: 0 }],
    });
    const res = await request(app)
      .post("/api/neighborhood/subscribe")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ quartier: "Limete", lat: -4.38, lng: 15.34 });
    expect(res.status).toBe(201);
    expect(mockQuery.mock.calls[0][1][6]).toBe(18);
  });

  it("POST /api/neighborhood/subscribe rejects hour 24", async () => {
    const res = await request(app)
      .post("/api/neighborhood/subscribe")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ quartier: "Gombe", digest_hour: 24, lat: -4.3, lng: 15.3 });
    expect(res.status).toBe(400);
  });

  it("PATCH /api/neighborhood/:id updates digest_hour and minute", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "sub-1", quartier: "Gombe", digest_hour: 9, digest_minute: 15 }],
    });
    const res = await request(app)
      .patch("/api/neighborhood/sub-1")
      .set("Authorization", `Bearer ${validToken}`)
      .send({ digest_hour: 9, digest_minute: 15 });
    expect(res.status).toBe(200);
    expect(res.body.digest_hour).toBe(9);
    expect(mockQuery.mock.calls[0][1][0]).toBe(9);
    expect(mockQuery.mock.calls[0][1][1]).toBe(15);
  });

  it("PATCH /api/neighborhood/:id requires digest_hour", async () => {
    const res = await request(app)
      .patch("/api/neighborhood/sub-1")
      .set("Authorization", `Bearer ${validToken}`)
      .send({});
    expect(res.status).toBe(400);
  });

  it("PATCH /api/neighborhood/:id returns 404 for another user", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .patch("/api/neighborhood/sub-1")
      .set("Authorization", `Bearer ${user2Token}`)
      .send({ digest_hour: 7 });
    expect(res.status).toBe(404);
  });

  it("POST /api/neighborhood/:id/send-now delivers digest", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: "sub-1",
            quartier: "Gombe",
            user_id: "user-1",
            fcm_token: null,
            phone: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ total: 2, sos: 1, warnings: 0, info: 1 }],
      })
      .mockResolvedValueOnce({ rows: [{ type: "sos", count: 1 }] })
      .mockResolvedValueOnce({ rows: [{ severity: "alert", count: 1 }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .post("/api/neighborhood/sub-1/send-now")
      .set("Authorization", `Bearer ${validToken}`);
    // No FCM/SMS → 502
    expect(res.status).toBe(502);
  });

  it("GET /api/neighborhood/digest returns summary and incidents", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ total: 3, sos: 1, warnings: 1, info: 1 }],
      })
      .mockResolvedValueOnce({ rows: [{ type: "sos", count: 1 }] })
      .mockResolvedValueOnce({ rows: [{ severity: "alert", count: 1 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "i1",
            incident_type: "sos",
            description: "Test",
            severity: "alert",
            zone_name: "Gombe",
            lat: -4.3,
            lng: 15.3,
            created_at: new Date().toISOString(),
          },
        ],
      });
    const res = await request(app)
      .get("/api/neighborhood/digest?quartier=Gombe")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(200);
    expect(res.body.quartier).toBe("Gombe");
    expect(res.body.summary.total).toBe(3);
    expect(res.body.summary.sos).toBe(1);
    expect(res.body.incidents).toHaveLength(1);
  });

  it("GET /api/neighborhood/digest requires quartier", async () => {
    const res = await request(app)
      .get("/api/neighborhood/digest")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(400);
  });
});

describe("Incident types catalog", () => {
  it("GET /api/incident-types is public and returns reportable types", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { slug: "agression", label_fr: "Agression", sort_order: 10 },
        { slug: "vol", label_fr: "Vol", sort_order: 20 },
      ],
    });
    const res = await request(app).get("/api/incident-types");
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[0].slug).toBe("agression");
  });

  it("GET /api/admin/incident-types allows staff to read", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "t1", slug: "vol", label_fr: "Vol", active: true }],
    });
    const res = await request(app)
      .get("/api/admin/incident-types")
      .set("Authorization", `Bearer ${staffToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].slug).toBe("vol");
  });

  it("POST /api/admin/incident-types is superadmin only", async () => {
    const denied = await request(app)
      .post("/api/admin/incident-types")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ slug: "inondation", label_fr: "Inondation" });
    expect(denied.status).toBe(403);

    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "t2", slug: "inondation", label_fr: "Inondation", active: true }],
    });
    const ok = await request(app)
      .post("/api/admin/incident-types")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ slug: "inondation", label_fr: "Inondation" });
    expect(ok.status).toBe(201);
    expect(ok.body.slug).toBe("inondation");
  });

  it("PATCH /api/admin/incident-types/:id updates label", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "t1", slug: "vol", label_fr: "Vol à l'arraché", active: true }],
    });
    const res = await request(app)
      .patch("/api/admin/incident-types/t1")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ label_fr: "Vol à l'arraché" });
    expect(res.status).toBe(200);
    expect(res.body.label_fr).toBe("Vol à l'arraché");
  });

  it("DELETE /api/admin/incident-types/:id hard-deletes unused types", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "t3", slug: "inondation", system: false }] })
      .mockResolvedValueOnce({ rows: [{ n: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .delete("/api/admin/incident-types/t3")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
  });

  it("DELETE /api/admin/incident-types/:id deactivates types still in use", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "t1", slug: "vol", system: false }] })
      .mockResolvedValueOnce({ rows: [{ n: 4 }] })
      .mockResolvedValueOnce({
        rows: [{ id: "t1", slug: "vol", active: false }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const res = await request(app)
      .delete("/api/admin/incident-types/t1")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.deactivated).toBe(true);
  });

  it("DELETE /api/admin/incident-types/:id refuses system types", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: "t0", slug: "sos", system: true }],
    });
    const res = await request(app)
      .delete("/api/admin/incident-types/t0")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(400);
  });
});
