-- Accounts. These three tables are read before we know which business a request
-- belongs to, so they are not under row-level security: every query on them
-- must name the member, session or business it wants.
CREATE TABLE businesses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  name text NOT NULL,
  email text,
  password_hash text,
  pin_hash text,
  role text NOT NULL CHECK (role IN ('owner','manager','cashier')),
  active boolean NOT NULL DEFAULT true,
  pin_fails int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX members_email ON members (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX members_business ON members (business_id);
CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES members ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_member ON sessions (member_id);

-- Business data. business_id defaults to the current business and row-level
-- security hides every other business, even if a query forgets to filter.
CREATE FUNCTION current_business() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.business', true), '')::uuid $$;

CREATE TABLE stores (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, name text NOT NULL, addr text NOT NULL DEFAULT '', closed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (business_id, id)
);
CREATE TABLE products (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, name text NOT NULL,
  price int NOT NULL CHECK (price >= 0), cost int CHECK (cost >= 0),
  vat smallint NOT NULL CHECK (vat IN (0,5,20)), eat boolean NOT NULL DEFAULT false,
  cat text NOT NULL DEFAULT '', code text NOT NULL DEFAULT '', sup text NOT NULL DEFAULT '',
  track boolean NOT NULL DEFAULT false, min int, rq int,
  x jsonb NOT NULL DEFAULT '{}', sp jsonb NOT NULL DEFAULT '{}',
  sample boolean NOT NULL DEFAULT false, deleted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (business_id, id)
);
CREATE UNIQUE INDEX products_code ON products (business_id, code) WHERE code <> '' AND NOT deleted;
CREATE TABLE stock (
  business_id uuid NOT NULL DEFAULT current_business(),
  store_id text NOT NULL, product_id text NOT NULL, qty int NOT NULL,
  PRIMARY KEY (business_id, store_id, product_id),
  FOREIGN KEY (business_id, store_id) REFERENCES stores ON DELETE CASCADE,
  FOREIGN KEY (business_id, product_id) REFERENCES products ON DELETE CASCADE
);
-- Sales and refunds are never edited. A refund is a new row pointing at its sale.
CREATE TABLE sales (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, store_id text NOT NULL, member_id uuid REFERENCES members,
  at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL CHECK (type IN ('sale','refund')), of_id text, total int NOT NULL, data jsonb NOT NULL,
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, store_id) REFERENCES stores,
  FOREIGN KEY (business_id, of_id) REFERENCES sales
);
CREATE INDEX sales_at ON sales (business_id, at DESC);
CREATE INDEX sales_of ON sales (business_id, of_id) WHERE of_id IS NOT NULL;
CREATE TABLE moves (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, at timestamptz NOT NULL DEFAULT now(), store_id text NOT NULL, to_id text,
  member_id uuid REFERENCES members, data jsonb NOT NULL,
  PRIMARY KEY (business_id, id), FOREIGN KEY (business_id, store_id) REFERENCES stores
);
CREATE INDEX moves_at ON moves (business_id, at DESC);
CREATE TABLE held (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, store_id text NOT NULL, spot int, data jsonb NOT NULL, at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, id), FOREIGN KEY (business_id, store_id) REFERENCES stores
);
CREATE UNIQUE INDEX held_spot ON held (business_id, store_id, spot) WHERE spot IS NOT NULL;
CREATE TABLE orders (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, store_id text NOT NULL, data jsonb NOT NULL, at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, id), FOREIGN KEY (business_id, store_id) REFERENCES stores
);
CREATE TABLE cashups (
  business_id uuid NOT NULL DEFAULT current_business() REFERENCES businesses ON DELETE CASCADE,
  id text NOT NULL, store_id text NOT NULL, member_id uuid REFERENCES members,
  at timestamptz NOT NULL DEFAULT now(), expected int NOT NULL, counted int NOT NULL,
  PRIMARY KEY (business_id, id), FOREIGN KEY (business_id, store_id) REFERENCES stores
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['stores','products','stock','sales','moves','held','orders','cashups'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY own_business ON %I USING (business_id = current_business()) WITH CHECK (business_id = current_business())', t);
  END LOOP;
END $$;
