-- Windup Transport, rest of docs/TRANSPORT_PLAN.md: waitlists, roll call, daily shuttles,
-- mileage, pickup-spot preferences.

-- Waiting list: a signup with waitlisted_at set is waiting for vehicle_id (doesn't take a seat).
ALTER TABLE transport_signups ADD COLUMN waitlisted_at INTEGER;

-- Daily shuttles (kind = 'shuttle') are for one day of a multi-day event.
ALTER TABLE transport_vehicles ADD COLUMN service_date TEXT;      -- YYYY-MM-DD in the team timezone
-- Mileage log for cars.
ALTER TABLE transport_vehicles ADD COLUMN miles REAL;
ALTER TABLE transport_vehicles ADD COLUMN miles_by TEXT;

-- Who rides each daily shuttle.
CREATE TABLE transport_shuttle_riders (
  vehicle_id  INTEGER NOT NULL REFERENCES transport_vehicles(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (vehicle_id, user_id)
);
CREATE INDEX idx_shuttle_riders_user ON transport_shuttle_riders (user_id);

-- Departure roll call: riders marked on board, per vehicle and leg ('to' | 'from' | 'day').
CREATE TABLE transport_boarding (
  vehicle_id  INTEGER NOT NULL REFERENCES transport_vehicles(id) ON DELETE CASCADE,
  leg         TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  boarded_at  INTEGER NOT NULL,
  boarded_by  TEXT NOT NULL,                 -- staff email
  PRIMARY KEY (vehicle_id, leg, user_id)
);

-- A student's preferred pickup spot (a transport.pickup_locations id), to list nearby carpools first.
CREATE TABLE transport_prefs (
  user_id             TEXT PRIMARY KEY,
  pickup_location_id  TEXT,
  updated_at          INTEGER NOT NULL
);
