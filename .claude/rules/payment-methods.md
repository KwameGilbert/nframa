---
paths:
  - "src/**/paymentMethod*"
  - "src/**/payout*"
  - "tests/paymentMethods*"
  - "tests/payoutMethods*"
  - "tests/gatewayAccounts*"
  - "src/utils/personName.ts"
---

# Payment methods and payout methods

Riders and drivers save how they pay or get paid, and drivers choose where earnings go. Payouts are sent to these accounts (see Payouts in `wallet-payments.md`); nothing here is charged or tokenized. A gateway can only pay a Ghana mobile money number, or a bank it has a code for (`whyNotPayable`).

- **Banks** are one list, `src/config/banks.ts`, with each gateway's code. A saved account keeps our `code` (Paystack's, or Hubtel's where Paystack has none) and our name for the bank; the gateway's file translates with `findBank(details)?.codes.<gateway>`. Always go through `findBank`: rider apps up to 2026-12 send UBA's code for CalBank, and it corrects that from the name. `GET /banks` lists only what the active gateway can pay; saving an account with a code that isn't in the list answers 400.

- **`paymentMethods`** (`/payment-methods`, `paymentMethod.model.ts`): `card`, `mobile_money` or `bank_account`, riders and drivers. A card is only _described_ (brand, last four, expiry): the create schema is a strict object, so a full card number or CVV answers 400 rather than being ignored. Mobile money and bank details are stored in `metadata` in full (the gateway needs them to pay out) but **every response and audit entry goes through `maskedDetails` (`src/utils/paymentDetails.ts`), which masks them to the last four digits**; `httpLogger` and the activity log's `redact` blank the request body's `phoneNumber`/`accountNumber`. `provider` and `tokenizedReference` are nullable placeholders for the integration and are in the model's `excludedColumns` with `identifier` (a normalized key; a partial unique index on active rows makes saving the same method twice a 409).
- **Immutable details:** only the label and `isPrimary` can be edited. Changing a number means removing the method and saving a new one. Remove is a hard delete, and also deletes any payout method built on it.
- **Verification is automatic; the checks are off** ("Payment method checks are off" in the code; `plans/PARKED_FEATURES.md` says how to bring them back). `createMethod` saves every method as `verified`, whatever its type, and as primary if the person has none. The staff route, the registered-name lookup (`checkRegisteredName`), the review email and notice, and keeping rejected methods hidden (`deactivate`) are commented out or unused. `failed` only remains on methods staff rejected before: those can't be used, but removing and saving one again verifies it. `registeredName`/`verifiedByName` are only set on older rows; the name goes to staff only (`staffPaymentMethodView`). So money can go out to, and a payment prompt can be sent to (`phoneToPrompt`), any account someone saves. Only a verified method can be primary; one primary per person (partial unique index). Tests that need a rejected or waiting one use `setVerification` in `tests/helpers/paymentMethods.ts`.
- **`payoutMethods`** (`/payout-methods`, `payoutMethod.model.ts`): drivers only. Points at one of the driver's own _verified_ mobile money or bank accounts (never a card) with `isAutomatic`, `minimumThreshold`, `payoutFrequency`; no scheduler reads `isAutomatic` or `payoutFrequency` yet. The first becomes primary (partial unique index per driver), and removing the primary promotes the newest remaining. Payout requests live in `payouts` (see wallet-payments); the old `payoutHistory` table is unused.
- **Permissions:** own records need only `authenticate`; the controllers only ever load the caller's rows (404 for anyone else's). Staff payment-method routes use `users`; staff payout-method routes (`/admin/payout-methods`) use the `payouts` module. Both `/admin/payment-methods` and `/admin/payout-methods` are registered **before** `adminUserRouter`, whose `/admin/:userId` would otherwise swallow them.
