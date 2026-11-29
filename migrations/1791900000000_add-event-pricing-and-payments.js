/**
 * Add event pricing, payment attempts, and webhook deduplication.
 */
export const shorthands = undefined;

export const up = (pgm) => {
  pgm.addColumn("events", {
    price_paise: {
      type: "integer",
      notNull: true,
      default: 10000,
    },
  });
  pgm.addConstraint("events", "events_price_paise_positive", {
    check: "price_paise > 0",
  });

  pgm.createTable("payments", {
    id: "id",
    booking_id: {
      type: "integer",
      notNull: true,
      references: '"bookings"',
      onDelete: "RESTRICT",
    },
    provider: {
      type: "varchar(30)",
      notNull: true,
      default: "razorpay",
    },
    amount_paise: {
      type: "integer",
      notNull: true,
    },
    currency: {
      type: "varchar(3)",
      notNull: true,
      default: "INR",
    },
    status: {
      type: "varchar(24)",
      notNull: true,
      default: "INITIATING",
    },
    idempotency_key: {
      type: "varchar(255)",
      notNull: true,
      unique: true,
    },
    provider_order_id: {
      type: "varchar(100)",
      unique: true,
    },
    provider_payment_id: {
      type: "varchar(100)",
      unique: true,
    },
    failure_reason: {
      type: "text",
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
    updated_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
  });

  pgm.addConstraint("payments", "payments_amount_positive", {
    check: "amount_paise > 0",
  });
  pgm.addConstraint("payments", "payments_status_valid", {
    check: "status IN ('INITIATING', 'PENDING', 'SUCCEEDED', 'FAILED', 'REFUND_REQUIRED', 'REFUNDED')",
  });
  pgm.addConstraint("payments", "payments_currency_inr", {
    check: "currency = 'INR'",
  });

  // Only one unresolved or successful payment attempt per booking.
  // FAILED attempts allow a new attempt with a new idempotency key.
  pgm.createIndex("payments", "booking_id", {
    name: "payments_one_active_attempt_per_booking",
    unique: true,
    where: "status IN ('INITIATING', 'PENDING', 'SUCCEEDED', 'REFUND_REQUIRED')",
  });
  pgm.createIndex("payments", ["status", "created_at"], {
    name: "payments_status_created_idx",
  });

  pgm.createTable("payment_webhook_events", {
    provider_event_id: {
      type: "varchar(255)",
      primaryKey: true,
    },
    event_type: {
      type: "varchar(100)",
      notNull: true,
    },
    received_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
    processed_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("current_timestamp"),
    },
  });
};

export const down = (pgm) => {
  pgm.dropTable("payment_webhook_events");
  pgm.dropIndex("payments", ["status", "created_at"], {
    name: "payments_status_created_idx",
  });
  pgm.dropIndex("payments", "payments_one_active_attempt_per_booking", {
    name: "payments_one_active_attempt_per_booking",
  });
  pgm.dropTable("payments");
  pgm.dropConstraint("events", "events_price_paise_positive");
  pgm.dropColumn("events", "price_paise");
};
