-- db/modules/06_rbac_and_audit.sql
-- Copyright 2026 Sergey Sergeev
-- SPDX-License-Identifier: Apache-2.0

-- Module 06: Role-Based Access Control (`users`), controller scope targets (`controller_targets`,
-- `controller_keywords`), and append-only security/compliance audit log (`audit_logs`).

-- Platform user accounts supporting local password authentication and Active Directory LDAPS bind.
CREATE TABLE users (
    id            BIGSERIAL PRIMARY KEY,
    username      VARCHAR(128) NOT NULL UNIQUE,
    full_name     VARCHAR(255) NOT NULL,
    email         VARCHAR(255),
    role          VARCHAR(24) NOT NULL CHECK (role IN ('admin', 'supervisor', 'controller')),
    auth_provider VARCHAR(16) NOT NULL DEFAULT 'local' CHECK (auth_provider IN ('local', 'ldap')),
    password_hash TEXT,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    supervisor_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_by    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();

-- Per-controller visibility ACL rules scoping access to specific employees, departments, or CUCM endpoints.
-- Unique partial index on `endpoint_id` enforces exclusive 1:1 assignment of a recording device to a single controller.
CREATE TABLE controller_targets (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    employee_id BIGINT REFERENCES employees(id) ON DELETE CASCADE,
    department  VARCHAR(255),
    endpoint_id BIGINT REFERENCES employee_endpoints(id) ON DELETE CASCADE,
    assigned_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT controller_targets_check CHECK (
        (CASE WHEN employee_id IS NOT NULL THEN 1 ELSE 0 END)
        + (CASE WHEN department IS NOT NULL THEN 1 ELSE 0 END)
        + (CASE WHEN endpoint_id IS NOT NULL THEN 1 ELSE 0 END) = 1
    )
);

CREATE INDEX idx_controller_targets_user_id ON controller_targets(user_id);
CREATE UNIQUE INDEX idx_controller_targets_emp ON controller_targets(user_id, employee_id) WHERE employee_id IS NOT NULL;
CREATE UNIQUE INDEX idx_controller_targets_dept ON controller_targets(user_id, department) WHERE department IS NOT NULL;
CREATE UNIQUE INDEX idx_controller_targets_unique_endpoint ON controller_targets(endpoint_id) WHERE endpoint_id IS NOT NULL;

-- Watchlist keywords assigned to a controller for transcript monitoring and highlighting.
CREATE TABLE controller_keywords (
    id         BIGSERIAL PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    keyword    VARCHAR(128) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, keyword)
);

-- Immutable append-only audit trail recording authentication, enrollment, playback, and settings events.
CREATE TABLE audit_logs (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT REFERENCES users(id) ON DELETE SET NULL,
    username    VARCHAR(128) NOT NULL,
    action      VARCHAR(64) NOT NULL,
    target_type VARCHAR(64),
    target_id   VARCHAR(128),
    ip_address  INET,
    details     JSONB,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_created_at ON audit_logs(created_at DESC);
CREATE INDEX idx_audit_logs_user_id ON audit_logs(user_id);
CREATE INDEX idx_audit_logs_action ON audit_logs(action);

-- Enforce immutability on `audit_logs` by blocking any UPDATE or DELETE statements.
CREATE TRIGGER trg_audit_logs_immutable
    BEFORE DELETE OR UPDATE ON audit_logs
    FOR EACH ROW
    EXECUTE FUNCTION prevent_audit_log_mutation();
