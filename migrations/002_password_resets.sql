-- One link per member at a time. The address is kept so that a link stops working if the member's email address changes.
CREATE TABLE resets (
  member_id uuid PRIMARY KEY REFERENCES members ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  email text NOT NULL,
  expires_at timestamptz NOT NULL
);
