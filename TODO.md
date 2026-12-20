# TODO

## Platform Fee Migration (biannual/annual subs) — COMPLETED
All 8 subscriptions migrated. Old subs cancelled, new subs created with correct pricing.

Last 2 fixed (2026-04-04):
- `76428a9a` (Habiba Kochi) — was $22.97/mo, now sub_1TIcrt... at $259.84/yr. Fixed overcredited paid_months (73→62).
- `f203fa9d` (Noor Jabbar) — was $43.57/mo, now sub_1TIctA... at $507.01/yr. Fixed overcredited paid_months (73→62). Set Jan-Jan billing cycle (trial until Jan 2027).

---

## Open as of 2026-12-09 (after the duplicate-subscription cleanup)

Shipped that day: Terminal complete-enrollment fulfils a charge exactly once and replaces an existing
subscription instead of adding a second; a replaced card follows to every subscription on the customer
(a payer's relatives); invoice.paid settles the pre-created ACH row instead of inserting a twin; a dying
stale subscription can no longer unlink a membership. Data fixed: Torab Torabi (3 subs → 1, 96 → 72 months),
Ahmad Wali Faqirzada (duplicate sub cancelled), Farhad + Marwa Faqirzada ($133.08 past dues collected),
Sharif Sayed (relinked), two stale ACH rows removed.

### For Mohib
- [x] **Ahmad Wali Faqirzada overpaid $87.14** (two months, from the duplicate subscription). Applied as
      credit 2026-12-09: his subscription's next charge moved from 2026-12-23 to 2027-02-23, matching the
      ledger. Mohib should tell him his next two months are covered; refund instead only if he asks.
- [x] **Sharif Sayed**: Mohib confirmed 2026-12-10 the tapped Visa 1554 is Samir's, who pays for the family.
      Payer stays set to Samir. Do NOT use Remove Payer on him: it cancels his live subscription.
- [x] **Khushdell family**: Mohib confirmed 2026-12-10 the cash rows were real 2026 dues and the reader
      payments were 2027, with the next charge due December 2027. All three subscriptions and ledger due
      dates set to 2027-12-01 (billing day 1). Duplicate Mohammad Khushdell record (monthly, pending) deleted.
- [ ] Mahbooba Arghandiwal (29 days) and Muhammad Khan (14 days) paid late once, so Stripe now charges that
      much after the ledger's due date every cycle. They show as overdue in the Monday digest until it charges.
- [ ] **Abdul Torabi's dues were never collected.** Torab was charged once on 2026-11-20 ($507.01, his own
      year). The "$1,500" Mohib saw was that one tap recorded three times (the reader bug, rows removed
      2026-12-09). Abdul (Single, sponsored by Torab) owes two years = $480; Mohib to collect from Torab.

### Sponsorship (Mohib's Dec 2026 spec)
- [x] 2026-12-20, first part of round one:
      - A sponsor who saves a card through ANY of their links starts auto-pay for every member still
        waiting on them. The card page lists each member, the amount and the date before the card is saved.
        (`src/lib/billing/sponsored-autopay.ts`; lock in `autopay-claim.ts` so two saves cannot double-charge.)
      - Member page: "Start Auto-Pay on Sponsor's Card" when the sponsor already has a card but the member
        never got a subscription (Abdul Torabi is in this state; pressing it charges one year, not the two owed).
      - A sponsor can sign the agreement on the member's behalf: button on the sponsor's portal, emailed
        automatically when a payer is assigned to a member with no email, "Send to Sponsor" on the member
        page. The signed record (`agreements.signed_by_member_id`) and the PDF say who signed for whom.
      - Failed-payment email for a sponsored member goes to the sponsor.
- [x] 2026-12-20, rest of round one:
      - Portal "Sponsored" tab: everyone the member pays for (paid through, next charge and amount),
        requests waiting on the masjid, "Review and pay" for a member whose payment is not set up, and the
        sign-on-their-behalf button. "Sponsor a member" form sends a request; nothing is charged and no member
        is created until an admin approves. (`src/lib/sponsorship/portal.ts`, `request-rules.ts`)
      - Pending: "Sponsored" type. The review sheet has dues paid through, months already paid and waive
        enrollment fee, and an "On approval" box computed by the same function the approval runs
        (`src/lib/sponsorship/approval-plan.ts`), so what the admin reads is what happens.
      - Approve (`src/lib/sponsorship/approve-request.ts`) creates the member with the sponsor as payer, then:
        sponsor has a card and only regular dues are owed → subscription on that card (first charge the day
        after paid-through, or right away); enrollment fee or past dues owed, or no card → the sponsor is
        emailed a payment link with the total and nothing is charged until they use it.
      - Login rule (Mohib's point 3): an email of their own that no member has → portal invite and they sign
        their own agreement. No email, or one already on a member → no login, the sponsor signs for them.
      - Stored on `returning_applications` (kind `sponsored`, sponsor_member_id, payer_relationship,
        date_of_birth, sponsor_note, paid_through); `members.date_of_birth` is new and only filled for these.
- [ ] Round two: "Request more information" on a sponsor request, Enroll tab "who is paying", member takes
      over, sponsor stops paying, text invites, Manage / Invite-to-own-login buttons on the Sponsored tab.
- [ ] A sponsor request for someone behind on dues: approval emails a link that collects the back months at
      the monthly rate and starts a new period from the day it is paid (the existing past-dues rule), so that
      member is no longer on Jan 1. Fix the date afterwards with Set Paid Through, or approve with a
      paid-through date of Dec 31 to waive the gap.
- [ ] The admin button "Start Auto-Pay on Sponsor's Card" still does not collect past dues and skips a member
      whose enrollment fee is unpaid (those go through a payment link; the sponsor now has "Review and pay"
      on their Sponsored tab for it).
- [ ] No email goes to the sponsor when a request is deleted; their Sponsored tab shows "Not approved" for 30
      days. No email goes to the admin when a request arrives; it shows in Pending.
- [ ] Farsi wording for the sponsor screens and emails was written by Claude, not checked by a Farsi reader.
- [ ] English agreement PDF: the stamped signature and date sit one row above the printed "Member
      Signature" and "Date" lines (has always been this way; fix when Mohib's revised PDFs arrive).

### Code, not urgent
- [ ] Terminal on a sponsored member puts the subscription on the member's own customer and leaves
      `payer_member_id` set. Decide: put it on the payer's customer, or clear the payer.
- [ ] `settlePayment` reads `paid_months` then writes it back. Two payments for one membership settling
      within ~200ms of each other can drop a month (past-due recovery pays invoices back-to-back).
      Not seen in the data. Fix = compare-and-set on the membership update, or an RPC.
- [x] Reader payments: the new subscription's first charge is the later of the ledger's next due date and a
      full period from today (was always today + period). Shipped 2026-12-10, `planReaderSubscriptionStart`.
- [ ] A subscription created on the 29th-31st bills on that day in Stripe while the ledger's billing day
      stops at the 28th (column check), so five members show overdue for 2-3 days each cycle. Digest noise only.
- [ ] `npm audit`: dev-only highs left (ws, vite, zod) have non-major fixes via `npm audit fix`.
      Never `--omit=dev`. Marwa Faqirzada's ledger runs one month ahead of Stripe (import-era, cosmetic).

---

## Open as of 2026-11-09 (parked — nothing in flight)

### Money (Khizer's, not Mohib's)
- [x] **$959.02 from Muhajireen: closed 2026-12-20, called even (Khizer's decision after Mohib
settled it with the masjid). Do not raise it again.** Was:  Three refunds were paid out of the Amanah Logic Stripe
      balance without reversing the transfer to the masjid, so the masjid kept the original payment:
      Mohammad Kochi dupe charge, $260 + $247.01 (Mar 2026, ch_3T7gaC05kFZ1PDWv0ZqRmQUZ);
      ACH "Subscription creation" $427.01 (2026-04-06, py_3TIupc05kFZ1PDWv0NOGW2ZT);
      $25 partial refund on a Qur'anic study charge (Sep 2025).
      Options: Stripe transfer reversal / connected-account debit, or Mohib Zelles it.
- [x] 2026-12-20: Refund button on the payment panel (Payments page and member page). Always reverses the
      transfer and returns the platform fee, records the refund on the payment, can take months back.
      Cash / check / Zelle are recorded only. (`src/lib/billing/refund-payment.ts`, `refund-plan.ts`)
      Not exercised with a real refund yet. 314 older Stripe payments have no Stripe id and cannot be
      refunded from the app. Refunds made in the Stripe dashboard still do not reach the ledger on their own
      (no `charge.refunded` webhook); pressing Refund on that payment records them without paying twice.
- [ ] Ledger has zero `refunded` payments; none of the 10 Stripe refunds exist in the DB.
- [ ] Stripe side fees nobody passes through: ~$60/mo (Billing usage, Connect volume/payout/active).
      Cash members (a third of dues volume) pay $0 platform fee. Economics, not a bug.

### Mohib's site list — remaining
- [ ] Revised agreement PDFs (English + Dari, "Revised November 2026"): WAITING ON MOHIB to send.
      He uploads them himself in Settings → agreements; no code. Open question for his board:
      do existing (~96) members re-sign the new terms, or new signers only.
- [ ] Unified Sign In page (member + admin, route by role). Do it WITHOUT his org dropdown.
      Half-day to a day. Members hitting /dashboard today get an error page, not data — ugly, not a leak.
      Low priority: the Sign In button already works.
- [ ] SKIPPED by Khizer (2026-11-09): agreement text on /join, checkbox-as-signature, Continue
      gating on checkbox, one-email onboarding. Revisit only if the paid-but-never-signed gap hurts.
- [ ] Demo org with fake data for showing other masajid (asked weeks ago; more relevant now that
      /request-demo is live). ~1 day. Only worth it if Amanah is meant to grow past one customer.
- [ ] Confirm support@amanahlogic.com is actually read — /request-demo emails land there unless
      `DEMO_REQUEST_TO` is set in Vercel (comma-separated). Rows also persist in `demo_requests`.
- [ ] Mohib's 20 existing sponsorships still need `payer_relationship` set (his call, college kids only).

### Shipped 2026-11-09 (for context)
- Public site revamp f5c259f: homepage org picker, /join short URL, /request-demo + `demo_requests`
  table, shared SiteNav/SiteFooter, plots removed, dupe login link removed.
- Auto-lapse ON, lapseDays 7→180 (revised bylaws: suspension at 6 months unpaid). Set via SQL on
  `organization_settings.billing_config`; no settings UI. First to lapse: Naazi Karim, Feroz Muntazir.
- QR code for amanahlogic.com/join generated (scratchpad, temporary) — regenerate with
  `npx -y qrcode -t png -w 1200 -o join-qr.png https://www.amanahlogic.com/join` if needed.

---

## Pending
- [ ] Send email to member when pausing/resuming their subscription
- [ ] Track reminder count in memberships table (payments.ts:697)
- [ ] Calculate MRR from active memberships (payments.ts:823)
- [ ] Portal payments page (/portal/payments): Add CSV export for payment history
- [ ] Portal payments page (/portal/payments): Download/view receipts instead of print
- [ ] Create/consider a payment reminder email for manual paying members on onboarding payments page (/payments?tab=onboarding)
