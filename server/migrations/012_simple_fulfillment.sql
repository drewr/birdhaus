-- Fulfillment is now just local pick-up or local delivery for a flat fee, with
-- the buyer's comments (docs/design/simple-fulfillment.md). Slots, locations,
-- delivery settings and the radius check are gone from the code. Their tables
-- and the older orders' slot columns stay, so history survives and instances
-- still running during a rollout keep working. "if not exists" because dev ran
-- this file once under its earlier name, 011_simple_fulfillment.sql.
alter table orders add column if not exists comments text;
