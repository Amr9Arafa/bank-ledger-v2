// "Possible duplicate" rules for the AI Inbox approval screen. Pure: the ledger loads the
// candidates (active records and other pending entries), this decides which ones to show.
//
// A candidate is shown when either:
//   - it has the same account, direction and amount, dated within WINDOW_DAYS; or
//   - its notes or reference share a bank reference with the entry, on ANY account
//     (the same receipt entered on the wrong account is still a duplicate).
// Strength:
//   - "likely": same bank reference, or same account/direction/amount nearby AND the same
//     party. Approving needs a second, explicit "Approve anyway".
//   - "nearby": same amount nearby but a different party (often a genuine second payment).
//     Shown for information only; one click approves.
import { normalizeName } from "./extraction.ts";
import { toMinor } from "./money.ts";
import { sameName } from "./statements/match.ts";

export const WINDOW_DAYS = 3;

export type Direction = "in" | "out";

// The entry as the reviewer is about to approve it. Unknown fields are null.
export type DuplicateProbe = {
  bankAccountId: string | null;
  direction: Direction | null;
  amountMinor: number | null;
  date: string | null; // YYYY-MM-DD
  partyName: string | null;
  notes: string | null;
  reference: string | null;
  chequeNumber: string | null;
};

export type DuplicateCandidate = {
  // "record": an active ledger row (movement, or an issued/cleared cheque).
  // "pending": another entry still waiting in the inbox.
  kind: "record" | "pending";
  id: string;
  bankAccountId: string | null;
  direction: Direction | null;
  amountMinor: number | null;
  date: string | null;
  partyName: string | null;
  notes: string | null;
  reference: string | null;
  chequeNumber: string | null;
  // Where it came from: typed in a form, the AI inbox (web/telegram), or a statement line.
  source: "form" | "web" | "telegram" | "statement";
};

export type PossibleDuplicate = DuplicateCandidate & {
  strength: "likely" | "nearby";
  sameReference: boolean;
  sameParty: boolean;
};

// Bank references in free text: tokens of 10+ letters and digits containing at least one
// of each, e.g. "078FTNU263544050", "FT26330CGGK9". Digits-only tokens are left out: they
// are usually account numbers, which repeat on every payment to the same beneficiary.
export function bankRefs(...texts: (string | null | undefined)[]): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const token of (text ?? "").match(/[A-Za-z0-9]{10,}/g) ?? []) {
      if (/[A-Za-z]/.test(token) && /[0-9]/.test(token)) found.add(token.toUpperCase());
    }
  }
  return [...found];
}

const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;

function withinWindow(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return Math.abs(dayNumber(a) - dayNumber(b)) <= WINDOW_DAYS;
}

function sameParty(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return sameName(normalizeName(a), normalizeName(b));
}

export function classifyDuplicates(probe: DuplicateProbe, candidates: DuplicateCandidate[]): PossibleDuplicate[] {
  const probeRefs = new Set(bankRefs(probe.notes, probe.reference));
  const result: PossibleDuplicate[] = [];
  for (const c of candidates) {
    // The same cheque number on the same account: the ledger refuses it with its own clearer
    // error ("number already used"), so it is not shown as a duplicate.
    if (c.kind === "record" && probe.chequeNumber !== null && c.chequeNumber === probe.chequeNumber && c.bankAccountId === probe.bankAccountId) continue;
    const refs = bankRefs(c.notes, c.reference);
    const sharesRef = refs.some((r) => probeRefs.has(r));
    const nearby =
      probe.bankAccountId !== null &&
      c.bankAccountId === probe.bankAccountId &&
      probe.direction !== null &&
      c.direction === probe.direction &&
      probe.amountMinor !== null &&
      c.amountMinor === probe.amountMinor &&
      withinWindow(probe.date, c.date);
    if (!sharesRef && !nearby) continue;
    // Two cheques with different numbers are two cheques, whoever the payee is; the same
    // number on the same account is refused by the database anyway.
    const differentCheques = probe.chequeNumber !== null && c.chequeNumber !== null && probe.chequeNumber !== c.chequeNumber;
    const party = nearby && !differentCheques && sameParty(probe.partyName, c.partyName);
    result.push({ ...c, strength: sharesRef || party ? "likely" : "nearby", sameReference: sharesRef, sameParty: party });
  }
  // Likely ones first, then by date.
  return result.sort((a, b) => (a.strength === b.strength ? (a.date ?? "").localeCompare(b.date ?? "") : a.strength === "likely" ? -1 : 1));
}

// The review form's values (same field names as the manual forms) as a probe, so the page
// can show possible duplicates before anyone presses Approve.
export function probeFromForm(type: "transaction" | "cheque", v: Record<string, string>): DuplicateProbe {
  const amount = v.amountMinor ? toMinor(v.amountMinor) : null;
  const text = (name: string) => v[name]?.trim() || null;
  return {
    bankAccountId: text("bankAccountId"),
    direction: type === "cheque" ? "out" : v.type === "transfer_in" ? "in" : v.type === "transfer_out" ? "out" : null,
    amountMinor: amount?.ok ? amount.minor : null,
    date: text("transactionDate"),
    partyName: text("partyName"),
    notes: text("notes"),
    reference: text("reference"),
    chequeNumber: type === "cheque" ? text("chequeNumber") : null,
  };
}
