-- Audit log of robots.txt opt-outs. Rows are only ever added. `url` is the URL the
-- caller asked for (the root URL of a crawl).
CREATE TABLE IF NOT EXISTS robots_overrides (
  id         bigserial PRIMARY KEY,
  operation  text NOT NULL,
  url        text NOT NULL,
  api_key_id integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
