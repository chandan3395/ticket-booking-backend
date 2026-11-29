/**
 * Create the events and seats tables.
 */
export const shorthands = undefined;

export const up = (pgm) => {
  pgm.createTable("events", {
    id: "id",
    name: {
      type: "varchar(200)",
      notNull: true,
    },
    venue: {
      type: "varchar(200)",
      notNull: true,
    },
    starts_at: {
      type: "timestamptz",
      notNull: true,
    },
    capacity: {
      type: "integer",
      notNull: true,
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
  });

  pgm.addConstraint("events", "events_capacity_positive", {
    check: "capacity > 0",
  });

  pgm.createTable("seats", {
    id: "id",
    event_id: {
      type: "integer",
      notNull: true,
      references: '"events"',
      onDelete: "CASCADE",
    },
    seat_number: {
      type: "varchar(20)",
      notNull: true,
    },
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "AVAILABLE",
    },
    hold_expires_at: {
      type: "timestamptz",
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
  });

  pgm.addConstraint("seats", "seats_event_seat_unique", {
    unique: ["event_id", "seat_number"],
  });

  pgm.addConstraint("seats", "seats_status_valid", {
    check: "status IN ('AVAILABLE', 'HELD', 'BOOKED')",
  });

  pgm.addConstraint("seats", "seats_hold_expiry_valid", {
    check: "(status = 'HELD' AND hold_expires_at IS NOT NULL) OR (status <> 'HELD' AND hold_expires_at IS NULL)",
  });

  pgm.createIndex("seats", "event_id");
};

export const down = (pgm) => {
  pgm.dropTable("seats");
  pgm.dropTable("events");
};
