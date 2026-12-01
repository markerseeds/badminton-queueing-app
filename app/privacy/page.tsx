import type { Metadata } from "next";
import { LegalPage, LegalSection, OwnerValue } from "../components/LegalPage";
import { LEGAL } from "../lib/legal";

export const metadata: Metadata = {
  title: "Privacy Policy · Badminton Queue",
};

// Not legal advice: written for Paddle's site review and published with the
// owner's details (lib/legal.ts) on 2026-12-01. It describes what the code
// actually stores and sends — keep it that way: a privacy policy that has
// drifted from the schema is worse than a short one. Re-checked after the
// payments hardening (2026-11-30): Paddle's notifications are stored without
// card details or addresses (paddle_payload_for_storage), and Sentry is sent
// identifiers, never payloads or email addresses.
export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy">
      <LegalSection title="Who is responsible">
        <p>
          <OwnerValue>{LEGAL.sellerName}</OwnerValue> is responsible for the personal
          data Badminton Queue handles. Questions and requests:{" "}
          <OwnerValue>{LEGAL.contactEmail}</OwnerValue>.
        </p>
      </LegalSection>

      <LegalSection title="What we store">
        <ul className="list-disc pl-5">
          <li>
            <b>Rooms</b>: the room’s code, its optional name, the court count,
            and the players an organiser adds, each as a name and a skill level
            with a count of games played. Anyone with a room’s link can see it.
          </li>
          <li>
            <b>Accounts</b>: creating a room creates an anonymous account, which
            your browser stays signed in to, and the rooms you create belong to
            it. If you sign in with Google, we receive your email address, your
            Google account identifier, and the name and profile picture on your
            Google profile. We use your email address to show which account
            you’re signed in to and, if you buy Pro, to tell Paddle who is
            buying; we don’t use your name or picture. If signing in moves your rooms from this browser’s
            anonymous account to your Google account, we keep a record of that
            move.
          </li>
          <li>
            <b>Purchases</b>: if you buy Pro, we keep a record of the
            transaction (Paddle’s transaction and customer ids, the price, the
            amount, tax and currency, its status and dates, and any refund or
            chargeback), which plan your account is on, and the payment
            notifications Paddle sends us about it. Those notifications include
            some card details, such as the card type and its last four digits;
            we remove them, along with any address, before anything is stored.
            We never store your card details.
          </li>
        </ul>
        <p>
          We don’t use advertising or analytics trackers. The only things this
          site keeps in your browser are your sign-in session and, briefly
          during sign-in, a note of where to return you.
        </p>
      </LegalSection>

      <LegalSection title="Who processes it for us">
        <ul className="list-disc pl-5">
          <li>
            <b>Supabase</b> hosts the database and sign-in, and runs our payment
            functions.
          </li>
          <li>
            <b>Vercel</b> hosts the website.
          </li>
          <li>
            <b>Paddle</b> processes payments as the merchant of record and
            receives what checkout needs, such as your email, country and
            payment details, under its own privacy policy. The checkout and
            price display are loaded from Paddle.
          </li>
          <li>
            <b>Sentry</b> receives error reports and warnings from our payment
            functions. We send it identifiers, such as those of a transaction,
            a payment event or an account, rather than the payment
            notifications themselves or anyone’s email address.
          </li>
          <li>
            <b>Google</b>, if you choose to sign in with it.
          </li>
        </ul>
      </LegalSection>

      <LegalSection title="How long we keep it">
        <p>
          Rooms and players stay until their owner deletes them. Purchase
          records, and the payment notifications behind them, are kept even if
          you delete your account, because they are what a refund, a chargeback
          or a tax question is answered from.
        </p>
      </LegalSection>

      <LegalSection title="Your rights">
        <p>
          You can ask us for a copy of your data, to correct it, or to delete
          your account, by writing to{" "}
          <OwnerValue>{LEGAL.contactEmail}</OwnerValue>. Depending on where you
          live, you may also have the right to complain to your data protection
          authority.
        </p>
      </LegalSection>
    </LegalPage>
  );
}
