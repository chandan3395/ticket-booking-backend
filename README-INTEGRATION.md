# Integration notes

The earlier patch-installation instructions are obsolete. Hold expiration, booking routes and
payments are already integrated. Do not copy old modules over this repository or rename migrations.

Use [README.md](README.md), [the blueprint](docs/SIMULATION_PLATFORM_BLUEPRINT.md),
[API contracts](docs/FRONTEND_API_CONTRACTS.md) and [the final audit](docs/FINAL_PROJECT_AUDIT.md)
for current setup, architecture, verified results and exact PowerShell startup.

Booking confirmation requires verified successful payment events. Cancellation and expiry release
reservations transactionally; late captures retain REFUND_REQUIRED obligations. Schema changes
require new migrations. Historical evidence must not be deleted as a cleanup shortcut.
