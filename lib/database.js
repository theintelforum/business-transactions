const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { dataDir } = require("./paths");

const dbFilePath = path.join(dataDir, "app.db");
const SETTINGS_KEY = "app";

const DEFAULT_SETTINGS = {
    annualTotalThreshold: 120000,
    annualAlertPercent: 95,
    appBrand: "Business Transactions",
    receiptPrefix: "",
    maxBackupsToKeep: 10,
    maxBackupsToDisplay: 10,
    compactUiMode: false,
    extraCompactUiMode: false,
};


function normalizeSettings(input = {}) {
    const threshold = Number(input.annualTotalThreshold);
    const alertPercent = Number(input.annualAlertPercent);
    const appBrand = String(input.appBrand || "").trim();
    const receiptPrefix = String(input.receiptPrefix || "").trim();
    const maxBackupsToKeep = Number(input.maxBackupsToKeep);
    const maxBackupsToDisplay = Number(input.maxBackupsToDisplay);
    const compactUiMode = input.compactUiMode === true
        || input.compactUiMode === "true"
        || input.compactUiMode === "on";
    const extraCompactUiMode = input.extraCompactUiMode === true
        || input.extraCompactUiMode === "true"
        || input.extraCompactUiMode === "on";
    const safeCompactUiMode = compactUiMode || extraCompactUiMode;
    const safeExtraCompactUiMode = safeCompactUiMode && extraCompactUiMode;

    const safeThreshold = Number.isFinite(threshold) && threshold > 0
        ? threshold
        : DEFAULT_SETTINGS.annualTotalThreshold;
    const safeAlertPercent = Number.isFinite(alertPercent) && alertPercent > 0 && alertPercent <= 100
        ? alertPercent
        : DEFAULT_SETTINGS.annualAlertPercent;
    const safeAppBrand = appBrand || DEFAULT_SETTINGS.appBrand;
    const safeReceiptPrefix = receiptPrefix;
    const safeMaxBackupsToKeep = Number.isFinite(maxBackupsToKeep) && maxBackupsToKeep > 0
        ? maxBackupsToKeep
        : DEFAULT_SETTINGS.maxBackupsToKeep;
    const safeMaxBackupsToDisplay = Number.isFinite(maxBackupsToDisplay) && maxBackupsToDisplay > 0
        ? maxBackupsToDisplay
        : DEFAULT_SETTINGS.maxBackupsToDisplay;

    return {
        annualTotalThreshold: safeThreshold,
        annualAlertPercent: safeAlertPercent,
        appBrand: safeAppBrand,
        receiptPrefix: safeReceiptPrefix,
        maxBackupsToKeep: safeMaxBackupsToKeep,
        maxBackupsToDisplay: safeMaxBackupsToDisplay,
        compactUiMode: safeCompactUiMode,
        extraCompactUiMode: safeExtraCompactUiMode,
    };
}


const SCHEMA = `
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        receiptNumber TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL DEFAULT 0,
        date TEXT NOT NULL DEFAULT '',
        purpose TEXT NOT NULL DEFAULT '',
        paidBy TEXT NOT NULL DEFAULT '',
        payment_method TEXT NOT NULL DEFAULT 'cash',
        payment_reference TEXT NOT NULL DEFAULT '',
        customer_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'paid',
        is_refund INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        attachment_path TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions (createdAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_transactions_customer ON transactions (customer_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_receipt ON transactions (lower(trim(receiptNumber)));

    CREATE TABLE IF NOT EXISTS audit_trail (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        action TEXT NOT NULL,
        payload TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        undo TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );
`;

const TRANSACTION_COLUMNS = [
    "id", "receiptNumber", "amount", "date", "purpose", "paidBy", "payment_method",
    "payment_reference", "customer_id", "status", "is_refund", "notes", "attachment_path", "createdAt",
];

let db = null;

function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getDb() {
    if (db) {
        return db;
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const connection = new DatabaseSync(dbFilePath);
    connection.exec(SCHEMA);
    db = connection;
    importLegacyJsonFiles();
    return db;
}

// Runs fn inside a single SQLite transaction (all-or-nothing).
function inTransaction(fn) {
    const connection = getDb();
    connection.exec("BEGIN IMMEDIATE");
    try {
        const result = fn(connection);
        connection.exec("COMMIT");
        return result;
    } catch (error) {
        connection.exec("ROLLBACK");
        throw error;
    }
}

// Serializes async multi-step operations (e.g. restore, which also swaps files on disk).
let lockTail = Promise.resolve();
function runExclusive(task) {
    const run = lockTail.then(task, task);
    lockTail = run.catch(() => {});
    return run;
}

function fallbackCreatedAt(record) {
    const idPrefix = Number.parseInt(String(record?.id || "").split("-")[0], 10);
    return Number.isFinite(idPrefix) && idPrefix > 0
        ? new Date(idPrefix).toISOString()
        : new Date(0).toISOString();
}

function toTransactionRow(record) {
    const amount = Number(record.amount);
    return {
        id: String(record.id),
        receiptNumber: String(record.receiptNumber ?? ""),
        amount: Number.isFinite(amount) ? amount : 0,
        date: String(record.date ?? ""),
        purpose: String(record.purpose ?? ""),
        paidBy: String(record.paidBy ?? ""),
        payment_method: String(record.payment_method || "cash"),
        payment_reference: String(record.payment_reference ?? ""),
        customer_id: String(record.customer_id ?? ""),
        status: String(record.status || "paid"),
        is_refund: record.is_refund ? 1 : 0,
        notes: String(record.notes ?? ""),
        attachment_path: String(record.attachment_path ?? ""),
        createdAt: String(record.createdAt || fallbackCreatedAt(record)),
    };
}

function fromTransactionRow(row) {
    return { ...row, is_refund: Boolean(row.is_refund) };
}

function insertTransactionRow(connection, record) {
    const row = toTransactionRow(record);
    connection.prepare(
        `INSERT INTO transactions (${TRANSACTION_COLUMNS.join(", ")}) VALUES (${TRANSACTION_COLUMNS.map(() => "?").join(", ")})`,
    ).run(...TRANSACTION_COLUMNS.map((column) => row[column]));
    return fromTransactionRow(row);
}

function replaceTransactionRow(connection, record) {
    const row = toTransactionRow(record);
    const assignments = TRANSACTION_COLUMNS.filter((column) => column !== "id").map((column) => `${column} = ?`);
    connection.prepare(`UPDATE transactions SET ${assignments.join(", ")} WHERE id = ?`).run(
        ...TRANSACTION_COLUMNS.filter((column) => column !== "id").map((column) => row[column]),
        row.id,
    );
    return fromTransactionRow(row);
}

function getTransactionById(connection, id) {
    const row = connection.prepare("SELECT * FROM transactions WHERE id = ?").get(String(id));
    return row ? fromTransactionRow(row) : null;
}

function insertAuditRow(connection, entry) {
    connection.prepare(
        "INSERT INTO audit_trail (id, action, payload, createdAt, undo) VALUES (?, ?, ?, ?, ?)",
    ).run(
        String(entry.id),
        String(entry.action),
        JSON.stringify(entry.payload ?? {}),
        String(entry.createdAt || new Date().toISOString()),
        entry.undo ? JSON.stringify(entry.undo) : null,
    );
}

function fromAuditRow(row) {
    const entry = {
        id: row.id,
        action: row.action,
        payload: JSON.parse(row.payload),
        createdAt: row.createdAt,
    };
    if (row.undo) {
        entry.undo = JSON.parse(row.undo);
    }
    return entry;
}

function getAuditEntryById(connection, id) {
    const row = connection.prepare("SELECT * FROM audit_trail WHERE id = ?").get(String(id));
    return row ? fromAuditRow(row) : null;
}

function markAuditUndone(connection, auditId) {
    connection.prepare("UPDATE audit_trail SET undo = ? WHERE id = ?").run(
        JSON.stringify({ restoredAt: new Date().toISOString() }),
        String(auditId),
    );
}

function appendAuditEntry(connection, action, payload = {}) {
    const entry = {
        id: `audit-${Date.now()}-${crypto.randomBytes(5).toString("hex")}`,
        action,
        payload,
        createdAt: new Date().toISOString(),
    };
    insertAuditRow(connection, entry);
    return entry;
}

function normalizeReceiptKey(value) {
    return String(value || "").trim().toLowerCase();
}

function receiptNumberInUse(connection, receiptNumber, excludeId = "") {
    const key = normalizeReceiptKey(receiptNumber);
    if (!key) {
        return false;
    }
    return Boolean(connection.prepare(
        "SELECT 1 FROM transactions WHERE lower(trim(receiptNumber)) = ? AND id != ? LIMIT 1",
    ).get(key, String(excludeId)));
}

// Replaces everything in the database; used by restore and by the one-time JSON import.
// `audit` is expected newest-first, as returned by readAuditTrail().
function replaceAllDataInternal(connection, { transactions = [], audit = [], settings = null }) {
    connection.exec("DELETE FROM transactions; DELETE FROM audit_trail;");
    transactions.forEach((record) => insertTransactionRow(connection, record));
    [...audit].reverse().forEach((entry) => insertAuditRow(connection, entry));
    if (settings) {
        saveSettings(connection, normalizeSettings(settings));
    }
}

function assertRecordList(name, value) {
    if (!Array.isArray(value) || !value.every((item) => isPlainObject(item))) {
        throw new Error(`${name} must be a list of records.`);
    }
}

function replaceAllData({ transactions = [], audit = [], settings = null } = {}) {
    assertRecordList("transactions", transactions);
    assertRecordList("audit trail", audit);
    if (!transactions.every((item) => item.id) || !audit.every((item) => item.id && item.action)) {
        throw new Error("Records are missing required ids.");
    }
    if (settings !== null && !isPlainObject(settings)) {
        throw new Error("settings must be an object.");
    }
    inTransaction((connection) => replaceAllDataInternal(connection, { transactions, audit, settings }));
}

// One-time migration: imports the old JSON files, then renames them so they are never re-imported.
function importLegacyJsonFiles() {
    const legacy = {
        transactions: path.join(dataDir, "transactions.json"),
        audit: path.join(dataDir, "audit-trail.json"),
        settings: path.join(dataDir, "settings.json"),
    };
    if (!Object.values(legacy).some((file) => fs.existsSync(file))) {
        return;
    }

    const connection = db;
    const alreadyHasData = connection.prepare("SELECT (SELECT COUNT(*) FROM transactions) + (SELECT COUNT(*) FROM audit_trail) AS n").get().n > 0
        || connection.prepare("SELECT COUNT(*) AS n FROM settings").get().n > 0;
    if (alreadyHasData) {
        return;
    }

    const readJson = (file, fallback) => {
        if (!fs.existsSync(file)) {
            return fallback;
        }
        const content = fs.readFileSync(file, "utf8").trim();
        return content ? JSON.parse(content) : fallback;
    };

    // Parse everything first so a corrupt file aborts the import without touching any file.
    const transactions = readJson(legacy.transactions, []);
    const audit = readJson(legacy.audit, []);
    const settings = readJson(legacy.settings, null);
    assertRecordList("transactions.json", transactions);
    assertRecordList("audit-trail.json", audit);

    inTransaction((tx) => replaceAllDataInternal(tx, {
        transactions: transactions.filter((item) => item.id),
        audit: audit.filter((item) => item.id && item.action),
        settings: isPlainObject(settings) ? settings : null,
    }));

    Object.values(legacy).forEach((file) => {
        if (fs.existsSync(file)) {
            fs.renameSync(file, `${file}.migrated`);
        }
    });
    console.log("Imported existing JSON data into SQLite (originals renamed to *.migrated).");
}

function saveSettings(connection, settings) {
    connection.prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(SETTINGS_KEY, JSON.stringify(settings));
}

async function readAppSettings() {
    const connection = getDb();
    const row = connection.prepare("SELECT value FROM settings WHERE key = ?").get(SETTINGS_KEY);

    let parsed = null;
    try {
        parsed = row ? JSON.parse(row.value) : null;
    } catch {
        parsed = null;
    }

    const normalized = normalizeSettings(isPlainObject(parsed) ? parsed : DEFAULT_SETTINGS);
    if (!row || JSON.stringify(parsed) !== JSON.stringify(normalized)) {
        saveSettings(connection, normalized);
    }
    return normalized;
}

async function updateAppSettings(input = {}) {
    const normalized = normalizeSettings(input);
    saveSettings(getDb(), normalized);
    return normalized;
}

async function initializeDatabase() {
    getDb();
    await readAppSettings();
}

async function readTransactions() {
    return getDb().prepare("SELECT * FROM transactions ORDER BY createdAt DESC, id DESC").all().map(fromTransactionRow);
}

async function countTransactions() {
    return getDb().prepare("SELECT COUNT(*) AS n FROM transactions").get().n;
}

async function readAuditTrail() {
    return getDb().prepare("SELECT * FROM audit_trail ORDER BY seq DESC").all().map(fromAuditRow);
}

async function addTransaction(transactionInput) {
    return inTransaction((connection) => {
        const transaction = insertTransactionRow(connection, {
            id: `${Date.now()}-${crypto.randomBytes(5).toString("hex")}`,
            receiptNumber: transactionInput.receiptNumber,
            amount: Number(transactionInput.amount),
            date: transactionInput.date,
            purpose: transactionInput.purpose,
            paidBy: transactionInput.paidBy,
            payment_method: transactionInput.payment_method || "cash",
            payment_reference: transactionInput.payment_reference || "",
            customer_id: transactionInput.customer_id || "",
            status: transactionInput.status || "paid",
            is_refund: Boolean(transactionInput.is_refund),
            notes: transactionInput.notes || "",
            attachment_path: transactionInput.attachment_path || "",
            createdAt: new Date().toISOString(),
        });

        appendAuditEntry(connection, "create", { transactionId: transaction.id, after: transaction });
        return transaction;
    });
}

async function updateTransaction(id, transactionInput) {
    return inTransaction((connection) => {
        const existing = getTransactionById(connection, id);
        if (!existing) {
            return null;
        }

        const newPaymentMethod = transactionInput.payment_method || "cash";
        let newPaymentReference = transactionInput.payment_reference || "";

        // If payment_method changes to 'cash', clear payment_reference
        if (existing.payment_method !== "cash" && newPaymentMethod === "cash") {
            newPaymentReference = "";
        }

        const updatedTransaction = replaceTransactionRow(connection, {
            ...existing,
            receiptNumber: transactionInput.receiptNumber,
            amount: Number(transactionInput.amount),
            date: transactionInput.date,
            purpose: transactionInput.purpose,
            paidBy: transactionInput.paidBy,
            payment_method: newPaymentMethod,
            payment_reference: newPaymentReference,
            customer_id: transactionInput.customer_id || "",
            status: transactionInput.status || "paid",
            is_refund: Boolean(transactionInput.is_refund),
            notes: transactionInput.notes || "",
            attachment_path: transactionInput.attachment_path || "",
        });

        appendAuditEntry(connection, "update", {
            transactionId: updatedTransaction.id,
            before: existing,
            after: updatedTransaction,
        });
        return updatedTransaction;
    });
}

async function deleteTransaction(id) {
    return inTransaction((connection) => {
        const deletedTransaction = getTransactionById(connection, id);
        if (!deletedTransaction) {
            return null;
        }

        connection.prepare("DELETE FROM transactions WHERE id = ?").run(deletedTransaction.id);
        const auditEntry = appendAuditEntry(connection, "delete", {
            transactionId: deletedTransaction.id,
            transaction: deletedTransaction,
        });

        return { transaction: deletedTransaction, auditEntryId: auditEntry.id };
    });
}

async function undoDeleteByAuditId(auditId) {
    return inTransaction((connection) => {
        const entry = getAuditEntryById(connection, auditId);
        if (!entry) {
            return { restored: false, reason: "not-found" };
        }

        const deletedTransaction = entry.payload?.transaction;
        if (entry.action !== "delete" || !deletedTransaction?.id) {
            return { restored: false, reason: "invalid-entry" };
        }

        if (entry.undo?.restoredAt) {
            return { restored: false, reason: "already-undone" };
        }

        if (getTransactionById(connection, deletedTransaction.id)) {
            return { restored: false, reason: "already-exists" };
        }

        if (receiptNumberInUse(connection, deletedTransaction.receiptNumber)) {
            return { restored: false, reason: "duplicate-receipt-number" };
        }

        insertTransactionRow(connection, deletedTransaction);
        markAuditUndone(connection, auditId);
        appendAuditEntry(connection, "undo_delete", {
            sourceAuditId: auditId,
            transactionId: deletedTransaction.id,
        });

        return { restored: true, transaction: deletedTransaction };
    });
}

async function refundTransactionById(id) {
    return inTransaction((connection) => {
        const existing = getTransactionById(connection, id);
        if (!existing) {
            return { refunded: false, reason: "not-found" };
        }

        const status = String(existing.status || "").toLowerCase();
        if (status === "refunded" || existing.is_refund) {
            return { refunded: false, reason: "already-refunded" };
        }

        if (status === "pending") {
            return { refunded: false, reason: "pending-status" };
        }

        const currentAmount = Number(existing.amount || 0);
        const updatedTransaction = replaceTransactionRow(connection, {
            ...existing,
            amount: Number.isFinite(currentAmount) ? -Math.abs(currentAmount) : 0,
            status: "refunded",
            is_refund: true,
        });

        const auditEntry = appendAuditEntry(connection, "refund", {
            transactionId: updatedTransaction.id,
            before: existing,
            after: updatedTransaction,
        });

        return { refunded: true, transaction: updatedTransaction, auditEntryId: auditEntry.id };
    });
}

async function undoRefundByAuditId(auditId) {
    return inTransaction((connection) => {
        const entry = getAuditEntryById(connection, auditId);
        if (!entry) {
            return { restored: false, reason: "not-found" };
        }

        const beforeTransaction = entry.payload?.before;
        const refundedTransactionId = entry.payload?.transactionId || beforeTransaction?.id;
        if (entry.action !== "refund" || !refundedTransactionId || !beforeTransaction?.id) {
            return { restored: false, reason: "invalid-entry" };
        }

        if (entry.undo?.restoredAt) {
            return { restored: false, reason: "already-undone" };
        }

        if (!getTransactionById(connection, refundedTransactionId)) {
            return { restored: false, reason: "missing-transaction" };
        }

        if (receiptNumberInUse(connection, beforeTransaction.receiptNumber, refundedTransactionId)) {
            return { restored: false, reason: "duplicate-receipt-number" };
        }

        replaceTransactionRow(connection, beforeTransaction);
        markAuditUndone(connection, auditId);
        appendAuditEntry(connection, "undo_refund", {
            sourceAuditId: auditId,
            transactionId: refundedTransactionId,
        });

        return { restored: true, transaction: beforeTransaction };
    });
}

async function renameCustomer(customerId, newName) {
    const normalizedCustomerId = String(customerId || "").trim();
    const normalizedNewName = String(newName || "").trim();

    if (!normalizedCustomerId || !normalizedNewName) {
        return { renamed: false, reason: "invalid-input" };
    }

    return inTransaction((connection) => {
        const affected = connection.prepare(
            "SELECT paidBy FROM transactions WHERE trim(customer_id) = ? ORDER BY createdAt DESC, id DESC",
        ).all(normalizedCustomerId);

        if (affected.length === 0) {
            return { renamed: false, reason: "not-found" };
        }

        const oldName = String(affected[0].paidBy || "").trim();
        if (oldName === normalizedNewName) {
            return { renamed: false, reason: "same-name" };
        }

        const nameTakenByOtherCustomer = connection.prepare(
            "SELECT 1 FROM transactions WHERE trim(customer_id) != '' AND trim(customer_id) != ? AND lower(trim(paidBy)) = ? LIMIT 1",
        ).get(normalizedCustomerId, normalizedNewName.toLowerCase());
        if (nameTakenByOtherCustomer) {
            return { renamed: false, reason: "duplicate-name" };
        }

        connection.prepare("UPDATE transactions SET paidBy = ? WHERE trim(customer_id) = ?").run(normalizedNewName, normalizedCustomerId);

        // Historical audit entries are intentionally left untouched; the rename is recorded as its own entry.
        appendAuditEntry(connection, "rename_customer", {
            customerId: normalizedCustomerId,
            before: { paidBy: oldName },
            after: { paidBy: normalizedNewName },
            affectedTransactionCount: affected.length,
        });

        return { renamed: true, oldName, newName: normalizedNewName, affectedCount: affected.length };
    });
}

// Writes the data as JSON files (the backup format) into dir and returns their paths.
async function exportDataFiles(dir) {
    await fs.promises.mkdir(dir, { recursive: true });
    const files = {
        transactions: path.join(dir, "transactions.json"),
        audit: path.join(dir, "audit-trail.json"),
        settings: path.join(dir, "settings.json"),
    };
    const write = (file, data) => fs.promises.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await write(files.transactions, await readTransactions());
    await write(files.audit, await readAuditTrail());
    await write(files.settings, await readAppSettings());
    return files;
}

function closeDatabase() {
    if (db) {
        db.close();
        db = null;
    }
}

module.exports = {
    runExclusive,
    initializeDatabase,
    readTransactions,
    countTransactions,
    addTransaction,
    updateTransaction,
    deleteTransaction,
    refundTransactionById,
    readAuditTrail,
    undoDeleteByAuditId,
    undoRefundByAuditId,
    readAppSettings,
    updateAppSettings,
    renameCustomer,
    replaceAllData,
    exportDataFiles,
    closeDatabase,
};
