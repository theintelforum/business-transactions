const { dataDir } = require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// Legacy JSON files exist before the database is first opened.
fs.writeFileSync(path.join(dataDir, "transactions.json"), JSON.stringify([
    { id: "1700000000000-1", receiptNumber: "OLD-1", amount: 10, date: "2023-11-14", purpose: "p", paidBy: "Ann", customer_id: "CUST-0001" },
]));
fs.writeFileSync(path.join(dataDir, "audit-trail.json"), JSON.stringify([
    { id: "audit-2", action: "update", payload: {}, createdAt: "2023-11-15T00:00:00.000Z" },
    { id: "audit-1", action: "create", payload: {}, createdAt: "2023-11-14T00:00:00.000Z" },
]));
fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ appBrand: "Legacy Brand" }));

const db = require("../lib/database");

test("existing JSON data is imported once and the files are set aside", async () => {
    const [tx] = await db.readTransactions();
    assert.equal(tx.receiptNumber, "OLD-1");
    assert.equal(tx.createdAt, new Date(1700000000000).toISOString());
    assert.equal(tx.is_refund, false);
    assert.equal((await db.readAppSettings()).appBrand, "Legacy Brand");
    assert.deepEqual((await db.readAuditTrail()).map((e) => e.id), ["audit-2", "audit-1"]);
    assert.ok(fs.existsSync(path.join(dataDir, "transactions.json.migrated")));
    assert.ok(!fs.existsSync(path.join(dataDir, "transactions.json")));
});
