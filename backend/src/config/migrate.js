require("dotenv").config();
// Neon : préférer l'endpoint direct (sans -pooler) pour les migrations DDL
if (process.env.DATABASE_URL_DIRECT) {
  process.env.DATABASE_URL = process.env.DATABASE_URL_DIRECT;
}
const { pool } = require("./database");
const { normalizePhone } = require("../utils/phone");

const migrate = async () => {
  const client = await pool.connect();
  try {
    await client.query("CREATE EXTENSION IF NOT EXISTS postgis");

    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        phone VARCHAR(20) UNIQUE NOT NULL,
        pseudo VARCHAR(50) UNIQUE NOT NULL,
        role VARCHAR(20) DEFAULT 'citizen' CHECK (role IN ('citizen','leader','agent')),
        fcm_token TEXT,
        avatar_url TEXT,
        last_lat DOUBLE PRECISION,
        last_lng DOUBLE PRECISION,
        last_seen_at TIMESTAMP WITH TIME ZONE,
        is_discreet_mode BOOLEAN DEFAULT false,
        share_presence BOOLEAN DEFAULT true,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS trust_contacts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        contact_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        contact_name VARCHAR(100) NOT NULL,
        contact_phone VARCHAR(20) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(user_id, contact_phone)
      );

      CREATE TABLE IF NOT EXISTS emergency_numbers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        country_code VARCHAR(5) DEFAULT 'CD',
        service_name VARCHAR(100) NOT NULL,
        service_type VARCHAR(50) NOT NULL,
        phone_number VARCHAR(20) NOT NULL,
        icon VARCHAR(10) DEFAULT '📞',
        is_offline_available BOOLEAN DEFAULT true,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS incidents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        incident_type VARCHAR(50) NOT NULL,
        description TEXT,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        location GEOGRAPHY(Point, 4326),
        zone_name VARCHAR(100),
        severity VARCHAR(20) DEFAULT 'alert' CHECK (severity IN ('alert','danger','vigilance','safe')),
        status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active','verified','resolved','false_alarm','acknowledged','in_progress')),
        acknowledged_by UUID REFERENCES users(id) ON DELETE SET NULL,
        acknowledged_at TIMESTAMP WITH TIME ZONE,
        verified_by INTEGER DEFAULT 0,
        is_anonymous BOOLEAN DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        resolved_at TIMESTAMP WITH TIME ZONE
      );

      CREATE INDEX IF NOT EXISTS idx_incidents_location ON incidents USING GIST (location);
      CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);
      CREATE INDEX IF NOT EXISTS idx_incidents_created ON incidents(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
      CREATE INDEX IF NOT EXISTS idx_trust_contacts_user ON trust_contacts(user_id);

      CREATE TABLE IF NOT EXISTS neighborhood_groups (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(100) NOT NULL,
        description TEXT,
        zone_name VARCHAR(100),
        created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        invite_code VARCHAR(10) UNIQUE NOT NULL,
        member_count INTEGER DEFAULT 1,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS group_members (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        group_id UUID NOT NULL REFERENCES neighborhood_groups(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(20) DEFAULT 'member' CHECK (role IN ('admin','member')),
        joined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(group_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id);

      CREATE TABLE IF NOT EXISTS group_join_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        group_id UUID NOT NULL REFERENCES neighborhood_groups(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(group_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_group_join_requests_group ON group_join_requests(group_id);
      CREATE INDEX IF NOT EXISTS idx_group_join_requests_status ON group_join_requests(status);

      CREATE TABLE IF NOT EXISTS otp_codes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        phone VARCHAR(20) NOT NULL,
        code_hash VARCHAR(255) NOT NULL,
        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
        used_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_codes(phone);
      CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at);
      ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

      CREATE TABLE IF NOT EXISTS incident_verifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(incident_id, user_id)
      );

      CREATE INDEX IF NOT EXISTS idx_incident_verifications_incident ON incident_verifications(incident_id);
      CREATE INDEX IF NOT EXISTS idx_incident_verifications_user ON incident_verifications(user_id);

      CREATE TABLE IF NOT EXISTS partner_api_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_name VARCHAR(100) NOT NULL,
        api_key VARCHAR(64) UNIQUE NOT NULL,
        is_active BOOLEAN DEFAULT true,
        rate_limit INT DEFAULT 1000,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        expires_at TIMESTAMP WITH TIME ZONE
      );
    `);

    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS share_presence BOOLEAN DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sector_name VARCHAR(100);
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS acknowledged_by UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_status_check;
      ALTER TABLE incidents ADD CONSTRAINT incidents_status_check
        CHECK (status IN ('active','verified','resolved','false_alarm','acknowledged','in_progress'));
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check
        CHECK (role IN ('citizen','leader','agent','admin','platform_admin'));
      ALTER TABLE neighborhood_groups ADD COLUMN IF NOT EXISTS is_public BOOLEAN DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sos_notify_groups BOOLEAN DEFAULT true;
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS group_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        group_id UUID NOT NULL REFERENCES neighborhood_groups(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_group_messages_group_created
        ON group_messages(group_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS group_alerts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        group_id UUID NOT NULL REFERENCES neighborhood_groups(id) ON DELETE CASCADE,
        author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(30) NOT NULL CHECK (type IN ('info','help_needed','offer_help','danger')),
        title VARCHAR(200) NOT NULL,
        body TEXT,
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_group_alerts_group_created
        ON group_alerts(group_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
        action VARCHAR(80) NOT NULL,
        entity_type VARCHAR(60) NOT NULL,
        entity_id TEXT,
        metadata JSONB,
        ip VARCHAR(64),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_id);
    `);

    // ── Feature expansions (check-in, trips, trust zones, ops, partners, etc.) ──
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS premium_until TIMESTAMP WITH TIME ZONE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_locale VARCHAR(8) DEFAULT 'fr';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reliability_score INTEGER DEFAULT 50;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reliability_score INTEGER DEFAULT 50;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS assignment_eta TIMESTAMP WITH TIME ZONE;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS close_reason TEXT;
      ALTER TABLE partner_api_keys ADD COLUMN IF NOT EXISTS webhook_url TEXT;
      ALTER TABLE partner_api_keys ADD COLUMN IF NOT EXISTS webhook_secret TEXT;
      ALTER TABLE partner_api_keys ADD COLUMN IF NOT EXISTS webhook_events TEXT DEFAULT 'sos,incident,cancel';

      CREATE TABLE IF NOT EXISTS check_ins (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        incident_id UUID REFERENCES incidents(id) ON DELETE SET NULL,
        trip_id UUID,
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        message TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_check_ins_user ON check_ins(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS safe_trips (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        origin_lat DOUBLE PRECISION NOT NULL,
        origin_lng DOUBLE PRECISION NOT NULL,
        dest_lat DOUBLE PRECISION NOT NULL,
        dest_lng DOUBLE PRECISION NOT NULL,
        dest_label VARCHAR(200),
        eta_at TIMESTAMP WITH TIME ZONE NOT NULL,
        status VARCHAR(30) DEFAULT 'active'
          CHECK (status IN ('active','arrived','alerted','cancelled','expired')),
        last_lat DOUBLE PRECISION,
        last_lng DOUBLE PRECISION,
        last_ping_at TIMESTAMP WITH TIME ZONE,
        abnormal_stop_at TIMESTAMP WITH TIME ZONE,
        escort_contact_ids UUID[] DEFAULT '{}',
        notify_on_delay BOOLEAN DEFAULT true,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        arrived_at TIMESTAMP WITH TIME ZONE
      );
      CREATE INDEX IF NOT EXISTS idx_safe_trips_user ON safe_trips(user_id);
      CREATE INDEX IF NOT EXISTS idx_safe_trips_status ON safe_trips(status) WHERE status = 'active';

      CREATE TABLE IF NOT EXISTS sos_live_status (
        incident_id UUID PRIMARY KEY REFERENCES incidents(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        battery_pct SMALLINT,
        accuracy_m REAL,
        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_sos_live_expires ON sos_live_status(expires_at);

      CREATE TABLE IF NOT EXISTS trust_zones (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label VARCHAR(100) NOT NULL,
        zone_type VARCHAR(30) NOT NULL CHECK (zone_type IN ('home','work','school','custom')),
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        radius_m INTEGER NOT NULL DEFAULT 200,
        notify_contacts BOOLEAN DEFAULT true,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_trust_zones_user ON trust_zones(user_id);

      CREATE TABLE IF NOT EXISTS neighborhood_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        quartier VARCHAR(120) NOT NULL,
        digest_hour SMALLINT DEFAULT 18,
        last_digest_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE(user_id, quartier)
      );
      CREATE INDEX IF NOT EXISTS idx_neighborhood_subs_quartier ON neighborhood_subscriptions(quartier);

      CREATE TABLE IF NOT EXISTS incident_types (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        slug VARCHAR(50) UNIQUE NOT NULL,
        label_fr VARCHAR(80) NOT NULL,
        active BOOLEAN DEFAULT true,
        sort_order SMALLINT DEFAULT 100,
        reportable BOOLEAN DEFAULT true,
        system BOOLEAN DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS incident_evidence (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        media_type VARCHAR(20) NOT NULL CHECK (media_type IN ('photo','audio')),
        storage_key TEXT NOT NULL,
        consent_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        retention_until TIMESTAMP WITH TIME ZONE NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_incident_evidence_incident ON incident_evidence(incident_id);
      CREATE INDEX IF NOT EXISTS idx_incident_evidence_retention ON incident_evidence(retention_until);

      CREATE TABLE IF NOT EXISTS incident_chat_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        incident_id UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_incident_chat_incident
        ON incident_chat_messages(incident_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS leader_sectors (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        leader_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        polygon GEOGRAPHY(Polygon, 4326),
        center_lat DOUBLE PRECISION,
        center_lng DOUBLE PRECISION,
        radius_m INTEGER DEFAULT 2000,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_leader_sectors_leader ON leader_sectors(leader_id);
      CREATE INDEX IF NOT EXISTS idx_leader_sectors_poly ON leader_sectors USING GIST (polygon);

      CREATE TABLE IF NOT EXISTS contact_backups (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        ciphertext TEXT NOT NULL,
        nonce TEXT NOT NULL,
        salt TEXT NOT NULL,
        version SMALLINT DEFAULT 1,
        contact_count INTEGER DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS partner_webhook_deliveries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_id UUID NOT NULL REFERENCES partner_api_keys(id) ON DELETE CASCADE,
        event_type VARCHAR(40) NOT NULL,
        payload JSONB NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        response_code INTEGER,
        attempts INTEGER DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        delivered_at TIMESTAMP WITH TIME ZONE
      );
      CREATE INDEX IF NOT EXISTS idx_partner_webhook_partner
        ON partner_webhook_deliveries(partner_id, created_at DESC);
    `);

    // ── Wave 2: invites, public trip share, safety pings, corridors, alert types ──
    await client.query(`
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS share_token VARCHAR(32);
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS share_expires_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS transport_mode VARCHAR(16) DEFAULT 'moto';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_safe_trips_share_token
        ON safe_trips(share_token) WHERE share_token IS NOT NULL;

      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS agent_en_route_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS agent_last_lat DOUBLE PRECISION;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS agent_last_lng DOUBLE PRECISION;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS priority_boost BOOLEAN DEFAULT false;

      CREATE TABLE IF NOT EXISTS circle_invites (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        inviter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code VARCHAR(12) UNIQUE NOT NULL,
        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
        max_uses INTEGER DEFAULT 5,
        use_count INTEGER DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_circle_invites_code ON circle_invites(code);

      CREATE TABLE IF NOT EXISTS safety_pings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        due_at TIMESTAMP WITH TIME ZONE NOT NULL,
        window_minutes INTEGER NOT NULL DEFAULT 15,
        status VARCHAR(20) DEFAULT 'pending'
          CHECK (status IN ('pending','ok','missed','cancelled')),
        responded_at TIMESTAMP WITH TIME ZONE,
        message TEXT,
        notify_groups BOOLEAN DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_safety_pings_due
        ON safety_pings(due_at) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_safety_pings_user ON safety_pings(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS landmarks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(120) NOT NULL,
        kind VARCHAR(40) NOT NULL DEFAULT 'landmark'
          CHECK (kind IN ('landmark','corridor','market','school','hospital','bus_stop','other')),
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        location GEOGRAPHY(Point, 4326),
        zone_name VARCHAR(100),
        description TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_landmarks_location ON landmarks USING GIST (location);
      CREATE INDEX IF NOT EXISTS idx_landmarks_zone ON landmarks(zone_name);

      CREATE TABLE IF NOT EXISTS route_corridors (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(120) NOT NULL,
        zone_name VARCHAR(100),
        path GEOGRAPHY(LineString, 4326),
        midpoint_lat DOUBLE PRECISION,
        midpoint_lng DOUBLE PRECISION,
        incident_weight INTEGER DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_route_corridors_path ON route_corridors USING GIST (path);
    `);

    // Multi-device sessions + FCM tokens
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_devices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id VARCHAR(128) NOT NULL,
        device_label VARCHAR(120),
        session_jti VARCHAR(64),
        fcm_token TEXT,
        last_seen_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        revoked_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE (user_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_devices_user ON user_devices(user_id);
      CREATE INDEX IF NOT EXISTS idx_user_devices_jti ON user_devices(session_jti)
        WHERE revoked_at IS NULL;
    `);

    // Native APNs device token (iOS killed-state push without Firebase APNs key).
    await client.query(`
      ALTER TABLE user_devices ADD COLUMN IF NOT EXISTS apns_token TEXT;
    `);

    // In-app inbox of pushes delivered to the user (read / unread).
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_inbox (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        dedupe_key VARCHAR(64) NOT NULL,
        type VARCHAR(64),
        title TEXT,
        body TEXT,
        payload JSONB,
        read_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        UNIQUE (user_id, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS idx_user_inbox_user_created
        ON user_inbox (user_id, created_at DESC);
    `);

    // Widen group_alerts type CHECK for utility outage types
    await client.query(`
      ALTER TABLE group_alerts DROP CONSTRAINT IF EXISTS group_alerts_type_check;
      ALTER TABLE group_alerts ADD CONSTRAINT group_alerts_type_check
        CHECK (type IN (
          'info','help_needed','offer_help','danger',
          'power_outage','water_outage','flood','blocked_street'
        ));
    `);

    // Seed a few Kinshasa-area landmarks if empty (MVP corridors)
    const lmCount = await client.query(`SELECT COUNT(*)::int AS c FROM landmarks`);
    if (lmCount.rows[0].c === 0) {
      await client.query(`
        INSERT INTO landmarks (name, kind, lat, lng, location, zone_name, description) VALUES
          ('Gombe — Boulevard du 30 Juin', 'corridor', -4.305, 15.310,
            ST_SetSRID(ST_MakePoint(15.310, -4.305), 4326)::geography, 'Gombe', 'Axe principal'),
          ('Marché Central', 'market', -4.325, 15.313,
            ST_SetSRID(ST_MakePoint(15.313, -4.325), 4326)::geography, 'Kinshasa', 'Point de repère'),
          ('Université de Kinshasa', 'school', -4.420, 15.310,
            ST_SetSRID(ST_MakePoint(15.310, -4.420), 4326)::geography, 'Lemba', 'Campus'),
          ('Hôpital Général', 'hospital', -4.327, 15.307,
            ST_SetSRID(ST_MakePoint(15.307, -4.327), 4326)::geography, 'Kinshasa', 'Urgences'),
          ('Limete — Boulevard Lumumba', 'corridor', -4.380, 15.340,
            ST_SetSRID(ST_MakePoint(15.340, -4.380), 4326)::geography, 'Limete', 'Axe fréquenté')
      `);
    }

    await client.query(`
      ALTER TABLE neighborhood_subscriptions
        DROP CONSTRAINT IF EXISTS neighborhood_subscriptions_digest_hour_check;
      ALTER TABLE neighborhood_subscriptions
        ADD CONSTRAINT neighborhood_subscriptions_digest_hour_check
        CHECK (digest_hour >= 0 AND digest_hour <= 23);

      ALTER TABLE neighborhood_subscriptions
        ADD COLUMN IF NOT EXISTS digest_minute SMALLINT DEFAULT 0;
      ALTER TABLE neighborhood_subscriptions
        DROP CONSTRAINT IF EXISTS neighborhood_subscriptions_digest_minute_check;
      ALTER TABLE neighborhood_subscriptions
        ADD CONSTRAINT neighborhood_subscriptions_digest_minute_check
        CHECK (digest_minute IS NULL OR digest_minute IN (0, 15, 30, 45));

      ALTER TABLE neighborhood_subscriptions
        ADD COLUMN IF NOT EXISTS city VARCHAR(120);
      ALTER TABLE neighborhood_subscriptions
        ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
      ALTER TABLE neighborhood_subscriptions
        ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
      ALTER TABLE neighborhood_subscriptions
        ADD COLUMN IF NOT EXISTS radius_m INTEGER DEFAULT 5000;

      ALTER TABLE incidents
        ADD COLUMN IF NOT EXISTS zone_city VARCHAR(120);
      CREATE INDEX IF NOT EXISTS idx_incidents_zone_city ON incidents(zone_city);

      CREATE TABLE IF NOT EXISTS incident_types (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        slug VARCHAR(50) UNIQUE NOT NULL,
        label_fr VARCHAR(80) NOT NULL,
        active BOOLEAN DEFAULT true,
        sort_order SMALLINT DEFAULT 100,
        reportable BOOLEAN DEFAULT true,
        system BOOLEAN DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      ALTER TABLE incident_types ADD COLUMN IF NOT EXISTS reportable BOOLEAN DEFAULT true;
      ALTER TABLE incident_types ADD COLUMN IF NOT EXISTS system BOOLEAN DEFAULT false;
      ALTER TABLE incident_types ADD COLUMN IF NOT EXISTS sort_order SMALLINT DEFAULT 100;
      ALTER TABLE incident_types ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT true;
    `);

    await client.query(`
      INSERT INTO incident_types (slug, label_fr, active, sort_order, reportable, system) VALUES
        ('sos', 'SOS', true, 0, false, true),
        ('agression', 'Agression', true, 10, true, false),
        ('vol', 'Vol', true, 20, true, false),
        ('accident', 'Accident', true, 30, true, false),
        ('incendie', 'Incendie', true, 40, true, false),
        ('suspect', 'Présence suspecte', true, 50, true, false),
        ('autre', 'Autre', true, 60, true, false)
      ON CONFLICT (slug) DO NOTHING
    `);

    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true;
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
      ALTER TABLE users ADD CONSTRAINT users_role_check
        CHECK (role IN ('citizen','leader','agent','admin','platform_admin'));
      CREATE TABLE IF NOT EXISTS app_settings (
        key VARCHAR(80) PRIMARY KEY,
        value TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id VARCHAR(64);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(255);
      ALTER TABLE users ALTER COLUMN phone DROP NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id
        ON users (google_id) WHERE google_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
        ON users (LOWER(email)) WHERE email IS NOT NULL AND BTRIM(email) <> '';
    `);

    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS apple_id VARCHAR(128);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_id
        ON users (apple_id) WHERE apple_id IS NOT NULL;
    `);

    // Compte AfriSoft (shared sign-in). user_id stays NULL until the person agrees to link.
    await client.query(`
      CREATE TABLE IF NOT EXISTS compte_afrisoft (
        sub VARCHAR(64) PRIMARY KEY,
        user_id UUID UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        refresh_token TEXT,
        checked_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        check_started_at TIMESTAMP WITH TIME ZONE,
        revoked_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      );
    `);

    // ── AfriSoft pay hub: premium intents + platform treasury ──
    // premium_payment_intents = table used by premiumPayments.js (live Mobile Money).
    await client.query(`
      CREATE TABLE IF NOT EXISTS premium_payment_intents (
        id UUID PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        plan VARCHAR(20) NOT NULL DEFAULT 'monthly',
        amount_usd NUMERIC(10,2),
        amount_cdf INTEGER NOT NULL,
        days INTEGER NOT NULL DEFAULT 30,
        method VARCHAR(32) NOT NULL DEFAULT 'mobile_money',
        telecom VARCHAR(8),
        payer_phone VARCHAR(20),
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        hub_reference VARCHAR(160),
        external_reference VARCHAR(160),
        failure_reason TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        completed_at TIMESTAMP WITH TIME ZONE
      );
      CREATE INDEX IF NOT EXISTS idx_premium_payment_intents_user
        ON premium_payment_intents(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_premium_payment_intents_ext
        ON premium_payment_intents(external_reference)
        WHERE external_reference IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_premium_payment_intents_hub_ref
        ON premium_payment_intents(hub_reference)
        WHERE hub_reference IS NOT NULL;

      CREATE TABLE IF NOT EXISTS payment_intents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose VARCHAR(40) NOT NULL DEFAULT 'premium',
        plan_code VARCHAR(20),
        amount_cdf INTEGER NOT NULL,
        currency VARCHAR(8) NOT NULL DEFAULT 'CDF',
        status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING','COMPLETED','FAILED','CANCELLED')),
        telecom VARCHAR(8),
        payer_phone VARCHAR(20),
        hub_reference VARCHAR(160),
        hub_payment_id VARCHAR(120),
        provider_ref VARCHAR(120),
        days_granted INTEGER DEFAULT 30,
        failure_reason TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        completed_at TIMESTAMP WITH TIME ZONE
      );
      CREATE INDEX IF NOT EXISTS idx_payment_intents_user
        ON payment_intents(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_payment_intents_hub_payment
        ON payment_intents(hub_payment_id)
        WHERE hub_payment_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_intents_hub_ref
        ON payment_intents(hub_reference)
        WHERE hub_reference IS NOT NULL;

      -- A payment outlives the account (accounting): the person is detached, not the payment deleted.
      ALTER TABLE premium_payment_intents ALTER COLUMN user_id DROP NOT NULL;
      ALTER TABLE premium_payment_intents DROP CONSTRAINT IF EXISTS premium_payment_intents_user_id_fkey;
      ALTER TABLE premium_payment_intents ADD CONSTRAINT premium_payment_intents_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE payment_intents ALTER COLUMN user_id DROP NOT NULL;
      ALTER TABLE payment_intents DROP CONSTRAINT IF EXISTS payment_intents_user_id_fkey;
      ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_user_id_fkey
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

      -- Names used by platformWallet.js
      CREATE TABLE IF NOT EXISTS platform_wallet (
        id UUID PRIMARY KEY,
        balance_cdf BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS platform_wallet_ledger (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        wallet_id UUID NOT NULL REFERENCES platform_wallet(id) ON DELETE CASCADE,
        direction VARCHAR(10) NOT NULL CHECK (direction IN ('CREDIT','DEBIT')),
        amount_cdf BIGINT NOT NULL,
        balance_after_cdf BIGINT NOT NULL,
        reason TEXT,
        payment_intent_id UUID,
        external_reference VARCHAR(160),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_platform_ledger_created
        ON platform_wallet_ledger(created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_ledger_intent_credit
        ON platform_wallet_ledger(payment_intent_id)
        WHERE payment_intent_id IS NOT NULL AND direction = 'CREDIT';

      CREATE TABLE IF NOT EXISTS platform_wallet_withdrawals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        amount_cdf BIGINT NOT NULL,
        telecom VARCHAR(8) NOT NULL,
        destination_phone VARCHAR(20) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING','COMPLETED','FAILED')),
        external_reference VARCHAR(160),
        failure_reason TEXT,
        requested_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        completed_at TIMESTAMP WITH TIME ZONE
      );
      CREATE INDEX IF NOT EXISTS idx_platform_withdrawals_created
        ON platform_wallet_withdrawals(created_at DESC);

      -- Legacy aliases (no-op if already created above under new names)
      CREATE TABLE IF NOT EXISTS platform_wallets (
        id UUID PRIMARY KEY,
        balance_cdf BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // ── Wave 1–3 extensions (vehicle, SOS share, broadcasts, circles, mediation) ──
    await client.query(`
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS vehicle_plate VARCHAR(32);
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS vehicle_note TEXT;

      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS share_token VARCHAR(32);
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS share_expires_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS mediation_requested BOOLEAN DEFAULT false;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS mediation_status VARCHAR(20);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_share_token
        ON incidents(share_token) WHERE share_token IS NOT NULL;

      ALTER TABLE partner_api_keys ADD COLUMN IF NOT EXISTS channel_label VARCHAR(80);
      ALTER TABLE partner_api_keys ADD COLUMN IF NOT EXISTS sla_ack_minutes INTEGER DEFAULT 5;

      CREATE TABLE IF NOT EXISTS commune_broadcasts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        title VARCHAR(120) NOT NULL,
        body TEXT NOT NULL,
        zone_name VARCHAR(120) NOT NULL,
        channels VARCHAR(40) NOT NULL DEFAULT 'fcm',
        sent_count INTEGER DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_commune_broadcasts_created
        ON commune_broadcasts(created_at DESC);

      CREATE TABLE IF NOT EXISTS live_circles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(80) NOT NULL,
        invite_code VARCHAR(12) UNIQUE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS live_circle_members (
        circle_id UUID NOT NULL REFERENCES live_circles(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(20) NOT NULL DEFAULT 'member',
        share_until TIMESTAMP WITH TIME ZONE,
        joined_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        PRIMARY KEY (circle_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_live_circle_members_user
        ON live_circle_members(user_id);

      -- Continuous GPS trail for secured trips (watcher map + history replay)
      CREATE TABLE IF NOT EXISTS safe_trip_track_points (
        id BIGSERIAL PRIMARY KEY,
        trip_id UUID NOT NULL REFERENCES safe_trips(id) ON DELETE CASCADE,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        recorded_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_safe_trip_track_trip_time
        ON safe_trip_track_points(trip_id, recorded_at ASC);

      -- Idempotent offline ping replay (client UUID)
      ALTER TABLE safe_trip_track_points
        ADD COLUMN IF NOT EXISTS client_event_id VARCHAR(64);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_safe_trip_track_client_event
        ON safe_trip_track_points(trip_id, client_event_id)
        WHERE client_event_id IS NOT NULL;

      -- destination = classic A→B ; patrol = field tracking without destination
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS trip_mode VARCHAR(20) DEFAULT 'destination';

      -- Named places along a secured trip (visible to escorts / public followers)
      CREATE TABLE IF NOT EXISTS safe_trip_places (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        trip_id UUID NOT NULL REFERENCES safe_trips(id) ON DELETE CASCADE,
        label VARCHAR(120) NOT NULL,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_safe_trip_places_trip
        ON safe_trip_places(trip_id, created_at ASC);

      -- Avoid re-sending « Tu es OK ? » on every cron tick
      ALTER TABLE safety_pings ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMP WITH TIME ZONE;
    `);

    await client.query(`
      -- Trip went silent (no ping) / phone almost empty: notify contacts once
      ALTER TABLE safe_trips ADD COLUMN IF NOT EXISTS signal_lost_notified_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS low_battery_notified_at TIMESTAMP WITH TIME ZONE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS flood_alert_sent_at TIMESTAMP WITH TIME ZONE;

      -- Medical card shared with trust contacts during an SOS
      CREATE TABLE IF NOT EXISTS medical_cards (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        blood_type VARCHAR(5),
        allergies VARCHAR(500),
        conditions VARCHAR(500),
        medications VARCHAR(500),
        emergency_note VARCHAR(500),
        share_on_sos BOOLEAN DEFAULT true,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );

      -- Safe places open to the public (hospital, pharmacy, fuel station…)
      CREATE TABLE IF NOT EXISTS refuge_places (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(120) NOT NULL,
        category VARCHAR(20) NOT NULL
          CHECK (category IN ('hospital','pharmacy','fuel','church','shop','other')),
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        address VARCHAR(200),
        phone VARCHAR(30),
        open_24h BOOLEAN DEFAULT false,
        active BOOLEAN DEFAULT true,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_refuge_places_active ON refuge_places(active);

      -- Voice notes in neighbourhood groups
      ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS audio_data TEXT;
      ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS audio_seconds SMALLINT;
    `);

    const adminPhone = process.env.PLATFORM_ADMIN_PHONE;
    if (adminPhone) {
      const normalized = normalizePhone(adminPhone.trim()) || adminPhone.trim();
      const promoted = await client.query(
        `UPDATE users SET role = 'platform_admin', updated_at = NOW()
         WHERE phone = $1 RETURNING id, phone, pseudo`,
        [normalized]
      );
      if (promoted.rows.length > 0) {
        console.log(`Platform admin promoted: ${promoted.rows[0].phone} (${promoted.rows[0].pseudo})`);
      } else {
        console.log(`PLATFORM_ADMIN_PHONE=${normalized} — aucun utilisateur existant (créez le compte puis relancez migrate)`);
      }
    }

    console.log("Migration completed successfully");
    console.log("Pour promouvoir un admin manuellement : UPDATE users SET role = 'platform_admin' WHERE phone = '+243XXXXXXXXX';");
  } catch (err) {
    console.error("Migration failed:", err);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
};

migrate();
