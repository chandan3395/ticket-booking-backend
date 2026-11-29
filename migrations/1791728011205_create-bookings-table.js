export const shorthands = undefined;

export const up = (pgm) => {
  pgm.createTable("bookings", {
    id: "id",
    seat_id: {
      type: "integer",
      notNull: true,
      references: '"seats"',
      onDelete: "RESTRICT",
    },
    user_email: {
      type: "varchar(255)",
      notNull: true,
    },
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "PENDING",
    },
    hold_expires_at: {
      type: "timestamptz",
      notNull: true,
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
  });

  pgm.addConstraint("bookings", "bookings_status_valid", {
    check: "status IN ('PENDING', 'CONFIRMED', 'EXPIRED', 'CANCELLED')",
  });

  pgm.createIndex(
    "bookings",
    "seat_id",
    {
      name: "bookings_one_active_per_seat",
      unique: true,
      where: "status = 'PENDING'",
    }
  );
};

export const down = (pgm) => {
  pgm.dropTable("bookings");
};
