# Parked features

Things we decided to leave out for now, so they aren't forgotten. When one is picked up again, move its entry into a plan and delete it here.

| Feature                  | Parked on  | State               |
| ------------------------ | ---------- | ------------------- |
| Waiting charges          | 2026-12-25 | Built, switched off |
| SOS alerts               | 2026-12-26 | Built, switched off |
| Payment method checks    | 2026-12-27 | Built, switched off |
| Phone prompt on Paystack | 2026-12-25 | Hubtel only         |
| Refunds to mobile money  | 2026-12-26 | Not built           |
| Reselling a freed seat   | 2026-12-26 | Not built           |
| Choosing between roads   | 2026-12-26 | Not built           |
| Leaving the planned road | 2026-12-26 | Not built           |

## Waiting charges

Charging the rider for the minutes a driver waits at the pickup past a grace period.

- **Now:** the wait is still counted and stored (`waitMinutes`), but `waitCharge` is always 0 and nothing is debited.
- **To turn on:** set `WAIT_CHARGES_ENABLED` to `true` in `src/config/features.ts`. The rates are the `fares.waitGraceMinutes` and `fares.waitPerMinuteRate` settings, and the skipped "wait billing" tests in `tests/tripsBoarding.test.ts` run again by themselves. Update `MOBILE_INTEGRATION_GUIDE.md` and `src/docs/trip.docs.ts`.
- **To decide first:** the charge comes out of the rider's spare wallet balance, and anything it can't cover is waived. Someone who paid for the trip by mobile money and has an empty wallet would never pay it. Should it be recorded as owed and collected later?

## SOS alerts

A rider or driver holding a button to alert our safety team, and the team's desk for answering.

- **Now:** the server has no SOS routes (404), the apps have no SOS button, banner or screen, and the admin site has no Safety page. The code, the `sosIncidents` table and past alerts are kept. Emergency contacts and calling 112 still work.
- **Kept on purpose:** the `sos` permission still exists, because saved roles hold it, and so do the `sos.*` notification types, because old notifications use them.
- **To turn on:** search each repo for "SOS is off" and uncomment what it marks, put back the wording around it (help, reports, emergency contact docs), and change `describe.skip` back in `tests/sosIncidents.test.ts`, `tests/pushSafety.test.ts` and `tests/email.test.ts`. Release the server and the admin site before the apps, or an alert would go nowhere.

## Payment method checks

Staff verifying a mobile money number or bank account before money can be sent to it, or Hubtel confirming that it's registered to the person's own name.

- **Now:** every payment method is verified as it's saved. The ones that were waiting were verified by a migration; the ones staff had rejected stay rejected until they're removed and saved again.
- **What that allows:** someone who gets into an account can add their own number and withdraw to it, up to the automatic limit per day. On Hubtel, someone can also save a stranger's number and have payment requests sent to it. Hubtel's go-live checklist asks for this not to be possible, so settle it before switching to Hubtel.
- **To turn on:** search the server and the admin site for "Payment method checks are off" and uncomment what it marks. In `paymentMethodModel.createMethod`, save methods as `pending` again. Put back the wording in `src/docs`, `MOBILE_INTEGRATION_GUIDE.md` and `.claude/rules/payment-methods.md`, change `it.skip`/`describe.skip` back in `tests/paymentMethods.test.ts`, `tests/gatewayAccounts.test.ts` and `tests/email.test.ts`, and correct the tests that expect new methods to work at once.
- **A middle way:** switch on only Hubtel's name check, so accounts in someone else's name wait and the rest work at once.

## Phone prompt on Paystack

Charging the rider's mobile money number directly, so they only approve a prompt, instead of opening Paystack's page.

- **Now:** the server does this on Hubtel (`method: "prompt"`). On Paystack, paying by mobile money opens its page.
- **Needs:** Paystack's Charge API enabled and tested for each network (MTN, Telecel, AirtelTigo), including any that text the rider a code. It fits in as `prompt` in its `options` and `startPayment`; settling and confirming stay the same.
- **Careful:** a prompt whose start timed out may still reach the phone, so its payment must stay `pending`, never `failed`.

## Refunds to mobile money

Sending a rider's money back to the phone it came from, instead of to their wallet. Hubtel can do this in full within 45 days.

- **Now:** a refund goes to the wallet, and the rider can withdraw it.

## Reselling a freed seat

Selling a rider's seat again after they get off before the driver's last stop.

- **Now:** a seat is taken for the whole run, even by a rider who only travels part of it.
- **Needs:** counting seats per stretch of road instead of per run (`tripModel.seatsTaken`, and the re-count under the commute lock when accepting). Trips already store where along the road each rider gets on and off.

## Choosing between roads

Letting a driver pick which of Google's roads they take when they create a commute.

- **Now:** the commute follows Google's first choice. Riders on another road the driver really uses aren't matched.
- **Needs:** asking Directions for alternatives and saving the chosen line. The background refresh (`refreshCommuteRoutes`) must then keep the driver's choice.

## Leaving the planned road

Telling riders when a driver goes off the planned road.

- **Now:** the map shows the planned road only.
- **Needs:** the driver's app sending its location during the run, and a rule for how far off is too far, since traffic detours are normal.
