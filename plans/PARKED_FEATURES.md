# Parked features

Things we decided to leave out for now, so they aren't forgotten. When one is picked up again, move its entry into a plan and delete it here.

| Feature                      | Parked on  | State                                  |
| ---------------------------- | ---------- | -------------------------------------- |
| Waiting charges              | 2026-12-25 | Built, switched off                    |
| Mobile money prompt on phone | 2026-12-25 | Not built                              |
| Rider withdrawals            | 2026-12-25 | Not built: the next payments phase     |
| Driver payout approval       | 2026-12-25 | Half built: requests can't be paid yet |

## Waiting charges

Charging the rider for the minutes a driver waits at the pickup past a grace period.

- **Now:** the wait is still counted and stored (`waitMinutes`), but `waitCharge` is always 0 and nothing is debited.
- **To turn on:** set `WAIT_CHARGES_ENABLED` to `true` in `src/config/features.ts`. The rates are the `fares.waitGraceMinutes` and `fares.waitPerMinuteRate` settings, and the skipped "wait billing" tests in `tests/tripsBoarding.test.ts` run again by themselves. Update `MOBILE_INTEGRATION_GUIDE.md` and `src/docs/trip.docs.ts`.
- **To decide first:** the charge comes out of the rider's spare wallet balance, and anything it can't cover is waived. Someone who paid for the trip by mobile money and has an empty wallet would never pay it. Should it be recorded as owed and collected later?

## Mobile money prompt on phone

Charging the rider's mobile money number directly, so they only approve a prompt, instead of opening Paystack's page.

- **Now:** paying by mobile money opens Paystack's page (`POST /trip-payments` returns its address).
- **Needs:** Paystack's Charge API enabled and tested for each network (MTN, Telecel, AirtelTigo), including any that text the rider a code. It fits in as another method on `PaymentProvider`; settling and confirming stay the same.
- **Careful:** a prompt whose start timed out may still reach the phone, so its payment must stay `pending`, never `failed`.

## Rider withdrawals

Letting riders move wallet money, refunds included, to their mobile money or bank account.

- **Now:** refunds land in the wallet and can be spent on trips. Only drivers can request a payout.

## Driver payout approval

- **Now:** a payout request takes the money out of the driver's balance and waits as `pending`. Staff can see the queue but not approve, reject or mark a payout as paid, and nothing is sent through Paystack. The driver can cancel.
- **Needs:** the admin actions, then sending approved payouts through Paystack transfers.
