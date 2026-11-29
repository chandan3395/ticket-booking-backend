export const shorthands = undefined;

export const up = (pgm) => {
  pgm.createIndex("seats", ["hold_expires_at"], {
    name: "seats_expired_holds_idx",
    where: "status = 'HELD'",
  });

  pgm.createIndex("bookings", ["hold_expires_at"], {
    name: "bookings_pending_expiry_idx",
    where: "status = 'PENDING'",
  });
};

export const down = (pgm) => {
  pgm.dropIndex("bookings", ["hold_expires_at"], {
    name: "bookings_pending_expiry_idx",
  });
  pgm.dropIndex("seats", ["hold_expires_at"], {
    name: "seats_expired_holds_idx",
  });
};
