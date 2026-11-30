const { formatCurrency, formatLabelTemplate } = require("./i18n");

const PAYMENT_METHODS = new Set(["credit_card", "cash", "bank_transfer", "cheque"]);
const STATUSES = new Set(["paid", "partially_paid", "refunded", "pending"]);

function normalizeTransactions(transactions) {
    return transactions.map((item) => ({
        ...item,
        receiptNumber: item.receiptNumber || "",
        payment_method: item.payment_method || "cash",
        payment_reference: item.payment_reference || "",
        customer_id: item.customer_id || "",
        status: item.status || "paid",
        is_refund: Boolean(item.is_refund),
        notes: item.notes || "",
        attachment_path: item.attachment_path || "",
    }));
}

function normalizePaymentMethod(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return PAYMENT_METHODS.has(normalized) ? normalized : "";
}

function normalizeStatus(value) {
    const normalized = String(value || "").trim().toLowerCase();
    return STATUSES.has(normalized) ? normalized : "";
}

function shouldRequirePaymentReference(paymentMethod, status = "") {
    const normalizedStatus = String(status || "").trim().toLowerCase();
    if (normalizedStatus === "pending") {
        return false;
    }

    return paymentMethod === "credit_card" || paymentMethod === "bank_transfer" || paymentMethod === "cheque";
}

function buildCustomerMaps(transactions, excludeId = "") {
    const customerIdByPayer = new Map();
    const payerByCustomerId = new Map();

    transactions.forEach((item) => {
        if (excludeId && item.id === excludeId) {
            return;
        }

        const payerName = String(item.paidBy || "").trim();
        const normalizedPayerName = payerName.toLowerCase();
        const customerId = String(item.customer_id || "").trim();

        if (normalizedPayerName && customerId && !customerIdByPayer.has(normalizedPayerName)) {
            customerIdByPayer.set(normalizedPayerName, customerId);
        }

        if (customerId && normalizedPayerName && !payerByCustomerId.has(customerId)) {
            payerByCustomerId.set(customerId, normalizedPayerName);
        }
    });

    return {
        customerIdByPayer,
        payerByCustomerId,
    };
}

function parsePaidByAutocompleteValue(rawPaidBy) {
    const normalizedInput = String(rawPaidBy || "").trim();
    const match = /^(.*?)(?:\s*\((CUST-\d+)\))$/i.exec(normalizedInput);

    if (!match) {
        return {
            payerName: normalizedInput,
            hintedCustomerId: "",
        };
    }

    return {
        payerName: String(match[1] || "").trim(),
        hintedCustomerId: String(match[2] || "").trim().toUpperCase(),
    };
}

function generateNextCustomerId(transactions, excludeId = "") {
    let maxIdNumber = 0;

    transactions.forEach((item) => {
        if (excludeId && item.id === excludeId) {
            return;
        }

        const customerId = String(item.customer_id || "").trim();
        const match = /^CUST-(\d+)$/i.exec(customerId);
        if (!match) {
            return;
        }

        const idNumber = Number.parseInt(match[1], 10);
        if (Number.isFinite(idNumber) && idNumber > maxIdNumber) {
            maxIdNumber = idNumber;
        }
    });

    return `CUST-${String(maxIdNumber + 1).padStart(4, "0")}`;
}

function resolveCustomerIdForPayer({
    transactions,
    paidBy,
    hintedCustomerId = "",
    excludeId = "",
}) {
    const normalizedPayer = String(paidBy || "").trim().toLowerCase();
    const normalizedHintedCustomerId = String(hintedCustomerId || "").trim().toUpperCase();
    const { customerIdByPayer, payerByCustomerId } = buildCustomerMaps(transactions, excludeId);
    let existingCustomerId = customerIdByPayer.get(normalizedPayer) || "";

    // A hint is only honoured when it already belongs to this exact payer; made-up IDs are ignored.
    if (normalizedHintedCustomerId && payerByCustomerId.get(normalizedHintedCustomerId) === normalizedPayer) {
        existingCustomerId = normalizedHintedCustomerId;
    }

    const resolvedCustomerId = existingCustomerId || generateNextCustomerId(transactions, excludeId);

    return {
        resolvedCustomerId,
    };
}

function normalizeReceiptNumber(value) {
    return String(value || "").trim().toLowerCase();
}

function applyReceiptPrefix(receiptNumber, receiptPrefix = "") {
    const safeReceiptNumber = String(receiptNumber || "").trim();
    const safePrefix = String(receiptPrefix || "").trim();

    if (!safePrefix || !safeReceiptNumber) {
        return safeReceiptNumber;
    }

    return safeReceiptNumber.startsWith(safePrefix)
        ? safeReceiptNumber
        : `${safePrefix}${safeReceiptNumber}`;
}

function hasDuplicateReceiptNumber(transactions, receiptNumber, excludeId = "") {
    const normalizedCandidate = normalizeReceiptNumber(receiptNumber);
    if (!normalizedCandidate) {
        return false;
    }

    return transactions.some((item) => item.id !== excludeId && normalizeReceiptNumber(item.receiptNumber) === normalizedCandidate);
}

function sortTransactionsByCreatedAt(transactions) {
    return [...transactions].sort((left, right) => {
        const leftTime = Number(new Date(left.createdAt || 0));
        const rightTime = Number(new Date(right.createdAt || 0));

        const safeLeftTime = Number.isFinite(leftTime) && leftTime > 0
            ? leftTime
            : Number.parseInt(String(left.id || "").split("-")[0], 10) || 0;
        const safeRightTime = Number.isFinite(rightTime) && rightTime > 0
            ? rightTime
            : Number.parseInt(String(right.id || "").split("-")[0], 10) || 0;

        if (safeRightTime !== safeLeftTime) {
            return safeRightTime - safeLeftTime;
        }

        return String(right.id || "").localeCompare(String(left.id || ""));
    });
}

function getTodayDateString() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function isValidDateNotInFuture(dateString) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString || "")) {
        return false;
    }

    const [year, month, day] = dateString.split("-").map(Number);
    const parsed = new Date(year, month - 1, day);
    const isRealDate = parsed.getFullYear() === year
        && parsed.getMonth() === month - 1
        && parsed.getDate() === day;

    if (!isRealDate) {
        return false;
    }

    return dateString <= getTodayDateString();
}

function parsePage(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
        return 1;
    }

    return parsed;
}

function normalizeFilters(raw = {}) {
    return {
        receiptNumber: String(raw.receiptNumber || "").trim(),
        date: String(raw.date || "").trim(),
        paidBy: String(raw.paidBy || "").trim(),
        purpose: String(raw.purpose || "").trim(),
        amount: String(raw.amount || "").trim(),
    };
}

function resolveQueryFilters(query = {}) {
    return normalizeFilters({
        receiptNumber: query.receiptNumber,
        date: query.date,
        paidBy: query.paidBy,
        purpose: query.purpose,
        amount: query.amount,
    });
}

function resolveBodyFilters(body = {}) {
    return normalizeFilters({
        receiptNumber: body.fReceiptNumber,
        date: body.fDate,
        paidBy: body.fPaidBy,
        purpose: body.fPurpose,
        amount: body.fAmount,
    });
}

function hasActiveFilters(filters) {
    return Boolean(filters.receiptNumber || filters.date || filters.paidBy || filters.purpose || filters.amount);
}

function matchesFilter(value, filterValue) {
    if (!filterValue) {
        return true;
    }

    return String(value || "").toLowerCase().includes(filterValue.toLowerCase());
}

function applyFilters(transactions, filters) {
    return transactions.filter((item) => {
        if (!matchesFilter(item.receiptNumber, filters.receiptNumber)) {
            return false;
        }

        if (filters.date && item.date !== filters.date) {
            return false;
        }

        if (!matchesFilter(item.paidBy, filters.paidBy)) {
            return false;
        }

        if (!matchesFilter(item.purpose, filters.purpose)) {
            return false;
        }

        if (!matchesFilter(item.amount, filters.amount)) {
            return false;
        }

        return true;
    });
}

function buildIndexPath({ success, page, filters, deletedAuditId, refundedAuditId } = {}) {
    const params = new URLSearchParams();

    if (success) {
        params.set("success", String(success));
    }

    if (deletedAuditId) {
        params.set("deletedAudit", String(deletedAuditId));
    }

    if (refundedAuditId) {
        params.set("refundedAudit", String(refundedAuditId));
    }

    if (page && Number(page) > 1) {
        params.set("page", String(page));
    }

    const safeFilters = normalizeFilters(filters);
    if (safeFilters.receiptNumber) {
        params.set("receiptNumber", safeFilters.receiptNumber);
    }
    if (safeFilters.date) {
        params.set("date", safeFilters.date);
    }
    if (safeFilters.paidBy) {
        params.set("paidBy", safeFilters.paidBy);
    }
    if (safeFilters.purpose) {
        params.set("purpose", safeFilters.purpose);
    }
    if (safeFilters.amount) {
        params.set("amount", safeFilters.amount);
    }

    const query = params.toString();
    return query ? `/?${query}` : "/";
}

function stringifyAuditDetails(payload = {}) {
    const beforeState = payload && typeof payload.before === "object" && payload.before !== null
        ? payload.before
        : null;
    const afterState = payload && typeof payload.after === "object" && payload.after !== null
        ? payload.after
        : null;

    if (beforeState && afterState) {
        const excludedKeys = new Set(["id", "createdAt"]);
        const keys = Array.from(new Set([
            ...Object.keys(beforeState),
            ...Object.keys(afterState),
        ]))
            .filter((key) => !excludedKeys.has(key))
            .sort();

        const changes = keys
            .filter((key) => {
                const beforeValue = beforeState[key];
                const afterValue = afterState[key];
                return JSON.stringify(beforeValue) !== JSON.stringify(afterValue);
            })
            .map((key) => {
                const beforeValue = beforeState[key];
                const afterValue = afterState[key];
                const beforeText = beforeValue === undefined || beforeValue === null || beforeValue === ""
                    ? "(empty)"
                    : (typeof beforeValue === "object" ? JSON.stringify(beforeValue) : String(beforeValue));
                const afterText = afterValue === undefined || afterValue === null || afterValue === ""
                    ? "(empty)"
                    : (typeof afterValue === "object" ? JSON.stringify(afterValue) : String(afterValue));
                return `${key}: ${beforeText} -> ${afterText}`;
            });

        if (changes.length > 0) {
            return changes.join(" | ");
        }

        return "No field changes recorded.";
    }

    return Object.entries(payload)
        .filter(([key]) => key !== "before" && key !== "after" && key !== "transaction")
        .map(([key, value]) => `${key}: ${String(value)}`)
        .join(" | ");
}

function getSignedTransactionAmount(transaction) {
    const rawAmount = Number(transaction?.amount || 0);
    const safeAmount = Number.isFinite(rawAmount) ? rawAmount : 0;
    const isRefunded = String(transaction?.status || "").toLowerCase() === "refunded" || Boolean(transaction?.is_refund);
    const isPending = String(transaction?.status || "").toLowerCase() === "pending";

    // Refunded and pending transactions are excluded from paid revenue totals.
    return (isRefunded || isPending) ? 0 : Math.abs(safeAmount);
}

function getTransactionYear(transaction) {
    const dateValue = String(transaction?.date || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
        return dateValue.slice(0, 4);
    }

    const createdAt = String(transaction?.createdAt || "").trim();
    if (/^\d{4}-\d{2}-\d{2}T/.test(createdAt)) {
        return createdAt.slice(0, 4);
    }

    return "";
}

function calculateAnnualThresholdStatus(transactions, settings, labels, lang) {
    const currentYear = String(new Date().getFullYear());
    const annualTotal = transactions
        .filter((item) => getTransactionYear(item) === currentYear)
        .reduce((sum, item) => sum + getSignedTransactionAmount(item), 0);

    const threshold = Number(settings.annualTotalThreshold);
    const alertPercent = Number(settings.annualAlertPercent);
    const triggerAmount = threshold * (alertPercent / 100);
    const shouldShowAlert = annualTotal >= triggerAmount;

    const totalText = formatCurrency(annualTotal, lang);
    const thresholdText = formatCurrency(threshold, lang);
    const nearMessage = formatLabelTemplate(labels.annualAlertNearMessage, {
        percent: alertPercent,
        total: totalText,
        threshold: thresholdText,
    });
    const exceededMessage = formatLabelTemplate(labels.annualAlertExceededMessage, {
        total: totalText,
        threshold: thresholdText,
    });

    return {
        currentYear,
        annualTotal,
        annualTotalText: totalText,
        annualThresholdText: thresholdText,
        annualAlertPercent: alertPercent,
        annualTotalThreshold: threshold,
        shouldShowAnnualAlert: shouldShowAlert,
        annualAlertMessage: annualTotal >= threshold ? exceededMessage : nearMessage,
        annualAlertExceeded: annualTotal >= threshold,
    };
}

function getTransactionDateObject(transaction) {
    const dateValue = String(transaction?.date || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
        const parsedDate = new Date(`${dateValue}T00:00:00`);
        if (!Number.isNaN(parsedDate.getTime())) {
            return parsedDate;
        }
    }

    const createdAtDate = new Date(String(transaction?.createdAt || ""));
    if (!Number.isNaN(createdAtDate.getTime())) {
        return createdAtDate;
    }

    return null;
}

function calculateStatistics(transactions, lang, labels) {
    const locale = lang === "he" ? "he-IL" : "en-US";
    const formatter = new Intl.DateTimeFormat(locale, { month: "short", year: "numeric" });
    const numericAmounts = transactions
        .map((item) => getSignedTransactionAmount(item))
        .filter((value) => Number.isFinite(value));
    const totalRevenue = numericAmounts.reduce((sum, value) => sum + value, 0);
    const totalTransactions = transactions.length;
    // Pending and refunded transactions count as 0 revenue and are excluded from average/median.
    const countedAmounts = numericAmounts.filter((value) => value > 0);
    const averageAmount = countedAmounts.length > 0 ? totalRevenue / countedAmounts.length : 0;

    const sortedAmounts = [...countedAmounts].sort((a, b) => a - b);
    const medianAmount = sortedAmounts.length === 0
        ? 0
        : sortedAmounts.length % 2 === 1
            ? sortedAmounts[Math.floor(sortedAmounts.length / 2)]
            : (sortedAmounts[(sortedAmounts.length / 2) - 1] + sortedAmounts[sortedAmounts.length / 2]) / 2;

    const largestAmount = sortedAmounts.length > 0 ? sortedAmounts[sortedAmounts.length - 1] : 0;
    const uniquePayers = new Set(transactions.map((item) => String(item.paidBy || "").trim()).filter(Boolean)).size;

    const payerTotals = new Map();
    const purposeTotals = new Map();
    const monthlyTotals = new Map();
    const paymentMethodTotals = new Map([
        ["cash", { count: 0, total: 0 }],
        ["credit_card", { count: 0, total: 0 }],
        ["bank_transfer", { count: 0, total: 0 }],
        ["cheque", { count: 0, total: 0 }],
    ]);
    const statusTotals = new Map([
        ["paid", { count: 0, total: 0 }],
        ["partially_paid", { count: 0, total: 0 }],
        ["pending", { count: 0, total: 0 }],
    ]);
    const currentYear = String(new Date().getFullYear());
    const last30DaysStart = new Date();
    last30DaysStart.setDate(last30DaysStart.getDate() - 30);
    let recent30DaysRevenue = 0;
    let annualCurrentYearTotal = 0;
    let refundCount = 0;
    let totalRefundedAmount = 0;

    transactions.forEach((item) => {
        const amount = getSignedTransactionAmount(item);
        if (!Number.isFinite(amount)) {
            return;
        }

        const rawAmount = Number(item.amount || 0);
        const statusAmount = Number.isFinite(rawAmount) ? Math.abs(rawAmount) : 0;

        const isRefund = String(item.status || "").toLowerCase() === "refunded" || Boolean(item.is_refund);
        if (isRefund) {
            refundCount += 1;
            totalRefundedAmount += Math.abs(Number(item.amount || 0));
        }

        const paymentMethod = String(item.payment_method || "cash").trim().toLowerCase();
        if (paymentMethodTotals.has(paymentMethod) && amount > 0 && !isRefund) {
            const existingMethodTotals = paymentMethodTotals.get(paymentMethod) || { count: 0, total: 0 };
            paymentMethodTotals.set(paymentMethod, {
                count: existingMethodTotals.count + 1,
                total: existingMethodTotals.total + amount,
            });
        }

        const statusKey = String(item.status || "paid").trim().toLowerCase();
        if (statusTotals.has(statusKey) && !isRefund) {
            const existingStatusTotals = statusTotals.get(statusKey) || { count: 0, total: 0 };
            statusTotals.set(statusKey, {
                count: existingStatusTotals.count + 1,
                total: existingStatusTotals.total + statusAmount,
            });
        }

        const payer = String(item.paidBy || "").trim() || labels.unknownLabel;
        const purpose = String(item.purpose || "").trim() || labels.unknownLabel;
        payerTotals.set(payer, (payerTotals.get(payer) || 0) + amount);
        purposeTotals.set(purpose, (purposeTotals.get(purpose) || 0) + amount);

        const transactionDate = getTransactionDateObject(item);
        if (transactionDate) {
            if (transactionDate >= last30DaysStart) {
                recent30DaysRevenue += amount;
            }

            const monthKey = `${transactionDate.getFullYear()}-${String(transactionDate.getMonth() + 1).padStart(2, "0")}`;
            const existingMonth = monthlyTotals.get(monthKey) || { total: 0, count: 0 };
            monthlyTotals.set(monthKey, {
                total: existingMonth.total + amount,
                count: existingMonth.count + 1,
            });

            if (String(transactionDate.getFullYear()) === currentYear) {
                annualCurrentYearTotal += amount;
            }
        }
    });

    const topPayer = [...payerTotals.entries()].sort((a, b) => b[1] - a[1])[0] || [labels.unknownLabel, 0];
    const topPurpose = [...purposeTotals.entries()].sort((a, b) => b[1] - a[1])[0] || [labels.unknownLabel, 0];

    const sortedMonthKeysAsc = [...monthlyTotals.keys()].sort((a, b) => a.localeCompare(b));
    const currentMonthKey = sortedMonthKeysAsc[sortedMonthKeysAsc.length - 1] || "";
    const previousMonthKey = sortedMonthKeysAsc[sortedMonthKeysAsc.length - 2] || "";
    const currentMonthTotal = currentMonthKey ? (monthlyTotals.get(currentMonthKey)?.total || 0) : 0;
    const previousMonthTotal = previousMonthKey ? (monthlyTotals.get(previousMonthKey)?.total || 0) : 0;
    const monthOverMonthChangePercent = previousMonthTotal > 0
        ? ((currentMonthTotal - previousMonthTotal) / previousMonthTotal) * 100
        : null;

    const monthlyBreakdown = [...monthlyTotals.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, 12)
        .map(([monthKey, value]) => {
            const monthDate = new Date(`${monthKey}-01T00:00:00`);
            return {
                monthKey,
                monthLabel: Number.isNaN(monthDate.getTime()) ? monthKey : formatter.format(monthDate),
                total: value.total,
                count: value.count,
            };
        });

    const paymentMethodLabelByKey = {
        cash: labels.paymentTypeCash,
        credit_card: labels.paymentTypeCreditCard,
        bank_transfer: labels.paymentTypeBankTransfer,
        cheque: labels.paymentTypeCheque,
    };

    const paymentTypeBreakdown = [...paymentMethodTotals.entries()]
        .map(([methodKey, value]) => ({
            methodKey,
            methodLabel: paymentMethodLabelByKey[methodKey] || methodKey,
            count: value.count,
            total: value.total,
        }))
        .filter((row) => row.count > 0)
        .sort((a, b) => b.total - a.total);

    const statusLabelByKey = {
        paid: labels.statusPaid,
        partially_paid: labels.statusPartiallyPaid,
        pending: labels.statusPending,
    };

    const statusBreakdown = [...statusTotals.entries()]
        .map(([statusKey, value]) => ({
            statusKey,
            statusLabel: statusLabelByKey[statusKey] || statusKey,
            count: value.count,
            total: value.total,
        }));

    return {
        totalTransactions,
        totalRevenue,
        averageAmount,
        medianAmount,
        largestAmount,
        refundCount,
        totalRefundedAmount,
        uniquePayers,
        topPayerName: topPayer[0],
        topPayerAmount: topPayer[1],
        topPurposeName: topPurpose[0],
        topPurposeAmount: topPurpose[1],
        annualCurrentYearTotal,
        recent30DaysRevenue,
        monthOverMonthChangePercent,
        paymentTypeBreakdown,
        statusBreakdown,
        monthlyBreakdown,
    };
}

function getAuditReceiptNumber(entry, entriesById = new Map()) {
    const directReceiptNumber = entry?.payload?.transaction?.receiptNumber
        || entry?.payload?.after?.receiptNumber
        || entry?.payload?.before?.receiptNumber
        || entry?.payload?.receiptNumber;

    if (directReceiptNumber !== undefined && directReceiptNumber !== null && String(directReceiptNumber).trim() !== "") {
        return String(directReceiptNumber);
    }

    if (entry?.action === "undo_delete" || entry?.action === "undo_refund") {
        const sourceAuditId = String(entry?.payload?.sourceAuditId || "").trim();
        if (!sourceAuditId) {
            return "";
        }

        const sourceEntry = entriesById.get(sourceAuditId);
        if (!sourceEntry) {
            return "";
        }

        return getAuditReceiptNumber(sourceEntry, entriesById);
    }

    return "";
}

function getAuditCustomerId(entry, entriesById = new Map()) {
    const directCustomerId = entry?.payload?.transaction?.customer_id
        || entry?.payload?.after?.customer_id
        || entry?.payload?.before?.customer_id
        || entry?.payload?.customer_id;

    if (directCustomerId !== undefined && directCustomerId !== null && String(directCustomerId).trim() !== "") {
        return String(directCustomerId);
    }

    if (entry?.action === "undo_delete" || entry?.action === "undo_refund") {
        const sourceAuditId = String(entry?.payload?.sourceAuditId || "").trim();
        if (!sourceAuditId) {
            return "";
        }

        const sourceEntry = entriesById.get(sourceAuditId);
        if (!sourceEntry) {
            return "";
        }

        return getAuditCustomerId(sourceEntry, entriesById);
    }

    return "";
}

module.exports = {
    normalizeTransactions,
    normalizePaymentMethod,
    normalizeStatus,
    shouldRequirePaymentReference,
    buildCustomerMaps,
    parsePaidByAutocompleteValue,
    generateNextCustomerId,
    resolveCustomerIdForPayer,
    normalizeReceiptNumber,
    applyReceiptPrefix,
    hasDuplicateReceiptNumber,
    sortTransactionsByCreatedAt,
    getTodayDateString,
    isValidDateNotInFuture,
    parsePage,
    normalizeFilters,
    resolveQueryFilters,
    resolveBodyFilters,
    hasActiveFilters,
    matchesFilter,
    applyFilters,
    buildIndexPath,
    stringifyAuditDetails,
    getSignedTransactionAmount,
    getTransactionYear,
    calculateAnnualThresholdStatus,
    getTransactionDateObject,
    calculateStatistics,
    getAuditReceiptNumber,
    getAuditCustomerId,
    PAYMENT_METHODS,
    STATUSES,
};
