# Contracts module

The module is mounted at `/api/v1/contracts`. It follows the backend's
Express/Sequelize conventions and requires both an authenticated user and a
validated `X-Company-Id` membership context.

Contract changes are tenant-scoped and versioned. Effective-contract changes
are recorded as immutable contract records instead of overwriting history.
Lifecycle events and expiration alerts are written to `contract_outbox` in the
same transaction as the contract change. Consumers should process these
records idempotently and set `publishedAt` only after successful delivery.

`POST /:id/renewals` creates a successor starting the day after the previous
term, returns the successor and marks its predecessor `RENEWED`. The old end
date and document links remain in the original contract. Attach the successor's
document through `POST /:id/documents`. Use `POST /:id/annul` with a reason to
annul an effective contract.

`GET /expiring` lists active contracts from today through the largest configured
window. `GET /compliance` adds overdue terms. Both report signed civil days in
Luanda. The alert job emits at most one alert per contract and window without
changing the status. The default windows are 7, 15 and 30 days. Set company
windows with `PUT /expiration-policy` and a body such as `{"windows":[7,15,30]}`.
Records marked `EXPIRED` by earlier versions remain visible for review.

Contract-type renewal limits and an opaque `legalRuleVersionId` are configurable
per company. This module does not hard-code Angolan legal limits or validate
legal rule identifiers; that requires an approved `legal-rules` provider.
PostgreSQL RLS supplements repository-level company filters and transaction
context; it does not replace authorization middleware.
