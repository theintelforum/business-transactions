require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const { marked } = require("marked");
const { addTransaction, deleteTransaction, initializeDatabase, readAppSettings, readAuditTrail, readTransactions, refundTransactionById, renameCustomer, undoDeleteByAuditId, undoRefundByAuditId, updateAppSettings, updateTransaction } = require("./lib/database");
const { TRANSLATIONS, formatCurrency, getLanguage, resolveLanguage } = require("./lib/i18n");
const { applyFilters, applyReceiptPrefix, buildIndexPath, calculateAnnualThresholdStatus, calculateStatistics, getAuditCustomerId, getAuditReceiptNumber, getSignedTransactionAmount, getTodayDateString, hasActiveFilters, hasDuplicateReceiptNumber, isValidDateNotInFuture, normalizeFilters, normalizePaymentMethod, normalizeStatus, normalizeTransactions, parsePage, parsePaidByAutocompleteValue, resolveBodyFilters, resolveCustomerIdForPayer, resolveQueryFilters, shouldRequirePaymentReference, sortTransactionsByCreatedAt, stringifyAuditDetails } = require("./lib/transactions");
const { clearUploadsWhenNoTransactionsExist, upload } = require("./lib/uploads");
const { withFunctionError } = require("./lib/errors");
const { uploadDirPath } = require("./lib/paths");
const backupRoutes = require("./routes/backup");

const app = express();
const port = process.env.PORT || 3000;
const PAGE_SIZE = 50;
fs.mkdir(uploadDirPath, { recursive: true }).catch((error) => {
    console.error(withFunctionError("createUploadsDirectory", error));
});

initializeDatabase()
    .then(() => clearUploadsWhenNoTransactionsExist())
    .catch((error) => {
        console.error(withFunctionError("initializeUploadsCleanup", error));
    });

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.disable("x-powered-by");
app.locals.safeJson = (value) => JSON.stringify(value === undefined ? null : value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

// Optional shared-password protection (HTTP Basic). Set APP_PASSWORD in .env to enable.
app.use((req, res, next) => {
    const password = process.env.APP_PASSWORD;
    if (!password) {
        return next();
    }

    const header = String(req.headers.authorization || "");
    if (header.startsWith("Basic ")) {
        const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
        const supplied = Buffer.from(decoded.slice(decoded.indexOf(":") + 1));
        const expected = Buffer.from(password);
        if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) {
            return next();
        }
    }

    res.set("WWW-Authenticate", 'Basic realm="Business Transactions"');
    return res.status(401).send("Authentication required.");
});

// CSRF defense: state-changing requests must originate from this same host.
app.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        return next();
    }

    const fetchSite = req.get("sec-fetch-site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        return res.status(403).send("Cross-site request blocked.");
    }

    const source = req.get("origin") || req.get("referer");
    if (source) {
        let sourceHost = "";
        try {
            sourceHost = new URL(source).host;
        } catch {
            sourceHost = "";
        }
        if (sourceHost !== req.get("host")) {
            return res.status(403).send("Cross-site request blocked.");
        }
    }

    return next();
});

app.use(express.urlencoded({ extended: false }));
app.use(express.json());
// Express 5 leaves req.body undefined when no body was sent; handlers expect an object.
app.use((req, _res, next) => {
    req.body ??= {};
    next();
});
app.use("/vendor/bootstrap", express.static(path.join(__dirname, "node_modules", "bootstrap", "dist")));
app.use("/vendor/flatpickr", express.static(path.join(__dirname, "node_modules", "flatpickr", "dist")));
app.use("/uploads", express.static(uploadDirPath, {
    setHeaders: (res, filePath) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (path.extname(filePath).toLowerCase() !== ".pdf") {
            // Neutralise scripts in any legacy/unexpected file (e.g. previously uploaded SVGs).
            res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
        }
    },
}));
app.use(express.static(path.join(__dirname, "public")));
app.use(backupRoutes);

let backupSetupCache = { mtimeMs: 0, html: "" };

async function readBackupSetupStepsHtml() {
    try {
        const backupSetupPath = path.join(__dirname, "BACKUP_SETUP.md");
        const { mtimeMs } = await fs.stat(backupSetupPath);
        if (backupSetupCache.html && backupSetupCache.mtimeMs === mtimeMs) {
            return backupSetupCache.html;
        }

        const markdown = await fs.readFile(backupSetupPath, "utf8");
        const sectionMatch = markdown.match(/## Setup Steps\s*([\s\S]*?)(?:\n##\s|$)/);
        const fallbackMarkdown = "Setup steps are currently unavailable.";
        const setupStepsMarkdown = sectionMatch ? sectionMatch[1].trim() : fallbackMarkdown;

        const html = marked.parse(setupStepsMarkdown, { gfm: true, breaks: true });
        backupSetupCache = { mtimeMs, html };
        return html;
    } catch {
        return "<p>Setup steps are currently unavailable.</p>";
    }
}

async function renderIndex(res, options = {}) {
    const lang = getLanguage(options.lang);
    const labels = TRANSLATIONS[lang];
    const allTransactions = sortTransactionsByCreatedAt(normalizeTransactions(await readTransactions()));
    const allAuditEntries = await readAuditTrail();
    const settings = await readAppSettings();
    const annualThresholdStatus = calculateAnnualThresholdStatus(allTransactions, settings, labels, lang);
    const availableDates = Array.from(new Set(allTransactions.map((item) => item.date).filter(Boolean)))
        .sort((a, b) => b.localeCompare(a));
    const filters = normalizeFilters(options.filters);
    const filteredTransactions = applyFilters(allTransactions, filters);
    const totalRevenue = allTransactions.reduce((sum, item) => sum + getSignedTransactionAmount(item), 0);
    const maxDate = getTodayDateString();
    const totalTransactions = filteredTransactions.length;
    const totalPages = Math.max(1, Math.ceil(totalTransactions / PAGE_SIZE));
    const requestedPage = parsePage(options.page);
    const currentPage = Math.min(requestedPage, totalPages);
    const startIndex = (currentPage - 1) * PAGE_SIZE;
    const pageTransactions = filteredTransactions.slice(startIndex, startIndex + PAGE_SIZE);
    const backupSetupStepsHtml = await readBackupSetupStepsHtml();

    return res.status(options.statusCode || 200).render("index", {
        lang,
        isRtl: lang === "he",
        labels,
        transactions: pageTransactions,
        totalTransactions,
        hasAnyTransactions: allTransactions.length > 0,
        hasAnyAuditEntries: allAuditEntries.length > 0,
        filters,
        hasActiveFilters: hasActiveFilters(filters),
        availableDates,
        currentPage,
        totalPages,
        totalRevenue,
        maxDate,
        pageSize: PAGE_SIZE,
        buildPageHref: (targetPage) => buildIndexPath({ page: targetPage, filters }),
        formatCurrency: (amount) => formatCurrency(amount, lang),
        formData: options.formData || {
            receiptNumber: "",
            amount: "",
            date: "",
            purpose: "",
            paidBy: "",
            payment_method: "cash",
            payment_reference: "",
            status: "paid",
            notes: "",
        },
        error: options.error || null,
        successMessage: options.successMessage || null,
        undoDeleteAuditId: options.undoDeleteAuditId || null,
        undoRefundAuditId: options.undoRefundAuditId || null,
        settings,
        receiptDirectory: allTransactions.map((item) => ({
            id: item.id,
            receiptNumber: item.receiptNumber || "",
        })),
        customerDirectory: Array.from(new Map(
            allTransactions
                .map((item) => ({
                    paidBy: String(item.paidBy || "").trim(),
                    customerId: String(item.customer_id || "").trim(),
                }))
                .filter((entry) => entry.paidBy && entry.customerId)
                .map((entry) => [
                    `${entry.paidBy.toLowerCase()}::${entry.customerId.toUpperCase()}`,
                    entry,
                ]),
        ).values()),
        purposeDirectory: Array.from(new Map(
            allTransactions
                .map((item) => String(item.purpose || "").trim())
                .filter(Boolean)
                .map((purpose) => [purpose.toLowerCase(), purpose]),
        ).values()),
        backupSetupStepsHtml,
        ...annualThresholdStatus,
    });
}

app.get("/", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.query.page);
    const filters = resolveQueryFilters(req.query);
    const deletedAudit = String(req.query.deletedAudit || "").trim();
    const refundedAudit = String(req.query.refundedAudit || "").trim();
    const successCode = req.query.success;
    const successMessage = labels[INDEX_SUCCESS_LABELS[successCode]] || null;

    await renderIndex(res, {
        lang,
        page,
        filters,
        successMessage,
        undoDeleteAuditId: successCode === "3" ? deletedAudit : null,
        undoRefundAuditId: successCode === "6" ? refundedAudit : null,
    });
});

app.get("/stats", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const allTransactions = sortTransactionsByCreatedAt(normalizeTransactions(await readTransactions()));
    const settings = await readAppSettings();
    const stats = calculateStatistics(allTransactions, lang, labels);

    return res.status(200).render("stats", {
        lang,
        isRtl: lang === "he",
        labels,
        settings,
        stats,
        formatCurrency: (amount) => formatCurrency(amount, lang),
    });
});

const INDEX_SUCCESS_LABELS = {
    1: "successSaved",
    2: "successUpdated",
    3: "successDeleted",
    4: "successUndoDeleted",
    5: "successSettingsSaved",
    6: "successRefunded",
    7: "successUndoRefunded",
};

const AUDIT_SUCCESS_LABELS = { 1: "successUndoDeleted", 2: "successUndoRefunded" };
const AUDIT_ERROR_LABELS = {
    "undo-delete-duplicate-receipt": "undoDeleteDuplicateReceipt",
    "undo-refund-duplicate-receipt": "undoRefundDuplicateReceipt",
    "undo-delete-not-available": "undoDeleteNotAvailable",
    "undo-refund-not-available": "undoRefundNotAvailable",
};
const CUSTOMER_SUCCESS_LABELS = { 1: "successCustomerRenamed" };
const CUSTOMER_ERROR_LABELS = {
    "not-found": "errorCustomerNotFound",
    "same-name": "errorCustomerSameName",
    "duplicate-name": "errorCustomerDuplicateName",
    "invalid-input": "errorCustomerInvalidInput",
};

// Validates the transaction form and builds the record to persist; shared by create and update.
async function prepareTransactionInput(req, { excludeId = "" } = {}) {
    const body = req.body;
    const settings = await readAppSettings();
    const allTransactions = sortTransactionsByCreatedAt(normalizeTransactions(await readTransactions()));
    const parsedPaidBy = parsePaidByAutocompleteValue(body.paidBy);
    const paidBy = parsedPaidBy.payerName;
    const amount = Math.abs(Number(body.amount));
    const paymentMethod = normalizePaymentMethod(body.payment_method);
    const paymentReference = String(body.payment_reference || "").trim();
    const status = normalizeStatus(body.status);
    const notes = String(body.notes || "").trim();
    const purpose = String(body.purpose || "").trim();
    const receiptNumber = applyReceiptPrefix(body.receiptNumber, String(settings.receiptPrefix || "").trim());

    let errorKey = "";
    if (req.fileValidationError === "invalid-attachment-type") {
        errorKey = "invalidAttachmentType";
    } else if (!String(body.receiptNumber || "").trim() || !Number.isFinite(amount) || amount <= 0
        || !isValidDateNotInFuture(body.date) || !purpose || !paidBy) {
        errorKey = "validationError";
    } else if (!paymentMethod) {
        errorKey = "invalidPaymentMethod";
    } else if (!status) {
        errorKey = "invalidStatus";
    } else if (shouldRequirePaymentReference(paymentMethod, status) && !paymentReference) {
        errorKey = "paymentReferenceRequired";
    } else if (hasDuplicateReceiptNumber(allTransactions, receiptNumber, excludeId)) {
        errorKey = "duplicateReceiptNumber";
    }

    const { resolvedCustomerId } = resolveCustomerIdForPayer({
        transactions: allTransactions,
        paidBy,
        hintedCustomerId: parsedPaidBy.hintedCustomerId,
        excludeId,
    });

    return {
        errorKey,
        // Used to re-populate the form when validation fails.
        formData: {
            receiptNumber: body.receiptNumber,
            amount: body.amount,
            date: body.date,
            purpose: body.purpose,
            paidBy: body.paidBy,
            payment_method: paymentMethod || "cash",
            payment_reference: paymentReference,
            status: status || "paid",
            notes,
        },
        record: {
            receiptNumber,
            amount: status === "refunded" ? -amount : amount,
            date: body.date,
            purpose,
            paidBy,
            payment_method: paymentMethod,
            payment_reference: paymentReference,
            customer_id: resolvedCustomerId,
            status,
            is_refund: status === "refunded",
            notes,
        },
    };
}

// Removes an uploaded file again if the request ended without it being attached to a transaction.
function discardUnusedUpload(req, res, next) {
    res.on("finish", () => {
        if (req.file && !req.uploadKept) {
            fs.unlink(req.file.path).catch(() => {});
        }
    });
    next();
}

app.post("/transactions", upload.single("attachment_upload"), discardUnusedUpload, async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const { errorKey, formData, record } = await prepareTransactionInput(req);

    if (errorKey) {
        return renderIndex(res, { lang, statusCode: 400, formData, error: labels[errorKey] });
    }

    await addTransaction({ ...record, attachment_path: req.file ? `/uploads/${req.file.filename}` : "" });
    req.uploadKept = true;
    return res.redirect("/?success=1");
});

app.post("/settings", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.body.page);
    const filters = resolveBodyFilters(req.body);

    const annualTotalThreshold = Number(req.body.annualTotalThreshold);
    const annualAlertPercent = Number(req.body.annualAlertPercent);
    const appBrand = String(req.body.appBrand || "").trim();
    const receiptPrefix = String(req.body.receiptPrefix || "").trim();
    const maxBackupsToKeep = Number(req.body.maxBackupsToKeep);
    const maxBackupsToDisplay = Number(req.body.maxBackupsToDisplay);
    const compactUiMode = req.body.compactUiMode === "on";
    const extraCompactUiMode = req.body.extraCompactUiMode === "on";
    const effectiveCompactUiMode = compactUiMode || extraCompactUiMode;
    const isValid = Number.isFinite(annualTotalThreshold)
        && annualTotalThreshold > 0
        && Number.isFinite(annualAlertPercent)
        && annualAlertPercent > 0
        && annualAlertPercent <= 100
        && Number.isFinite(maxBackupsToKeep)
        && maxBackupsToKeep > 0
        && Number.isFinite(maxBackupsToDisplay)
        && maxBackupsToDisplay > 0;

    if (!isValid) {
        return await renderIndex(res, {
            lang,
            page,
            filters,
            statusCode: 400,
            error: labels.invalidSettings,
        });
    }

    await updateAppSettings({
        annualTotalThreshold,
        annualAlertPercent,
        appBrand,
        receiptPrefix,
        maxBackupsToKeep,
        maxBackupsToDisplay,
        compactUiMode: effectiveCompactUiMode,
        extraCompactUiMode,
    });

    return res.redirect(buildIndexPath({ success: 5, page, filters }));
});

app.post("/transactions/:id/update", upload.single("attachment_upload"), discardUnusedUpload, async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.body.page);
    const filters = resolveBodyFilters(req.body);
    const { errorKey, record } = await prepareTransactionInput(req, { excludeId: req.params.id });

    if (errorKey) {
        return renderIndex(res, { lang, page, filters, statusCode: 400, error: labels[errorKey] });
    }

    const uploadedAttachmentPath = req.file ? `/uploads/${req.file.filename}` : "";
    const existingAttachmentPath = String(req.body.existing_attachment_path || "").trim();
    const isLocalUpload = /^\/uploads\/[A-Za-z0-9._-]+$/.test(existingAttachmentPath);

    const updated = await updateTransaction(req.params.id, {
        ...record,
        attachment_path: uploadedAttachmentPath || (isLocalUpload ? existingAttachmentPath : ""),
    });

    if (!updated) {
        return renderIndex(res, { lang, page, filters, statusCode: 404, error: labels.updateNotFound });
    }

    req.uploadKept = true;
    if (uploadedAttachmentPath && isLocalUpload && existingAttachmentPath !== uploadedAttachmentPath) {
        fs.unlink(path.join(uploadDirPath, path.basename(existingAttachmentPath))).catch(() => {});
    }

    return res.redirect(buildIndexPath({ success: 2, page, filters }));
});

app.post("/transactions/:id/delete", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.body.page);
    const filters = resolveBodyFilters(req.body);

    const deleted = await deleteTransaction(req.params.id);
    if (!deleted) {
        return await renderIndex(res, {
            lang,
            page,
            filters,
            statusCode: 404,
            error: labels.deleteNotFound,
        });
    }

    await clearUploadsWhenNoTransactionsExist();

    return res.redirect(buildIndexPath({
        success: 3,
        page,
        filters,
        deletedAuditId: deleted.auditEntryId,
    }));
});

app.post("/transactions/:id/refund", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.body.page);
    const filters = resolveBodyFilters(req.body);

    const refunded = await refundTransactionById(req.params.id);
    if (!refunded?.refunded) {
        return await renderIndex(res, {
            lang,
            page,
            filters,
            statusCode: 400,
            error: labels.refundNotAvailable,
        });
    }

    return res.redirect(buildIndexPath({
        success: 6,
        page,
        filters,
        refundedAuditId: refunded.auditEntryId,
    }));
});

app.post("/audit/:auditId/undo-delete", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.body.page);
    const filters = resolveBodyFilters(req.body);

    const result = await undoDeleteByAuditId(req.params.auditId);
    if (!result.restored) {
        const undoDeleteError = result.reason === "duplicate-receipt-number"
            ? labels.undoDeleteDuplicateReceipt
            : labels.undoDeleteNotAvailable;

        return await renderIndex(res, {
            lang,
            page,
            filters,
            statusCode: 400,
            error: undoDeleteError,
        });
    }

    return res.redirect(buildIndexPath({ success: 4, page, filters }));
});

app.post("/audit/:auditId/undo-refund", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const page = parsePage(req.body.page);
    const filters = resolveBodyFilters(req.body);

    const result = await undoRefundByAuditId(req.params.auditId);
    if (!result.restored) {
        const undoRefundError = result.reason === "duplicate-receipt-number"
            ? labels.undoRefundDuplicateReceipt
            : labels.undoRefundNotAvailable;

        return await renderIndex(res, {
            lang,
            page,
            filters,
            statusCode: 400,
            error: undoRefundError,
        });
    }

    return res.redirect(buildIndexPath({ success: 7, page, filters }));
});

app.get("/admin/audit", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const settings = await readAppSettings();
    const successCode = req.query.success;
    const errorCode = String(req.query.error || "").trim();
    const successMessage = labels[AUDIT_SUCCESS_LABELS[successCode]] || null;
    const errorMessage = labels[AUDIT_ERROR_LABELS[errorCode]] || "";

    const entries = await readAuditTrail();
    const allTransactions = normalizeTransactions(await readTransactions());
    const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
    const entriesWithReceipt = entries.map((entry) => ({
        ...entry,
        auditReceiptNumber: getAuditReceiptNumber(entry, entriesById),
        auditCustomerId: getAuditCustomerId(entry, entriesById),
    }));

    return res.status(200).render("admin-audit", {
        lang,
        isRtl: lang === "he",
        labels,
        settings,
        entries: entriesWithReceipt,
        hasAnyTransactions: allTransactions.length > 0,
        successMessage,
        errorMessage,
        stringifyAuditDetails,
    });
});

app.post("/admin/audit/:auditId/undo-delete", async (req, res) => {
    const result = await undoDeleteByAuditId(req.params.auditId);
    if (!result.restored) {
        const errorCode = result.reason === "duplicate-receipt-number"
            ? "undo-delete-duplicate-receipt"
            : "undo-delete-not-available";
        return res.redirect(`/admin/audit?error=${encodeURIComponent(errorCode)}`);
    }

    return res.redirect("/admin/audit?success=1");
});

app.post("/admin/audit/:auditId/undo-refund", async (req, res) => {
    const result = await undoRefundByAuditId(req.params.auditId);
    if (!result.restored) {
        const errorCode = result.reason === "duplicate-receipt-number"
            ? "undo-refund-duplicate-receipt"
            : "undo-refund-not-available";
        return res.redirect(`/admin/audit?error=${encodeURIComponent(errorCode)}`);
    }

    return res.redirect("/admin/audit?success=2");
});

app.get("/admin/customers", async (req, res) => {
    const lang = resolveLanguage(req);
    const labels = TRANSLATIONS[lang];
    const settings = await readAppSettings();
    const successCode = req.query.success;
    const errorCode = String(req.query.error || "").trim();

    const successMessage = labels[CUSTOMER_SUCCESS_LABELS[successCode]] || null;
    const errorMessage = labels[CUSTOMER_ERROR_LABELS[errorCode]] || "";

    const transactions = await readTransactions();

    const customerMap = new Map();
    for (const t of transactions) {
        const cid = String(t.customer_id || "").trim();
        if (!cid) {
            continue;
        }
        if (!customerMap.has(cid)) {
            customerMap.set(cid, {
                customerId: cid,
                paidBy: String(t.paidBy || "").trim(),
                transactionCount: 0,
                totalRevenue: 0,
                firstTransactionDate: t.date,
                lastTransactionDate: t.date,
            });
        }
        const entry = customerMap.get(cid);
        entry.transactionCount += 1;
        entry.totalRevenue += Number(t.amount) || 0;
        if (t.date && t.date < entry.firstTransactionDate) {
            entry.firstTransactionDate = t.date;
        }
        if (t.date && t.date > entry.lastTransactionDate) {
            entry.lastTransactionDate = t.date;
        }
    }

    const customers = Array.from(customerMap.values()).sort((a, b) => b.totalRevenue - a.totalRevenue);

    return res.status(200).render("admin-customers", {
        lang,
        isRtl: lang === "he",
        labels,
        settings,
        customers,
        successMessage,
        errorMessage,
    });
});

app.post("/admin/customers/:customerId/rename", async (req, res) => {
    const customerId = String(req.params.customerId || "").trim();
    const newName = String(req.body?.newName || "").trim();

    const result = await renameCustomer(customerId, newName);
    if (!result.renamed) {
        return res.redirect(`/admin/customers?error=${encodeURIComponent(result.reason)}`);
    }

    return res.redirect("/admin/customers?success=1");
});

app.use(async (error, req, res, next) => {
    try {
        console.error(error);

        const acceptsHtml = (req.headers.accept || "").includes("text/html");
        const lang = resolveLanguage(req);
        const labels = TRANSLATIONS[lang];

        // Details are logged above; the client only gets a generic message.
        const browserErrorMessage = error && error.code === "LIMIT_FILE_SIZE"
            ? labels.invalidAttachmentType
            : labels.unexpectedError;

        if (!acceptsHtml) {
            return res.status(500).json({ error: browserErrorMessage });
        }

        const page = parsePage(req.query.page || req.body?.page);
        const queryFilters = resolveQueryFilters(req.query);
        const bodyFilters = resolveBodyFilters(req.body || {});
        const filters = normalizeFilters({
            receiptNumber: bodyFilters.receiptNumber || queryFilters.receiptNumber,
            date: bodyFilters.date || queryFilters.date,
            paidBy: bodyFilters.paidBy || queryFilters.paidBy,
            purpose: bodyFilters.purpose || queryFilters.purpose,
            amount: bodyFilters.amount || queryFilters.amount,
        });

        const formData = req.method === "POST" && req.path === "/transactions"
            ? {
                receiptNumber: req.body?.receiptNumber || "",
                amount: req.body?.amount || "",
                date: req.body?.date || "",
                purpose: req.body?.purpose || "",
                paidBy: req.body?.paidBy || "",
                payment_method: req.body?.payment_method || "cash",
                payment_reference: req.body?.payment_reference || "",
                status: req.body?.status || "paid",
                notes: req.body?.notes || "",
            }
            : undefined;

        return await renderIndex(res, {
            lang,
            page,
            filters,
            formData,
            statusCode: 500,
            error: browserErrorMessage,
        });
    } catch (handlerError) {
        console.error(handlerError);
        if (!res.headersSent) {
            res.status(500).send("Something went wrong while processing your request.");
        }
    }
});

const host = process.env.HOST || "127.0.0.1";
app.listen(port, host, () => {
    try {
        console.log(`Server running at http://${host}:${port}`);
    } catch (error) {
        console.error(error);
    }
});
