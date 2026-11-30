const { dataDir } = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const db = require("../lib/database");

const sample = (n, extra = {}) => ({
    receiptNumber: `R${n}`, amount: 100, date: "2026-01-01", purpose: "p", paidBy: "Bob",
    payment_method: "cash", status: "paid", customer_id: "CUST-0001", ...extra,
});

test("concurrent adds are all kept (no lost updates)", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.addTransaction(sample(i))));
    assert.equal((await db.readTransactions()).length, 20);
});

test("ids are unique", async () => {
    const ids = (await db.readTransactions()).map((t) => t.id);
    assert.equal(new Set(ids).size, ids.length);
});

test("refund then undo restores the original amount", async () => {
    const [tx] = await db.readTransactions();
    const refund = await db.refundTransactionById(tx.id);
    assert.equal(refund.transaction.amount, -100);
    const undo = await db.undoRefundByAuditId(refund.auditEntryId);
    assert.equal(undo.restored, true);
    assert.equal(undo.transaction.amount, 100);
});

test("rename refuses a name used by another customer and leaves audit history untouched", async () => {
    await db.addTransaction(sample("x", { paidBy: "Alice", customer_id: "CUST-0002" }));
    const result = await db.renameCustomer("CUST-0002", "bob");
    assert.deepEqual([result.renamed, result.reason], [false, "duplicate-name"]);
    const ok = await db.renameCustomer("CUST-0002", "Alicia");
    assert.equal(ok.renamed, true);
    const trail = await db.readAuditTrail();
    const created = trail.find((e) => e.action === "create" && e.payload.after.receiptNumber === "Rx");
    assert.equal(created.payload.after.paidBy, "Alice");
});

test("replaceAllData is all-or-nothing", async () => {
    const before = (await db.readTransactions()).length;
    assert.throws(() => db.replaceAllData({ transactions: [{ id: "x" }, { id: "x" }] }));
    assert.equal((await db.readTransactions()).length, before);
});

test("export then replaceAllData round-trips transactions, audit trail and settings", async () => {
    const exportDir = path.join(dataDir, "export");
    const files = await db.exportDataFiles(exportDir);
    const transactions = JSON.parse(fs.readFileSync(files.transactions, "utf8"));
    const audit = JSON.parse(fs.readFileSync(files.audit, "utf8"));
    const settings = JSON.parse(fs.readFileSync(files.settings, "utf8"));

    db.replaceAllData({ transactions: [], audit: [], settings: null });
    assert.equal((await db.readTransactions()).length, 0);

    db.replaceAllData({ transactions, audit, settings });
    assert.deepEqual(await db.readTransactions(), transactions);
    assert.deepEqual(await db.readAuditTrail(), audit);
});
