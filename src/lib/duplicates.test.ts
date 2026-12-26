import { test } from "node:test";
import assert from "node:assert/strict";
import { bankRefs, classifyDuplicates, type DuplicateCandidate, type DuplicateProbe } from "./duplicates.ts";

const probe: DuplicateProbe = {
  bankAccountId: "MAIN", direction: "out", amountMinor: 6050000, date: "2026-12-19",
  partyName: "Mohamed mahmoud", notes: "Reason of Transfer: Other. Transaction ID 078FTNU263544050",
  reference: null, chequeNumber: null,
};
const candidate = (over: Partial<DuplicateCandidate>): DuplicateCandidate => ({
  kind: "record", id: "R", bankAccountId: "MAIN", direction: "out", amountMinor: 6050000,
  date: "2026-12-19", partyName: "Mohamed mahmoud", notes: null, reference: null, chequeNumber: null,
  source: "telegram", ...over,
});

test("bank references: letters and digits, 10+ long; account numbers and words are not references", () => {
  assert.deepEqual(bankRefs("Transaction ID 078FTNU263544050. Beneficiary account 0785000343282100019"), ["078FTNU263544050"]);
  assert.deepEqual(bankRefs("Bank Reference: FT26330CGGK9", null, "ft26330cggk9"), ["FT26330CGGK9"]);
  assert.deepEqual(bankRefs("Reason of transfer: Other-Money transfer, InProgress"), []);
  assert.deepEqual(bankRefs(null, undefined, ""), []);
});

test("same account, direction, amount and party within 3 days: likely", () => {
  const [d] = classifyDuplicates(probe, [candidate({ date: "2026-12-22", notes: null })]);
  assert.equal(d.strength, "likely");
  assert.equal(d.sameParty, true);
  assert.equal(d.sameReference, false);
  // Names compare loosely: Arabic letter variants and case do not make another party.
  const [arabic] = classifyDuplicates({ ...probe, partyName: "احمد ياسر على" }, [candidate({ partyName: "أحمد ياسر علي" })]);
  assert.equal(arabic.strength, "likely");
});

test("same amount nearby but another party: shown, but only as nearby", () => {
  const [d] = classifyDuplicates(probe, [candidate({ partyName: "باسم احمد محمد جودة" })]);
  assert.equal(d.strength, "nearby");
  assert.equal(d.sameParty, false);
});

test("same bank reference on another account: likely, whatever the amount or date", () => {
  const [d] = classifyDuplicates(probe, [
    candidate({ bankAccountId: "VISA", amountMinor: 1, date: "2026-11-01", partyName: "x", reference: "078FTNU263544050" }),
  ]);
  assert.equal(d.strength, "likely");
  assert.equal(d.sameReference, true);
});

test("not shown: 4 days apart, other direction, other amount, other account, or unknown date", () => {
  const none = [
    candidate({ date: "2026-12-23" }),
    candidate({ direction: "in" }),
    candidate({ amountMinor: 6050001 }),
    candidate({ bankAccountId: "VISA" }),
    candidate({ date: null }),
  ];
  assert.deepEqual(classifyDuplicates({ ...probe, notes: null }, none), []);
});

test("two cheques with different numbers are never a likely duplicate", () => {
  const cheque = { ...probe, notes: null, partyName: "ديفيد مراد فاضل", chequeNumber: "07817000208064" };
  const [d] = classifyDuplicates(cheque, [candidate({ partyName: "ديفيد مراد فاضل", chequeNumber: "07817000208056" })]);
  assert.equal(d.strength, "nearby");
  // A transfer to the same payee for the same amount is still worth a look.
  const [t] = classifyDuplicates(cheque, [candidate({ partyName: "ديفيد مراد فاضل" })]);
  assert.equal(t.strength, "likely");
  // The same number on the same account is left to the ledger, which refuses it.
  assert.deepEqual(classifyDuplicates(cheque, [candidate({ partyName: "ديفيد مراد فاضل", chequeNumber: "07817000208064" })]), []);
});

test("likely ones come first, then by date", () => {
  const list = classifyDuplicates({ ...probe, notes: null }, [
    candidate({ id: "near-early", partyName: "Other", date: "2026-12-17" }),
    candidate({ id: "likely-late", date: "2026-12-21" }),
    candidate({ id: "likely-early", date: "2026-12-18" }),
  ]);
  assert.deepEqual(list.map((d) => d.id), ["likely-early", "likely-late", "near-early"]);
});
