// AI Inbox entries: what the model read, waiting for review. A pending entry touches no
// balance; approving one creates the real movement or cheque in the same DB transaction.
import { and, count, desc, eq, ilike, inArray, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { addDays } from "../../lib/cheques.ts";
import { todayInCairo } from "../../lib/dates.ts";
import {
  bankRefs,
  classifyDuplicates,
  type DuplicateCandidate,
  type DuplicateProbe,
  type PossibleDuplicate,
  WINDOW_DAYS,
} from "../../lib/duplicates.ts";
import type { Extraction, ExtractionWarning } from "../../lib/extraction.ts";
import { toMinor } from "../../lib/money.ts";
import type { ChequeInput, MovementInput } from "../../lib/validation.ts";
import { db, type Executor } from "../db/client.ts";
import { CREDIT_TYPES, DEBIT_TYPES, pendingEntries, transactions, users } from "../db/schema.ts";
import { createCheque } from "./cheques.ts";
import { createMovement } from "./transactions.ts";
import { LedgerError, type LedgerUser } from "./types.ts";

export type NewPendingEntry = {
  // Chosen by the caller, so the photo's storage path can use it before the row exists.
  id: string;
  type: "transaction" | "cheque";
  source: "web" | "telegram";
  rawText: string | null;
  imagePath: string | null;
  extracted: unknown;
  warnings: unknown[];
  // Telegram: "<chat_id>:<message_id>" (message ids are only unique within a chat).
  externalMessageId?: string;
};

export async function createPendingEntry(
  user: LedgerUser,
  entry: NewPendingEntry,
  database: Executor = db,
) {
  const [row] = await database
    .insert(pendingEntries)
    .values({
      id: entry.id,
      organizationId: user.organizationId,
      type: entry.type,
      source: entry.source,
      rawText: entry.rawText,
      imageUrl: entry.imagePath,
      extracted: entry.extracted,
      warnings: entry.warnings,
      externalMessageId: entry.externalMessageId,
      createdBy: user.id,
    })
    .returning();
  return row;
}

// Whether a Telegram message already became an entry (Telegram may deliver it again).
export async function pendingEntryExists(
  organizationId: string,
  externalMessageId: string,
  database: Executor = db,
) {
  const [row] = await database
    .select({ id: pendingEntries.id })
    .from(pendingEntries)
    .where(
      and(
        eq(pendingEntries.organizationId, organizationId),
        eq(pendingEntries.externalMessageId, externalMessageId),
      ),
    );
  return Boolean(row);
}

export type PendingEntryStatus = "pending" | "approved" | "rejected";

const reviewer = alias(users, "reviewer");

// Newest first, so a just-sent entry appears right under the input form.
// Reviewed: the latest 50.
export async function listPendingEntries(
  organizationId: string,
  status: PendingEntryStatus,
  database: Executor = db,
) {
  const rows = await database
    .select({
      id: pendingEntries.id,
      type: pendingEntries.type,
      source: pendingEntries.source,
      rawText: pendingEntries.rawText,
      imagePath: pendingEntries.imageUrl,
      extracted: pendingEntries.extracted,
      warnings: pendingEntries.warnings,
      createdAt: pendingEntries.createdAt,
      createdByName: users.name,
      reviewedAt: pendingEntries.reviewedAt,
      reviewedByName: reviewer.name,
      resultingRecordId: pendingEntries.resultingRecordId,
      // What was actually saved, which may differ from what the model read.
      resultAccountId: transactions.bankAccountId,
      resultAmountMinor: transactions.amountMinor,
      resultPartyName: transactions.partyName,
      resultDate: transactions.transactionDate,
    })
    .from(pendingEntries)
    .innerJoin(users, eq(users.id, pendingEntries.createdBy))
    .leftJoin(reviewer, eq(reviewer.id, pendingEntries.reviewedBy))
    .leftJoin(transactions, eq(transactions.id, pendingEntries.resultingRecordId))
    .where(
      and(eq(pendingEntries.organizationId, organizationId), eq(pendingEntries.status, status)),
    )
    .orderBy(
      status === "pending" ? desc(pendingEntries.createdAt) : desc(pendingEntries.reviewedAt),
    )
    .limit(status === "pending" ? 200 : 50);

  // jsonb columns come back untyped; their shape is fixed by the extraction service.
  return rows.map((r) => ({
    ...r,
    extracted: r.extracted as Extraction,
    warnings: r.warnings as ExtractionWarning[],
  }));
}

export type PendingEntryRow = Awaited<ReturnType<typeof listPendingEntries>>[number];

export async function countPendingEntries(organizationId: string, database: Executor = db) {
  const [row] = await database
    .select({ n: count() })
    .from(pendingEntries)
    .where(
      and(eq(pendingEntries.organizationId, organizationId), eq(pendingEntries.status, "pending")),
    );
  return row.n;
}

// Locks the entry until the transaction ends: two people approving at once cannot both
// create a record. The second waits, then sees it is no longer pending.
async function lockPendingEntry(tx: Executor, user: LedgerUser, entryId: string) {
  const [entry] = await tx
    .select()
    .from(pendingEntries)
    .where(
      and(eq(pendingEntries.id, entryId), eq(pendingEntries.organizationId, user.organizationId)),
    )
    .for("update");
  if (!entry) throw new LedgerError("entryNotFound");
  if (entry.status !== "pending") throw new LedgerError("entryNotPending");
  return entry;
}

// The reviewed values, already validated by the same schemas as the manual forms.
export type ApprovalInput =
  | { type: "transaction"; movement: MovementInput }
  | { type: "cheque"; cheque: ChequeInput };

export type ApprovalResult =
  | { status: "approved"; recordId: string }
  // A likely duplicate exists (see lib/duplicates.ts). Nothing changed; the reviewer sees
  // them and may approve anyway.
  | { status: "duplicate"; existingId: string; duplicates: PossibleDuplicate[] };

// What the reviewer is about to approve, in the shape the duplicate rules compare.
export function probeFromApproval(input: ApprovalInput): DuplicateProbe {
  if (input.type === "transaction") {
    const m = input.movement;
    return {
      bankAccountId: m.bankAccountId,
      direction: m.type === "transfer_in" || m.type === "interest" ? "in" : "out",
      amountMinor: m.amountMinor,
      date: m.transactionDate,
      partyName: "partyName" in m ? m.partyName : null,
      notes: m.notes,
      reference: "reference" in m ? m.reference : null,
      chequeNumber: null,
    };
  }
  const c = input.cheque;
  return {
    bankAccountId: c.bankAccountId, direction: "out", amountMinor: c.amountMinor, date: c.transactionDate,
    partyName: c.partyName, notes: c.notes, reference: null, chequeNumber: c.chequeNumber,
  };
}

// Active ledger records the probe may duplicate: same account, direction and amount within
// the window, or the same bank reference in notes or reference on any account.
async function recordCandidates(tx: Executor, organizationId: string, probe: DuplicateProbe): Promise<DuplicateCandidate[]> {
  const matches: SQL[] = [];
  if (probe.bankAccountId && probe.direction && probe.amountMinor !== null && probe.date) {
    matches.push(
      and(
        eq(transactions.bankAccountId, probe.bankAccountId),
        inArray(transactions.type, probe.direction === "in" ? [...CREDIT_TYPES] : [...DEBIT_TYPES]),
        eq(transactions.amountMinor, probe.amountMinor),
        sql`${transactions.transactionDate} between ${addDays(probe.date, -WINDOW_DAYS)} and ${addDays(probe.date, WINDOW_DAYS)}`,
      )!,
    );
  }
  // References are letters and digits only (see bankRefs), so they are safe inside a LIKE.
  for (const ref of bankRefs(probe.notes, probe.reference)) {
    matches.push(or(ilike(transactions.notes, `%${ref}%`), ilike(transactions.reference, ref))!);
  }
  if (matches.length === 0) return [];

  const rows = await tx
    .select({
      id: transactions.id,
      bankAccountId: transactions.bankAccountId,
      type: transactions.type,
      amountMinor: transactions.amountMinor,
      date: transactions.transactionDate,
      partyName: transactions.partyName,
      description: transactions.description,
      notes: transactions.notes,
      reference: transactions.reference,
      chequeNumber: transactions.chequeNumber,
      source: sql<DuplicateCandidate["source"]>`coalesce(
        (select pe.source from pending_entries pe where pe.resulting_record_id = ${transactions.id} limit 1),
        (select 'statement' from statement_matches sm where sm.transaction_id = ${transactions.id} and sm.origin = 'created'),
        'form')`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.organizationId, organizationId),
        inArray(transactions.status, ["active", "issued", "cleared"]),
        or(...matches),
      ),
    )
    .limit(20);
  const credit = new Set<string>(CREDIT_TYPES);
  return rows.map((r) => ({
    kind: "record",
    id: r.id,
    bankAccountId: r.bankAccountId,
    direction: credit.has(r.type) ? "in" : "out",
    amountMinor: r.amountMinor,
    date: r.date,
    partyName: r.partyName ?? r.description,
    notes: r.notes,
    reference: r.reference,
    chequeNumber: r.chequeNumber,
    source: r.source,
  }));
}

// Other entries still waiting in the inbox, as the AI read them. An entry without a date
// counts on the day it was sent.
async function pendingCandidates(tx: Executor, organizationId: string): Promise<DuplicateCandidate[]> {
  const rows = await tx
    .select({
      id: pendingEntries.id,
      source: pendingEntries.source,
      rawText: pendingEntries.rawText,
      extracted: pendingEntries.extracted,
      createdAt: pendingEntries.createdAt,
    })
    .from(pendingEntries)
    .where(and(eq(pendingEntries.organizationId, organizationId), eq(pendingEntries.status, "pending")))
    .limit(200);
  return rows.map((r) => {
    const x = r.extracted as Partial<Extraction>;
    const amount = x.amount ? toMinor(String(x.amount)) : null;
    return {
      kind: "pending",
      id: r.id,
      bankAccountId: x.account_id ?? null,
      direction: x.kind === "cheque" ? "out" : x.direction === "in" || x.direction === "out" ? x.direction : null,
      amountMinor: amount?.ok ? amount.minor : null,
      date: x.date ?? todayInCairo(r.createdAt),
      partyName: x.counterparty ?? null,
      notes: [x.notes, r.rawText].filter(Boolean).join(" ") || null,
      reference: null,
      chequeNumber: x.cheque_number ?? null,
      source: r.source,
    };
  });
}

// Possible duplicates of several inbox entries at once (the inbox page shows them before
// anyone presses Approve). Each entry is compared with ledger records and with the OTHER
// pending entries.
export async function possibleDuplicates(
  organizationId: string,
  items: { entryId: string; probe: DuplicateProbe }[],
  database: Executor = db,
): Promise<Map<string, PossibleDuplicate[]>> {
  const result = new Map<string, PossibleDuplicate[]>();
  if (items.length === 0) return result;
  const pending = await pendingCandidates(database, organizationId);
  for (const { entryId, probe } of items) {
    const records = await recordCandidates(database, organizationId, probe);
    const others = pending.filter((p) => p.id !== entryId);
    result.set(entryId, classifyDuplicates(probe, [...records, ...others]));
  }
  return result;
}

// One DB transaction: create the movement or cheque (with its audit row) and mark the entry
// approved. createMovement / createCheque run as a nested transaction (a savepoint), so any
// failure in either step rolls back both.
// Without allowDuplicate, a likely duplicate stops the approval and is returned; "nearby"
// ones never block (they were shown on the page). This check replaces createMovement's own
// exact-date check here, which also blocked genuine second payments of the same amount.
export async function approvePendingEntry(
  user: LedgerUser,
  entryId: string,
  input: ApprovalInput,
  options: { allowDuplicate?: boolean } = {},
  database: Executor = db,
): Promise<ApprovalResult> {
  return database.transaction(async (tx) => {
    const entry = await lockPendingEntry(tx, user, entryId);
    // The form says which kind it reviewed; it must be the kind that was extracted.
    if (entry.type !== input.type) throw new LedgerError("entryNotFound");

    if (!options.allowDuplicate) {
      const found = (await possibleDuplicates(user.organizationId, [{ entryId, probe: probeFromApproval(input) }], tx)).get(entryId) ?? [];
      const likely = found.filter((d) => d.strength === "likely");
      if (likely.length > 0) return { status: "duplicate", existingId: likely[0].id, duplicates: likely };
    }

    let recordId: string;
    if (input.type === "transaction") {
      const result = await createMovement(user, input.movement, { allowDuplicate: true }, tx);
      if (result.status === "duplicate") throw new Error("unreachable: duplicates are checked above");
      recordId = result.ids[0];
    } else {
      recordId = (await createCheque(user, input.cheque, tx)).id;
    }

    await tx
      .update(pendingEntries)
      .set({
        status: "approved",
        reviewedBy: user.id,
        reviewedAt: sql`now()`,
        resultingRecordId: recordId,
      })
      .where(eq(pendingEntries.id, entryId));
    return { status: "approved", recordId };
  });
}

// Returns the photo's storage path (now cleared on the row) so the caller can delete the file.
export async function rejectPendingEntry(
  user: LedgerUser,
  entryId: string,
  database: Executor = db,
): Promise<{ imagePath: string | null }> {
  return database.transaction(async (tx) => {
    const entry = await lockPendingEntry(tx, user, entryId);
    await tx
      .update(pendingEntries)
      .set({ status: "rejected", reviewedBy: user.id, reviewedAt: sql`now()`, imageUrl: null })
      .where(eq(pendingEntries.id, entryId));
    return { imagePath: entry.imageUrl };
  });
}
