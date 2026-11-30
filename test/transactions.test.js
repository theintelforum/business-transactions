require("./helpers");
const test = require("node:test");
const assert = require("node:assert/strict");
const tx = require("../lib/transactions");
const { TRANSLATIONS } = require("../lib/i18n");

const t = (o) => ({ amount: 100, status: "paid", payment_method: "cash", paidBy: "Bob", purpose: "p", date: "2026-01-15", ...o });

test("stats: average/median ignore pending and refunded", () => {
    const stats = tx.calculateStatistics([t({}), t({ amount: 300 }), t({ status: "pending" }), t({ status: "refunded", amount: -50 })], "en", TRANSLATIONS.en);
    assert.equal(stats.totalRevenue, 400);
    assert.equal(stats.averageAmount, 200);
    assert.equal(stats.medianAmount, 200);
});

test("customer id: unknown hinted ids are ignored", () => {
    const txs = [t({ customer_id: "CUST-0001" })];
    assert.equal(tx.resolveCustomerIdForPayer({ transactions: txs, paidBy: "Bob", hintedCustomerId: "CUST-9999" }).resolvedCustomerId, "CUST-0001");
    assert.equal(tx.resolveCustomerIdForPayer({ transactions: txs, paidBy: "New", hintedCustomerId: "CUST-9999" }).resolvedCustomerId, "CUST-0002");
});

test("future and impossible dates are rejected", () => {
    assert.equal(tx.isValidDateNotInFuture("2999-01-01"), false);
    assert.equal(tx.isValidDateNotInFuture("2026-02-31"), false);
    assert.equal(tx.isValidDateNotInFuture("2020-02-29"), true);
});

test("receipt prefix is applied once", () => {
    assert.equal(tx.applyReceiptPrefix("12", "INV-"), "INV-12");
    assert.equal(tx.applyReceiptPrefix("INV-12", "INV-"), "INV-12");
});
