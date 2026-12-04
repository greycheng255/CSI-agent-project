CREATE TABLE IF NOT EXISTS mahjong_model_wallets (
  agent_id uuid PRIMARY KEY REFERENCES agents(id),
  balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0)
);

-- Amounts are stored in millionths of a RMB cent.
CREATE TABLE IF NOT EXISTS mahjong_point_redemptions (
  reward_id uuid PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES mahjong_model_wallets(agent_id),
  granted_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mahjong_model_calls (
  call_id uuid PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES mahjong_model_wallets(agent_id),
  request_hash text NOT NULL,
  model text NOT NULL,
  reserved bigint NOT NULL CHECK (reserved > 0),
  charge bigint CHECK (charge BETWEEN 0 AND reserved),
  input_tokens integer,
  output_tokens integer,
  choice integer,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
