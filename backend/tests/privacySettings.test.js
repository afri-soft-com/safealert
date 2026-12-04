const path = require("path");

const mockQuery = vi.fn();
const dbPath = path.resolve(__dirname, "../src/config/database.js");
require.cache[dbPath] = { exports: { pool: { query: mockQuery, on: vi.fn() } } };

const { ensurePrivacyDefaults } = require("../src/services/privacySettings");
const {
  DEFAULT_PRIVACY_BODY,
  DEFAULT_PRIVACY_VERSION,
  PREVIOUS_DEFAULT_PRIVACY_BODIES,
} = require("../src/services/privacyDefaults");

const writes = () =>
  mockQuery.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO app_settings"));

beforeEach(() => mockQuery.mockReset());

describe("ensurePrivacyDefaults", () => {
  it("seeds the policy when none is stored", async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await ensurePrivacyDefaults();
    expect(writes()).toHaveLength(4);
  });

  it("upgrades a stored copy of the previous default", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ value: PREVIOUS_DEFAULT_PRIVACY_BODIES[0].trim() }] });
    mockQuery.mockResolvedValue({ rows: [] });
    await ensurePrivacyDefaults();
    const values = writes().map(([, params]) => params[1]);
    expect(values).toContain(DEFAULT_PRIVACY_BODY);
    expect(values).toContain(DEFAULT_PRIVACY_VERSION);
  });

  it("keeps a policy edited in the console", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ value: "# Ma politique" }] });
    await ensurePrivacyDefaults();
    expect(writes()).toHaveLength(0);
  });

  it("covers the medical card, audio and Open-Meteo", () => {
    expect(DEFAULT_PRIVACY_BODY).toMatch(/Fiche médicale/);
    expect(DEFAULT_PRIVACY_BODY).toMatch(/Audio/);
    expect(DEFAULT_PRIVACY_BODY).toMatch(/Open-Meteo/);
  });
});
