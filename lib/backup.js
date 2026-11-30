const { google } = require("googleapis");
const { createReadStream, createWriteStream } = require("fs");
const path = require("path");
const { dataDir } = require("./paths");
const fs = require("fs/promises");
const { runExclusive, exportDataFiles, replaceAllData } = require("./database");

const drive = google.drive("v3");
const TOKEN_PATH = path.join(dataDir, "google-token.json");
const TEMP_DIR_PATH = path.join(dataDir, "tmp");
const SCOPES = ["https://www.googleapis.com/auth/drive.file"];
const MAX_BACKUPS_TO_KEEP = 10;

let oAuth2Client = null;

async function loadOAuth2Client(credentialsPath) {
    const content = await fs.readFile(credentialsPath, "utf8");
    const credentials = JSON.parse(content);
    const { client_id, client_secret, redirect_uris } = credentials.installed || credentials.web;
    return new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
}

async function initializeAuth(credentialsPath) {
    try {
        oAuth2Client = await loadOAuth2Client(credentialsPath);
        const tokenContent = await fs.readFile(TOKEN_PATH, "utf8");
        const token = JSON.parse(tokenContent);
        oAuth2Client.setCredentials(token);
        if (token.expiry_date && token.expiry_date < Date.now()) {
            const { credentials } = await oAuth2Client.refreshAccessToken();
            oAuth2Client.setCredentials(credentials);
            await saveToken(credentials);
        }
        return true;
    } catch {
        return false;
    }
}

async function getAuthUrl(credentialsPath, redirectUri) {
    const content = await fs.readFile(credentialsPath, "utf8");
    const credentials = JSON.parse(content);
    const { client_id, client_secret } = credentials.installed || credentials.web;
    oAuth2Client = new google.auth.OAuth2(client_id, client_secret, redirectUri);
    return oAuth2Client.generateAuthUrl({
        access_type: "offline",
        scope: SCOPES,
        prompt: "consent",
    });
}

async function exchangeCodeForToken(code) {
    if (!oAuth2Client) {
        throw new Error("OAuth2 client not initialized. Call getAuthUrl() first.");
    }
    const { tokens } = await oAuth2Client.getToken(code);
    oAuth2Client.setCredentials(tokens);
    await saveToken(tokens);
}

async function saveToken(token) {
    await fs.mkdir(path.dirname(TOKEN_PATH), { recursive: true });
    await fs.writeFile(TOKEN_PATH, JSON.stringify(token, null, 2), "utf8");
}

async function revokeAuth() {
    try {
        if (oAuth2Client) {
            await oAuth2Client.revokeCredentials();
        }
    } catch {
        // Ignore revoke errors.
    }

    try {
        await fs.unlink(TOKEN_PATH);
    } catch {
        // Ignore if token file does not exist.
    }

    oAuth2Client = null;
}

async function findOrCreateBackupFolder() {
    if (!oAuth2Client) throw new Error("Not authorized. Please connect Google Drive first.");
    try {
        const response = await drive.files.list({
            auth: oAuth2Client,
            q: "name='BusinessTransactionsBackup' and mimeType='application/vnd.google-apps.folder' and trashed=false",
            spaces: "drive",
            pageSize: 1,
            fields: "files(id, name)",
        });
        if (response.data.files && response.data.files.length > 0) {
            return response.data.files[0].id;
        }
        const createResponse = await drive.files.create({
            auth: oAuth2Client,
            requestBody: { name: "BusinessTransactionsBackup", mimeType: "application/vnd.google-apps.folder" },
            fields: "id",
        });
        return createResponse.data.id;
    } catch (error) {
        throw new Error(`Failed to find/create backup folder: ${error.message}`);
    }
}

async function uploadFile(filePath, fileName, folderId, onProgress) {
    if (!oAuth2Client) {
        throw new Error("Not authorized. Please connect Google Drive first.");
    }

    try {
        const fileStats = await fs.stat(filePath);
        const totalBytes = Number(fileStats.size || 0);
        let uploadedBytes = 0;

        const stream = createReadStream(filePath);
        stream.on("data", (chunk) => {
            uploadedBytes += Number(chunk?.length || 0);
            if (typeof onProgress === "function" && totalBytes > 0) {
                const percent = Math.min(100, Math.round((uploadedBytes / totalBytes) * 100));
                onProgress({ uploadedBytes, totalBytes, percent });
            }
        });

        const response = await drive.files.create({
            auth: oAuth2Client,
            requestBody: { name: fileName, parents: [folderId] },
            media: { body: stream },
            fields: "id, name, size",
        });

        if (typeof onProgress === "function") {
            onProgress({ uploadedBytes: totalBytes, totalBytes, percent: 100 });
        }

        return response.data;
    } catch (error) {
        throw new Error(`Failed to upload ${fileName}: ${error.message}`);
    }
}

async function createBackupZip(transactionsPath, auditTrailPath, uploadsPath, onProgress) {
    let ZipArchive;
    try {
        ({ ZipArchive } = require("archiver"));
    } catch {
        throw new Error("Zip support is not installed. Run: npm install archiver");
    }

    await fs.mkdir(TEMP_DIR_PATH, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, -5);
    const zipFileName = `backup-${timestamp}.zip`;
    const zipPath = path.join(TEMP_DIR_PATH, zipFileName);

    return new Promise((resolve, reject) => {
        const output = createWriteStream(zipPath);
        const archive = new ZipArchive({ zlib: { level: 9 } });

        output.on("close", () => {
            resolve({ zipPath, zipFileName, sizeBytes: archive.pointer() });
        });

        output.on("error", (error) => {
            reject(error);
        });

        archive.on("error", (error) => {
            reject(error);
        });

        archive.on("progress", (progress) => {
            if (typeof onProgress !== "function") {
                return;
            }

            const totalBytes = Number(progress?.fs?.totalBytes || 0);
            const processedBytes = Number(progress?.fs?.processedBytes || 0);
            let percent = 0;

            if (totalBytes > 0) {
                percent = Math.min(100, Math.round((processedBytes / totalBytes) * 100));
            } else {
                const totalEntries = Number(progress?.entries?.total || 0);
                const processedEntries = Number(progress?.entries?.processed || 0);
                percent = totalEntries > 0 ? Math.min(100, Math.round((processedEntries / totalEntries) * 100)) : 0;
            }

            onProgress({ percent, processedBytes, totalBytes });
        });

        archive.pipe(output);

        (async () => {
            if (await fileExists(transactionsPath)) {
                archive.file(transactionsPath, { name: "transactions.json" });
            }

            if (await fileExists(auditTrailPath)) {
                archive.file(auditTrailPath, { name: "audit-trail.json" });
            }

            const settingsPath = path.join(path.dirname(transactionsPath), "settings.json");
            if (await fileExists(settingsPath)) {
                archive.file(settingsPath, { name: "settings.json" });
            }

            if (await folderExists(uploadsPath)) {
                archive.directory(uploadsPath, "uploads");
            }

            await archive.finalize();
        })().catch(reject);
    });
}

async function deleteLocalFile(filePath) {
    try {
        await fs.unlink(filePath);
        return true;
    } catch {
        return false;
    }
}

async function pruneOldBackups(folderId, keepCount = MAX_BACKUPS_TO_KEEP) {
    if (!oAuth2Client) {
        throw new Error("Not authorized. Please connect Google Drive first.");
    }

    const allBackupFiles = [];
    let pageToken = null;

    do {
        const response = await drive.files.list({
            auth: oAuth2Client,
            q: `'${folderId}' in parents and name contains 'backup-' and trashed=false`,
            spaces: "drive",
            orderBy: "modifiedTime desc",
            pageSize: 100,
            pageToken,
            fields: "nextPageToken, files(id, name, modifiedTime)",
        });

        allBackupFiles.push(...(response.data.files || []));
        pageToken = response.data.nextPageToken || null;
    } while (pageToken);

    if (allBackupFiles.length <= keepCount) {
        return 0;
    }

    const filesToDelete = allBackupFiles.slice(keepCount);
    const deleteResults = await Promise.allSettled(filesToDelete.map((file) => drive.files.delete({
        auth: oAuth2Client,
        fileId: file.id,
    })));

    const deletedCount = deleteResults.filter((result) => result.status === "fulfilled").length;
    const failedCount = deleteResults.length - deletedCount;
    if (failedCount > 0) {
        throw new Error(`Deleted ${deletedCount} old backups, but failed to delete ${failedCount}.`);
    }

    return deletedCount;
}

async function backupAppData(uploadsPath, onProgress, maxBackupsToKeep = 10) {
    if (!oAuth2Client) {
        throw new Error("Not authorized. Please connect Google Drive first.");
    }

    let zipPath = "";

    try {
        if (typeof onProgress === "function") {
            onProgress({
                stage: "zipping",
                percent: 0,
                message: "Preparing zip archive...",
            });
        }

        // The database is exported to JSON files (the portable backup format) just for the zip.
        const exportDir = path.join(TEMP_DIR_PATH, `export-${Date.now()}`);
        let zipResult;
        try {
            const exported = await exportDataFiles(exportDir);
            zipResult = await createBackupZip(
                exported.transactions,
                exported.audit,
                uploadsPath,
                (zipProgress) => {
                    if (typeof onProgress === "function") {
                        onProgress({
                            stage: "zipping",
                            percent: Math.min(50, Math.round((Number(zipProgress.percent || 0) / 100) * 50)),
                            message: "Zipping files...",
                        });
                    }
                },
            );
        } finally {
            await fs.rm(exportDir, { recursive: true, force: true }).catch(() => {});
        }

        zipPath = zipResult.zipPath;

        if (typeof onProgress === "function") {
            onProgress({
                stage: "uploading",
                percent: 55,
                message: "Zip ready. Uploading to Google Drive...",
            });
        }

        const backupFolderId = await findOrCreateBackupFolder();

        const uploadResult = await uploadFile(
            zipPath,
            zipResult.zipFileName,
            backupFolderId,
            (uploadProgress) => {
                if (typeof onProgress === "function") {
                    const uploadPercent = Number(uploadProgress.percent || 0);
                    onProgress({
                        stage: "uploading",
                        percent: Math.min(95, 55 + Math.round((uploadPercent / 100) * 40)),
                        message: "Uploading zip file...",
                    });
                }
            },
        );

        let deletedOldBackups = 0;
        let pruneWarning = "";

        if (typeof onProgress === "function") {
            onProgress({
                stage: "pruning",
                percent: 96,
                message: `Keeping latest ${maxBackupsToKeep} backups...`,
            });
        }

        try {
            deletedOldBackups = await pruneOldBackups(backupFolderId, maxBackupsToKeep);
        } catch (pruneError) {
            pruneWarning = String(pruneError?.message || "Failed to delete some old backups.");
        }

        if (typeof onProgress === "function") {
            onProgress({
                stage: "cleanup",
                percent: 97,
                message: "Cleaning up local temporary files...",
            });
        }

        const zipDeleted = await deleteLocalFile(zipPath);
        zipPath = "";

        const backupDate = new Date().toLocaleString("en-US", {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        });

        if (typeof onProgress === "function") {
            onProgress({
                stage: "completed",
                percent: 100,
                message: "Backup completed successfully.",
            });
        }

        return {
            timestamp: backupDate,
            files: [
                {
                    name: zipResult.zipFileName,
                    size: uploadResult.size,
                    id: uploadResult.id,
                    type: "zip",
                },
            ],
            deletedOldBackups,
            pruneWarning,
            zipDeleted,
        };
    } catch (error) {
        if (zipPath) {
            await deleteLocalFile(zipPath);
        }

        throw new Error(`Backup failed: ${error.message}`);
    }
}

async function listBackupFiles(maxBackupsToDisplay = 10) {
    if (!oAuth2Client) throw new Error("Not authorized. Please connect Google Drive first.");
    try {
        const backupFolderId = await findOrCreateBackupFolder();
        const response = await drive.files.list({
            auth: oAuth2Client,
            q: `'${backupFolderId}' in parents and name contains 'backup-' and trashed=false`,
            spaces: "drive",
            orderBy: "modifiedTime desc",
            pageSize: maxBackupsToDisplay,
            fields: "files(id, name, size, modifiedTime)",
        });
        return response.data.files || [];
    } catch (error) {
        throw new Error(`Failed to list backup files: ${error.message}`);
    }
}

async function downloadFileToPath(fileId, destPath, onProgress) {
    if (!oAuth2Client) throw new Error("Not authorized. Please connect Google Drive first.");
    const destStream = createWriteStream(destPath);
    const res = await drive.files.get(
        { auth: oAuth2Client, fileId, alt: "media" },
        { responseType: "stream" },
    );
    return new Promise((resolve, reject) => {
        const totalSize = Number(res.headers["content-length"] || 0);
        let downloaded = 0;
        res.data.on("data", (chunk) => {
            downloaded += chunk.length;
            if (typeof onProgress === "function" && totalSize > 0) {
                onProgress({ percent: Math.min(99, Math.round((downloaded / totalSize) * 100)) });
            }
        });
        res.data.on("error", reject);
        destStream.on("error", reject);
        destStream.on("finish", resolve);
        res.data.pipe(destStream);
    });
}

async function restoreAppData(uploadsPath, onProgress, fileId = "", maxBackupsToDisplay = 10) {
    if (!oAuth2Client) throw new Error("Not authorized. Please connect Google Drive first.");
    let tempZipPath = "";
    try {
        if (typeof onProgress === "function") {
            onProgress({ stage: "listing", percent: 5, message: "Looking for backup on Google Drive..." });
        }
        let targetFile;
        if (fileId) {
            const backupFiles = await listBackupFiles(maxBackupsToDisplay);
            targetFile = backupFiles.find((f) => f.id === fileId);
            if (!targetFile) {
                throw new Error("Selected backup file not found on Google Drive.");
            }
        } else {
            const backupFiles = await listBackupFiles(maxBackupsToDisplay);
            if (!backupFiles.length) {
                throw new Error("No backup files found on Google Drive.");
            }
            targetFile = backupFiles[0];
        }
        const latestFile = targetFile;
        if (typeof onProgress === "function") {
            onProgress({ stage: "downloading", percent: 10, message: `Downloading ${latestFile.name}...` });
        }
        await fs.mkdir(TEMP_DIR_PATH, { recursive: true });
        tempZipPath = path.join(TEMP_DIR_PATH, path.basename(String(latestFile.name)));
        await downloadFileToPath(latestFile.id, tempZipPath, (dlProgress) => {
            if (typeof onProgress === "function") {
                onProgress({
                    stage: "downloading",
                    percent: Math.min(60, 10 + Math.round((Number(dlProgress.percent || 0) / 100) * 50)),
                    message: `Downloading backup (${dlProgress.percent || 0}%)...`,
                });
            }
        });
        if (typeof onProgress === "function") {
            onProgress({ stage: "extracting", percent: 65, message: "Extracting backup archive..." });
        }
        let unzipper;
        try {
            unzipper = require("unzipper");
        } catch {
            throw new Error("Unzip support is not installed. Run: npm install unzipper");
        }
        // Extract into a staging directory first; live data is untouched until the archive is fully validated.
        const stagingDir = path.join(TEMP_DIR_PATH, `restore-${Date.now()}`);
        const stagingUploads = path.join(stagingDir, "uploads");
        const stagedJson = {};
        try {
            await fs.mkdir(stagingUploads, { recursive: true });
            const directory = await unzipper.Open.file(tempZipPath);
            for (const entry of directory.files) {
                if (entry.type !== "File") continue;
                const name = String(entry.path || "").replace(/\\/g, "/");

                if (name === "transactions.json" || name === "audit-trail.json" || name === "settings.json") {
                    stagedJson[name] = (await entry.buffer()).toString("utf8");
                } else if (name.startsWith("uploads/")) {
                    const relPath = name.slice("uploads/".length);
                    const destPath = path.resolve(stagingUploads, relPath);
                    // Zip-slip protection: the resolved path must stay inside the uploads directory.
                    if (!relPath || !destPath.startsWith(stagingUploads + path.sep)) {
                        throw new Error(`Backup archive contains an unsafe path: ${name}`);
                    }
                    await fs.mkdir(path.dirname(destPath), { recursive: true });
                    await fs.writeFile(destPath, await entry.buffer());
                }
            }

            for (const requiredName of ["transactions.json", "audit-trail.json"]) {
                if (stagedJson[requiredName] === undefined) {
                    throw new Error(`Backup archive is missing ${requiredName}.`);
                }
                const parsed = JSON.parse(stagedJson[requiredName] || "[]");
                if (!Array.isArray(parsed) || !parsed.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
                    throw new Error(`${requiredName} in the backup is not a valid record list.`);
                }
            }

            if (stagedJson["settings.json"] !== undefined) {
                const parsedSettings = JSON.parse(stagedJson["settings.json"] || "{}");
                if (!parsedSettings || typeof parsedSettings !== "object" || Array.isArray(parsedSettings)) {
                    throw new Error("settings.json in the backup is not valid.");
                }
            }

            if (typeof onProgress === "function") {
                onProgress({ stage: "extracting", percent: 80, message: "Replacing current data..." });
            }

            await runExclusive(async () => {
                // Database first: it is a single all-or-nothing transaction, so a failure leaves current data intact.
                replaceAllData({
                    transactions: JSON.parse(stagedJson["transactions.json"] || "[]"),
                    audit: JSON.parse(stagedJson["audit-trail.json"] || "[]"),
                    settings: stagedJson["settings.json"] !== undefined ? JSON.parse(stagedJson["settings.json"] || "{}") : null,
                });
                await fs.rm(uploadsPath, { recursive: true, force: true });
                await fs.rename(stagingUploads, uploadsPath);
            });
        } finally {
            await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        }
        if (typeof onProgress === "function") {
            onProgress({ stage: "cleanup", percent: 95, message: "Cleaning up temporary files..." });
        }
        await deleteLocalFile(tempZipPath);
        tempZipPath = "";
        if (typeof onProgress === "function") {
            onProgress({ stage: "completed", percent: 100, message: "Restore completed successfully." });
        }
        return {
            restoredFrom: latestFile.name,
            modifiedTime: latestFile.modifiedTime,
        };
    } catch (error) {
        if (tempZipPath) {
            await deleteLocalFile(tempZipPath);
        }
        throw new Error(`Restore failed: ${error.message}`);
    }
}

async function fileExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function folderExists(folderPath) {
    try {
        return (await fs.stat(folderPath)).isDirectory();
    } catch {
        return false;
    }
}

module.exports = {
    initializeAuth,
    getAuthUrl,
    exchangeCodeForToken,
    revokeAuth,
    backupAppData,
    listBackupFiles,
    restoreAppData,
};
