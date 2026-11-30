const express = require("express");
const path = require("path");
const fs = require("fs/promises");
const { clearUploadsWhenNoTransactionsExist } = require("../lib/uploads");
const { readAppSettings } = require("../lib/database");
const { backupAppData, exchangeCodeForToken, getAuthUrl, initializeAuth, listBackupFiles, restoreAppData, revokeAuth } = require("../lib/backup");
const { uploadDirPath, credentialsPath: CREDENTIALS_PATH } = require("../lib/paths");

const router = express.Router();

// --- Google Drive Backup OAuth2 routes ---

function getCredentialsPath() {
    return CREDENTIALS_PATH;
}

function renderBackupAuthPopupResponse(success, message) {
    const statusMessage = String(message || "");
    const responseType = success ? "googleDriveAuthComplete" : "googleDriveAuthFailed";
    const title = success ? "Google Drive connected" : "Google Drive connection failed";
    const body = success
        ? "Google Drive connected successfully. You can close this tab."
        : `Google Drive connection failed.${statusMessage ? ` ${statusMessage}` : ""} You can close this tab and add your credentials again.`;

    return `<!doctype html>
<html>
<head>
    <meta charset="utf-8">
    <title>${title}</title>
</head>
<body>
    <p>${body}</p>
    <script>
        if (window.opener) {
            window.opener.postMessage({ type: ${JSON.stringify(responseType)}, success: ${success}, message: ${JSON.stringify(statusMessage)} }, window.location.origin);
        }
        window.close();
    </script>
</body>
</html>`;
}

function getBackupAuthErrorMessage(error, fallbackMessage) {
    const fallback = String(fallbackMessage || "Google Drive authorization failed.").trim();
    const rawMessage = error instanceof Error ? error.message : String(error || "");
    const normalizedMessage = rawMessage.trim();
    return normalizedMessage || fallback;
}

async function clearCredentialsFile() {
    const credentialsPath = getCredentialsPath();
    await fs.mkdir(path.dirname(credentialsPath), { recursive: true });
    await fs.writeFile(credentialsPath, "", "utf8");
}

async function resetBackupCredentialsAfterAuthError() {
    try {
        await revokeAuth();
    } catch {
        // Ignore cleanup errors during auth reset.
    }

    try {
        await clearCredentialsFile();
    } catch {
        // Ignore cleanup errors during auth reset.
    }
}

function validateGoogleDriveCredentialsShape(credentials) {
    const installed = credentials && typeof credentials === "object" ? credentials.installed : null;
    if (!installed || typeof installed !== "object" || Array.isArray(installed)) {
        return {
            valid: false,
            error: "Invalid credentials format. Expected an installed OAuth client object.",
        };
    }

    const requiredStringFields = [
        "client_id",
        "project_id",
        "client_secret",
    ];

    for (const fieldName of requiredStringFields) {
        const fieldValue = String(installed[fieldName] || "").trim();
        if (!fieldValue) {
            return {
                valid: false,
                error: `Invalid credentials format. Missing required field: installed.${fieldName}.`,
            };
        }
    }

    const expectedUrlFields = {
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
    };

    for (const [fieldName, expectedValue] of Object.entries(expectedUrlFields)) {
        const fieldValue = String(installed[fieldName] || "").trim();
        if (fieldValue !== expectedValue) {
            return {
                valid: false,
                error: `Invalid credentials format. installed.${fieldName} must be ${expectedValue}.`,
            };
        }
    }

    if (!Array.isArray(installed.redirect_uris) || installed.redirect_uris.length === 0) {
        return {
            valid: false,
            error: "Invalid credentials format. installed.redirect_uris must be a non-empty array.",
        };
    }

    const normalizedRedirectUris = installed.redirect_uris
        .map((value) => String(value || "").trim())
        .filter(Boolean);

    if (!normalizedRedirectUris.includes("http://localhost")) {
        return {
            valid: false,
            error: "Invalid credentials format. installed.redirect_uris must include http://localhost.",
        };
    }

    return { valid: true, error: "" };
}

async function validateCredentialsFile() {
    try {
        const credentialsPath = getCredentialsPath();
        const content = await fs.readFile(credentialsPath, "utf8");
        if (!content || content.trim().length === 0) {
            return { valid: false, error: "Credentials file is empty." };
        }
        const parsed = JSON.parse(content);
        return validateGoogleDriveCredentialsShape(parsed);
    } catch {
        return { valid: false, error: "Credentials file is not valid JSON." };
    }
}

const backupJobs = new Map();
const BACKUP_JOB_TTL_MS = 10 * 60 * 1000;

function createBackupJob() {
    const jobId = `backup-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
    const job = {
        id: jobId,
        status: "running",
        stage: "starting",
        percent: 0,
        message: "Starting backup...",
        createdAt: Date.now(),
        result: null,
        error: null,
    };
    backupJobs.set(jobId, job);
    return job;
}

function hasRunningBackupJob() {
    return [...backupJobs.values()].some((job) => job.status === "running");
}

function cleanupBackupJobLater(jobId) {
    setTimeout(() => {
        backupJobs.delete(jobId);
    }, BACKUP_JOB_TTL_MS);
}

router.get("/admin/backup/status", async (req, res) => {
    const credentialsPath = getCredentialsPath();
    const authorized = await initializeAuth(credentialsPath);
    return res.json({ configured: true, authorized });
});

router.get("/admin/backup/credentials-status", async (req, res) => {
    const validation = await validateCredentialsFile();
    return res.json({ success: true, credentialsValid: validation.valid });
});

router.post("/admin/backup/credentials", async (req, res) => {
    const credentialsJson = String(req.body.credentialsJson || "").trim();
    if (!credentialsJson) {
        return res.status(400).json({ success: false, error: "Credentials JSON is required." });
    }

    let parsed;
    try {
        parsed = JSON.parse(credentialsJson);
    } catch (parseError) {
        return res.status(400).json({ success: false, error: "Invalid JSON format." });
    }

    const validation = validateGoogleDriveCredentialsShape(parsed);
    if (!validation.valid) {
        return res.status(400).json({ success: false, error: validation.error });
    }

    const credentialsPath = getCredentialsPath();
    await fs.mkdir(path.dirname(credentialsPath), { recursive: true });
    await fs.writeFile(credentialsPath, JSON.stringify(parsed, null, 2), "utf8");

    return res.json({ success: true, message: "Credentials saved successfully." });
});

router.get("/admin/backup/auth", async (req, res) => {
    try {
        const credentialsPath = getCredentialsPath();
        const redirectUri = `${req.protocol}://${req.get("host")}/admin/backup/auth/callback`;
        const authUrl = await getAuthUrl(credentialsPath, redirectUri);
        return res.redirect(authUrl);
    } catch (error) {
        await resetBackupCredentialsAfterAuthError();
        return res.status(400).send(renderBackupAuthPopupResponse(false, getBackupAuthErrorMessage(error, "The credentials file is invalid.")));
    }
});

router.get("/admin/backup/auth/callback", async (req, res) => {
    try {
        const authError = String(req.query.error || "").trim();
        const authErrorDescription = String(req.query.error_description || "").trim();
        if (authError) {
            await resetBackupCredentialsAfterAuthError();
            const details = authErrorDescription || authError.replace(/_/g, " ");
            return res.status(400).send(renderBackupAuthPopupResponse(false, getBackupAuthErrorMessage(details, "Google rejected the authorization request.")));
        }

        const code = String(req.query.code || "").trim();
        if (!code) {
            await resetBackupCredentialsAfterAuthError();
            return res.status(400).send(renderBackupAuthPopupResponse(false, "Missing authorization code."));
        }

        await exchangeCodeForToken(code);
        return res.send(renderBackupAuthPopupResponse(true, ""));
    } catch (error) {
        await resetBackupCredentialsAfterAuthError();
        return res.status(400).send(renderBackupAuthPopupResponse(false, getBackupAuthErrorMessage(error, "The credentials were rejected during authorization.")));
    }
});

router.post("/admin/backup/revoke", async (req, res) => {
    await revokeAuth();
    return res.json({ success: true });
});

router.post("/admin/backup/start", async (req, res) => {
    if (hasRunningBackupJob()) {
        return res.status(409).json({ success: false, error: "Another backup or restore is already running." });
    }
    const credentialsPath = getCredentialsPath();

    const authorized = await initializeAuth(credentialsPath);
    if (!authorized) {
        return res.status(401).json({ success: false, error: "not_authorized" });
    }

    const settings = await readAppSettings();
    const job = createBackupJob();

    void (async () => {
        try {
            const backupResult = await backupAppData(
                uploadDirPath,
                (progress) => {
                    const currentJob = backupJobs.get(job.id);
                    if (!currentJob) {
                        return;
                    }

                    currentJob.stage = String(progress.stage || currentJob.stage);
                    currentJob.percent = Math.max(0, Math.min(100, Number(progress.percent || currentJob.percent)));
                    currentJob.message = String(progress.message || currentJob.message);
                },
                settings.maxBackupsToKeep || 10,
            );

            const currentJob = backupJobs.get(job.id);
            if (currentJob) {
                currentJob.status = "completed";
                currentJob.stage = "completed";
                currentJob.percent = 100;
                currentJob.message = "Backup completed successfully.";
                currentJob.result = backupResult;
            }
        } catch (error) {
            const currentJob = backupJobs.get(job.id);
            if (currentJob) {
                currentJob.status = "failed";
                currentJob.stage = "failed";
                currentJob.message = "Backup failed.";
                currentJob.error = error.message;
            }
        } finally {
            cleanupBackupJobLater(job.id);
        }
    })();

    return res.json({ success: true, jobId: job.id });
});

router.get("/admin/backup/progress/:jobId", (req, res) => {
    const jobId = String(req.params.jobId || "").trim();
    const job = backupJobs.get(jobId);

    if (!job) {
        return res.status(404).json({ success: false, error: "job_not_found" });
    }

    return res.json({ success: true, job });
});

router.get("/admin/restore/backups", async (req, res) => {
    const credentialsPath = getCredentialsPath();
    const authorized = await initializeAuth(credentialsPath);
    if (!authorized) {
        return res.status(401).json({ success: false, error: "not_authorized" });
    }
    const settings = await readAppSettings();
    const files = await listBackupFiles(settings.maxBackupsToDisplay || 10);
    return res.json({ success: true, files });
});

router.post("/admin/restore/start", async (req, res) => {
    if (hasRunningBackupJob()) {
        return res.status(409).json({ success: false, error: "Another backup or restore is already running." });
    }
    const credentialsPath = getCredentialsPath();
    const authorized = await initializeAuth(credentialsPath);
    if (!authorized) {
        return res.status(401).json({ success: false, error: "not_authorized" });
    }
    const settings = await readAppSettings();
    const job = createBackupJob();
    const selectedFileId = String(req.body.fileId || "").trim();
    void (async () => {
        try {
            const result = await restoreAppData(
                uploadDirPath,
                (progress) => {
                    const currentJob = backupJobs.get(job.id);
                    if (!currentJob) return;
                    currentJob.stage = String(progress.stage || currentJob.stage);
                    currentJob.percent = Math.max(0, Math.min(100, Number(progress.percent || currentJob.percent)));
                    currentJob.message = String(progress.message || currentJob.message);
                },
                selectedFileId,
                settings.maxBackupsToDisplay || 10,
            );
            const currentJob = backupJobs.get(job.id);
            if (currentJob) {
                currentJob.status = "completed";
                currentJob.stage = "completed";
                currentJob.percent = 100;
                currentJob.message = "Restore completed successfully.";
                currentJob.result = result;
            }
        } catch (error) {
            const currentJob = backupJobs.get(job.id);
            if (currentJob) {
                currentJob.status = "failed";
                currentJob.stage = "failed";
                currentJob.message = "Restore failed.";
                currentJob.error = error.message;
            }
        } finally {
            cleanupBackupJobLater(job.id);
        }
    })();
    return res.json({ success: true, jobId: job.id });
});

router.post("/admin/uploads/cleanup-if-empty", async (req, res) => {
    const cleaned = await clearUploadsWhenNoTransactionsExist();
    return res.json({ success: true, cleaned });
});

module.exports = router;
