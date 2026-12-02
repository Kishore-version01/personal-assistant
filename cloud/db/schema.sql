-- ==============================================================================
-- Schema for Personal AI Assistant Cloud Execution & Persistence (Phase 3.1)
-- ==============================================================================


-- 1. Action Plans Table (Persistent Idempotency Record)
CREATE TABLE IF NOT EXISTS action_plans (
    approval_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    total_sessions INTEGER NOT NULL CHECK (total_sessions >= 0),
    status TEXT NOT NULL DEFAULT 'EXECUTED'
        CHECK (status IN ('STAGED', 'EXECUTED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Scheduled Sessions Table (Concrete Execution Workloads)
CREATE TABLE IF NOT EXISTS scheduled_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    approval_id TEXT NOT NULL
        REFERENCES action_plans(approval_id)
        ON DELETE CASCADE,

    task_name TEXT NOT NULL,

    start_time TIMESTAMPTZ NOT NULL,

    end_time TIMESTAMPTZ NOT NULL,

    duration_mins INTEGER NOT NULL
        CHECK (duration_mins > 0),

    notification_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            notification_status IN (
                'pending',
                'claimed',
                'delivered',
                'failed'
            )
        ),

    claimed_at TIMESTAMPTZ,
    claim_expires_at TIMESTAMPTZ,
    claim_token TEXT,
    claim_owner TEXT,

    delivery_attempts INTEGER NOT NULL DEFAULT 0,
    last_attempt_at TIMESTAMPTZ,
    next_retry_at TIMESTAMPTZ,
    last_failure_reason TEXT,
    last_failure_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    recipient TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (end_time > start_time)
);

-- 3. Indexes for Time-Window, Notification, and Lease Lookups
CREATE INDEX IF NOT EXISTS idx_sessions_window
ON scheduled_sessions (start_time, end_time);

CREATE INDEX IF NOT EXISTS idx_sessions_notification
ON scheduled_sessions (notification_status, start_time);

CREATE INDEX IF NOT EXISTS idx_sessions_claim_lease
ON scheduled_sessions (notification_status, claim_expires_at);

CREATE INDEX IF NOT EXISTS idx_sessions_approval_id
ON scheduled_sessions (approval_id);

-- 4. Atomic Commit Function with Advisory Lock & Fingerprint Verification
CREATE OR REPLACE FUNCTION commit_action_plan(
    p_approval_id TEXT,
    p_fingerprint TEXT,
    p_sessions JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_existing_fingerprint TEXT;
    v_existing_total INTEGER;
    v_session_count INTEGER;
    v_sess JSONB;
    v_lock_key BIGINT;
BEGIN
    -- Advisory transaction lock scoped to approval_id to serialize concurrent commits of same plan
    v_lock_key := hashtext(p_approval_id)::bigint;
    PERFORM pg_advisory_xact_lock(v_lock_key);


    -- Check if plan already exists
    SELECT fingerprint, total_sessions
    INTO v_existing_fingerprint, v_existing_total
    FROM action_plans
    WHERE approval_id = p_approval_id;

    IF FOUND THEN
        -- Verify logical plan equality
        IF v_existing_fingerprint = p_fingerprint THEN
            RETURN jsonb_build_object(
                'approval_id', p_approval_id,
                'sessions_created', v_existing_total,
                'is_idempotent_replay', true
            );
        ELSE
            RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: approval_id % already exists with different payload', p_approval_id;
        END IF;
    END IF;

    -- Validate sessions array
    v_session_count := jsonb_array_length(p_sessions);
    IF v_session_count < 1 THEN
        RAISE EXCEPTION 'INVALID_PAYLOAD: sessions array must not be empty';
    END IF;

    -- Insert action plan record
    INSERT INTO action_plans (approval_id, fingerprint, total_sessions, status)
    VALUES (p_approval_id, p_fingerprint, v_session_count, 'EXECUTED');

    -- Insert each session record
    FOR v_sess IN SELECT * FROM jsonb_array_elements(p_sessions)
    LOOP
        INSERT INTO scheduled_sessions (
            approval_id,
            task_name,
            start_time,
            end_time,
            duration_mins,
            notification_status,
            recipient
        ) VALUES (
            p_approval_id,
            (v_sess->>'task_name')::TEXT,
            (v_sess->>'start')::TIMESTAMPTZ,
            (v_sess->>'end')::TIMESTAMPTZ,
            (v_sess->>'duration_mins')::INTEGER,
            COALESCE(v_sess->>'notification_status', 'pending')::TEXT,
            (v_sess->>'recipient')::TEXT
        );
    END LOOP;

    RETURN jsonb_build_object(
        'approval_id', p_approval_id,
        'sessions_created', v_session_count,
        'is_idempotent_replay', false
    );
END;
$$;


-- 5. Atomic Claim Due Sessions Function (FOR UPDATE SKIP LOCKED with Lease Assignment)
CREATE OR REPLACE FUNCTION claim_due_sessions(
    p_now TIMESTAMPTZ,
    p_batch_size INTEGER,
    p_lease_seconds INTEGER,
    p_worker_id TEXT
)
RETURNS TABLE (
    id UUID,
    approval_id TEXT,
    task_name TEXT,
    start_time TIMESTAMPTZ,
    end_time TIMESTAMPTZ,
    duration_mins INTEGER,
    notification_status TEXT,
    claimed_at TIMESTAMPTZ,
    claim_expires_at TIMESTAMPTZ,
    claim_token TEXT,
    claim_owner TEXT,
    delivery_attempts INTEGER,
    last_attempt_at TIMESTAMPTZ,
    next_retry_at TIMESTAMPTZ,
    last_failure_reason TEXT,
    last_failure_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ,
    recipient TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
    RETURN QUERY
    WITH eligible AS (
        SELECT s.id AS eligible_id
        FROM scheduled_sessions s
        WHERE (
            -- Either pending, due, and past any scheduled retry backoff delay
            (
                s.notification_status = 'pending'
                AND s.start_time <= p_now
                AND (s.next_retry_at IS NULL OR s.next_retry_at <= p_now)
            )
            OR
            -- Or claimed but lease expired (crash recovery)
            (
                s.notification_status = 'claimed'
                AND s.claim_expires_at IS NOT NULL
                AND s.claim_expires_at <= p_now
            )
        )
        ORDER BY s.start_time ASC, s.created_at ASC
        LIMIT p_batch_size
        FOR UPDATE SKIP LOCKED
    )
    UPDATE scheduled_sessions s
    SET
        notification_status = 'claimed',
        claimed_at = p_now,
        claim_expires_at = p_now + (p_lease_seconds || ' seconds')::INTERVAL,
        claim_token = gen_random_uuid()::TEXT,
        claim_owner = p_worker_id
    FROM eligible
    WHERE s.id = eligible.eligible_id
    RETURNING
        s.id,
        s.approval_id,
        s.task_name,
        s.start_time,
        s.end_time,
        s.duration_mins,
        s.notification_status,
        s.claimed_at,
        s.claim_expires_at,
        s.claim_token,
        s.claim_owner,
        s.delivery_attempts,
        s.last_attempt_at,
        s.next_retry_at,
        s.last_failure_reason,
        s.last_failure_at,
        s.delivered_at,
        s.created_at,
        s.recipient;
END;
$$;


-- 6. Atomic Release Session Claim Function (Token-Guarded)
CREATE OR REPLACE FUNCTION release_session_claim(
    p_session_id UUID,
    p_claim_token TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    UPDATE scheduled_sessions
    SET notification_status = 'pending',
        claimed_at = NULL,
        claim_expires_at = NULL,
        claim_token = NULL,
        claim_owner = NULL
    WHERE id = p_session_id
      AND notification_status = 'claimed'
      AND claim_token = p_claim_token;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated > 0;
END;
$$;


-- 7. Atomic Record Delivery Success Function (Token-Guarded)
CREATE OR REPLACE FUNCTION record_delivery_success(
    p_session_id UUID,
    p_claim_token TEXT,
    p_delivered_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    UPDATE scheduled_sessions
    SET notification_status = 'delivered',
        delivered_at = COALESCE(p_delivered_at, NOW()),
        delivery_attempts = delivery_attempts + 1,
        last_attempt_at = COALESCE(p_delivered_at, NOW()),
        claimed_at = NULL,
        claim_expires_at = NULL,
        claim_token = NULL,
        claim_owner = NULL
    WHERE id = p_session_id
      AND notification_status = 'claimed'
      AND claim_token = p_claim_token;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated > 0;
END;
$$;


-- 8. Atomic Record Delivery Retry Function (Token-Guarded)
CREATE OR REPLACE FUNCTION record_delivery_retry(
    p_session_id UUID,
    p_claim_token TEXT,
    p_failure_reason TEXT,
    p_next_retry_at TIMESTAMPTZ,
    p_attempt_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    UPDATE scheduled_sessions
    SET notification_status = 'pending',
        delivery_attempts = delivery_attempts + 1,
        last_attempt_at = COALESCE(p_attempt_at, NOW()),
        last_failure_reason = p_failure_reason,
        last_failure_at = COALESCE(p_attempt_at, NOW()),
        next_retry_at = p_next_retry_at,
        claimed_at = NULL,
        claim_expires_at = NULL,
        claim_token = NULL,
        claim_owner = NULL
    WHERE id = p_session_id
      AND notification_status = 'claimed'
      AND claim_token = p_claim_token;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated > 0;
END;
$$;


-- 9. Atomic Record Delivery Failure Function (Token-Guarded)
CREATE OR REPLACE FUNCTION record_delivery_failure(
    p_session_id UUID,
    p_claim_token TEXT,
    p_failure_reason TEXT,
    p_failed_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_updated INTEGER;
BEGIN
    UPDATE scheduled_sessions
    SET notification_status = 'failed',
        delivery_attempts = delivery_attempts + 1,
        last_attempt_at = COALESCE(p_failed_at, NOW()),
        last_failure_reason = p_failure_reason,
        last_failure_at = COALESCE(p_failed_at, NOW()),
        claimed_at = NULL,
        claim_expires_at = NULL,
        claim_token = NULL,
        claim_owner = NULL
    WHERE id = p_session_id
      AND notification_status = 'claimed'
      AND claim_token = p_claim_token;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated > 0;
END;
$$;


-- 10. Devices Table (Phase 1 / Phase 4.6 Device Identification & Push Tokens)
CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    push_token TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'unknown',
    device_name TEXT,
    public_key TEXT,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_devices_platform
ON devices (platform);

-- 11. Ephemeral Pairing Sessions Table (Signal / WhatsApp Web Device Pairing)
CREATE TABLE IF NOT EXISTS pairing_sessions (
    pairing_token TEXT PRIMARY KEY,
    pairing_code TEXT NOT NULL,
    secondary_device_id TEXT NOT NULL,
    secondary_device_name TEXT,
    platform TEXT NOT NULL DEFAULT 'web',
    public_key TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'expired', 'rejected')),
    primary_device_id TEXT,
    signature TEXT,
    sync_payload TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pairing_code ON pairing_sessions (pairing_code);
CREATE INDEX IF NOT EXISTS idx_pairing_status ON pairing_sessions (status);

-- 12. Linked Devices Table (Primary <-> Secondary Device Relationships)
CREATE TABLE IF NOT EXISTS linked_devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    primary_device_id TEXT NOT NULL,
    secondary_device_id TEXT NOT NULL,
    secondary_device_name TEXT,
    platform TEXT NOT NULL DEFAULT 'web',
    public_key TEXT,
    linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (primary_device_id, secondary_device_id)
);

CREATE INDEX IF NOT EXISTS idx_linked_primary ON linked_devices (primary_device_id);

-- 13. Ephemeral E2EE Sync Envelopes Relay Table (Phase 5.2)
CREATE TABLE IF NOT EXISTS sync_envelopes (
    server_seq BIGSERIAL PRIMARY KEY,
    envelope_id TEXT NOT NULL UNIQUE,
    primary_device_id TEXT NOT NULL,
    sender_device_id TEXT NOT NULL,
    recipient_device_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    signature TEXT NOT NULL,
    sender_created_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sync_recipient_seq
    ON sync_envelopes (recipient_device_id, server_seq);
CREATE INDEX IF NOT EXISTS idx_sync_expires_at
    ON sync_envelopes (expires_at);




