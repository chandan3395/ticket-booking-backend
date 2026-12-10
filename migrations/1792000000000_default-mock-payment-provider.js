// Preserve historical provider labels and records; only new rows default to mock.
export const up = (pgm) => {
  pgm.alterColumn("payments", "provider", { default: "mock" });
};

export const down = (pgm) => {
  pgm.alterColumn("payments", "provider", { default: "razorpay" });
};
