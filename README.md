# Tavelya

A world of finds. One destination. Ebooks, audiobooks and courses, plus an admin panel and an affiliate platform. Static pages that talk to Supabase.

## Files
| File | What it is |
|---|---|
| `index.html` | The store, including its own full-page Sign in / Create account / Reset password screen (opens when you tap Sign in) |
| `admin.html` | Admin panel (needs an admin account) |
| `affiliate.html` | Affiliate landing page, sign in / apply, dashboard, marketplace, payouts, messages, profile |
| `config.js` | Not required. The Supabase URL and publishable key are built into each page |
| `schema.sql` | Database tables, security rules and signup trigger. Run once in Supabase |
| `terms.html`, `privacy.html`, `refund.html`, `cookies.html`, `affiliate-terms.html`, `about.html`, `faq.html`, `404.html` | Info and policy pages |
| `assets/` | Logos and favicon |
| `supabase/functions/marketing-upload/` | Edge Function for marketing image uploads (see `MARKETING-PIPELINE.md`) |
| `vercel.json` | Points `/api/marketing/upload` at that function |
| `.env.example` | Names of the secrets the function needs (placeholders only) |

## Set up (in this order)
1. **Supabase > SQL Editor > New query**: paste all of `schema.sql` and run it.
2. **Supabase > Authentication > URL Configuration**: set Site URL to your live address (for example `https://yourusername.github.io/tavelya/`) and add it to Redirect URLs.
3. **Upload every file to the GitHub repo root** (keep `assets/`), then Settings > Pages > Deploy from branch > `main` / root.
4. **Create your admin account**: open `affiliate.html`, apply with your own email, confirm the email if asked. Then in the SQL Editor run the last (commented) line of `schema.sql` with your email, to set `type='admin'`. Now `admin.html` will let you in.
5. In the admin, add departments, products and banners. The store updates from them.

Email confirmation: Supabase's built-in email sender is limited to a few emails per hour. For launch, set up a custom SMTP sender (Authentication > Emails), or turn off "Confirm email" while testing.

## Payments, Plus plan and reading (set up in the admin)
1. **Run the whole `schema.sql` again** in the Supabase SQL Editor. It is safe to repeat and now also creates the Plus plan, reading progress and the two storage buckets (`covers` public, `books` private).
2. **Admin > Payments**: paste your ONE Paystack payment link. Every product and the Plus plan use it. Set the currency symbol (for example the naira sign) shown across the store. Customers are told the exact amount to pay and what to write in the note, then enter their Paystack reference.
3. **Admin > Orders**: check the payment in your Paystack dashboard, then **Mark paid**. Marking a Plus order paid starts or extends the customer's plan automatically.
4. **Admin > Products**: title, subtitle, author, price (0 = free to read), cover picture (cropped to 600 x 800), the book PDF and audiobook file to read on the site, "Include in Plus", and a print edition only when "This book has a print edition" is ticked.
5. **Plus plan** (Admin > Payments): price, length in days, and how many days before the end customers see a warning. Admin > Subscriptions lists subscribers, adds time or ends a plan.
6. **Reading**: free books and Plus books (with an active plan) and purchased books open in the on-site reader (PDF) or audio player. The last page or minute is saved and reopened. Purchased books can also be downloaded. Access is enforced by the database, not just the page.
7. **Colors**: Admin > Settings > "Use my own colors" sets the header, button and page background colors for the store.
Notes: expiry warnings appear on the site (bar and My library). Emailed reminders and automatic Paystack confirmation need an Edge Function and an email service, which are not set up. Supabase's free plan limits each uploaded file to 50 MB.

## Affiliate commissions (reviewed by hand)
1. Run the whole `schema.sql` again (safe to repeat). It adds commission fields to orders and a private function for affiliates.
2. A customer who arrives through an affiliate link (`?ref=CODE`, remembered for 30 days in that browser) places an order that carries the affiliate code.
3. **Admin > Orders** shows which affiliate each order came from. Mark the order paid first.
4. **Admin > Commissions** lists every referred sale with the affiliate, the rate (the affiliate's own rate if set, otherwise the department rate, otherwise the Plus plan rate) and the commission. Press **Approve** once you are sure the payment is real. It then appears on that affiliate's dashboard (Confirmed sales, Earnings, chart). Later press **Mark paid out** after you pay them; it moves to their Paid out total. **Reject** removes a sale (for example a refund or a self-purchase).
5. Affiliates see only their own sales, with no customer details. Their own purchases are never counted.

## Marketing images (for Instagram / YouTube posts)
**Admin > Marketing images** uploads a JPEG, PNG or WebP (up to 10 MB) to the public `marketing-assets` bucket and gives back a public link. It goes through the Supabase Edge Function `marketing-upload` and the Make.com scenario "Tavelya Marketing - Receive Creative Image". Nothing is posted to social media. Setup, secrets, API and tests: see `MARKETING-PIPELINE.md`.

## How the pages are linked
- **Admin > store**: products, departments, banners and the store color are saved to the `site_data` table. The store reads them (first visit reloads once to apply changes).
- **Affiliate signups**: create a `pending` profile. The admin approves or rejects it in Accounts. Only approved affiliates can enter the dashboard.
- **Commission rates**: set per department in the admin and shown in the affiliate marketplace (a custom rate on an account overrides them).
- **Reviews**: signed-in customers post from a product page. The admin can hide or delete them. Affiliates read published reviews in the marketplace.
- **Messages**: sent from the admin, shown in the affiliate Messages tab.
- **Security**: all rules are in `schema.sql` (Row Level Security). Nobody can sign up as admin. Never put the secret / service_role key in this repository.

## Not built yet (next jobs)
- **Automatic payment confirmation.** Payments are confirmed by the admin by hand (Orders > Mark paid). To confirm automatically, add Stripe or Paystack webhooks (a Supabase Edge Function) that set the order to paid.
- **Click counts** for affiliate links are not tracked. Commission calculation is automatic but approval is manual.
- Translations of product text in French and Spanish.
- Store announcement bar and store name (saved in admin Settings but not shown yet).
- Emailed reminders for expiring Plus plans, and automatic payment confirmation with Paystack webhooks.
- Deleting accounts permanently (the admin marks them rejected).

## Before launch
- Have a lawyer review the policy pages. The refund terms and commission rates are defaults.
- Add a support contact channel; none is published.
- If the Supabase library version in the pages fails to load, update the version in the `<script src=...supabase-js@...>` tag.
