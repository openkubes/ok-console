-- Console v1.2.4 WP02 (F06): Console-wide platform settings, separate from Security settings (founder D2).
-- One row per installation; a missing row means every setting is off (founder D1: Virtual Machines stay hidden after
-- an upgrade until a Super Admin turns them on). Every change writes its audit row in the same transaction.
CREATE TABLE IF NOT EXISTS ok_console.platform_settings (
  installation text PRIMARY KEY,
  revision uuid NOT NULL,
  show_virtual_machines boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL CHECK (char_length(updated_by) BETWEEN 1 AND 200),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS ok_console.platform_settings_audit (
  revision uuid PRIMARY KEY,
  installation text NOT NULL,
  actor text NOT NULL,
  method text NOT NULL CHECK (method IN ('Local', 'OIDC')),
  correlation_id text NOT NULL,
  previous jsonb NOT NULL,
  effective jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON ok_console.platform_settings, ok_console.platform_settings_audit FROM PUBLIC;
