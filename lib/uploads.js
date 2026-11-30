const path = require("path");
const fs = require("fs/promises");
const multer = require("multer");
const { withFunctionError } = require("./errors");
const { countTransactions } = require("./database");
const { uploadDirPath } = require("./paths");

const ALLOWED_ATTACHMENT_MIME_PATTERN = /^(image\/(?!svg)[a-z0-9.+-]+|application\/pdf)$/i;
const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",
    ".bmp",
    ".tif",
    ".tiff",
    ".heic",
    ".heif",
    ".avif",
    ".pdf",
]);
const MIME_EXTENSION_MAP = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "image/tiff": ".tif",
    "image/heif": ".heif",
    "image/heic": ".heic",
    "application/pdf": ".pdf",
};

async function clearUploadDirectoryContents(directoryPath = uploadDirPath) {
    try {
        const entries = await fs.readdir(directoryPath, { withFileTypes: true });

        await Promise.all(entries.map(async (entry) => {
            const entryPath = path.join(directoryPath, entry.name);

            if (entry.isDirectory()) {
                await fs.rm(entryPath, { recursive: true, force: true });
                return;
            }

            await fs.unlink(entryPath);
        }));
    } catch (error) {
        if (error && error.code === "ENOENT") {
            return;
        }

        throw withFunctionError("clearUploadDirectoryContents", error);
    }
}

async function clearUploadsWhenNoTransactionsExist() {
    if (await countTransactions() > 0) {
        return false;
    }

    await clearUploadDirectoryContents(uploadDirPath);
    return true;
}

function resolveUploadExtension(file = {}) {
    const originalExtension = String(path.extname(String(file.originalname || "")) || "").toLowerCase();
    if (ALLOWED_ATTACHMENT_EXTENSIONS.has(originalExtension)) {
        return originalExtension;
    }

    const mimeType = String(file.mimetype || "").toLowerCase();
    return MIME_EXTENSION_MAP[mimeType] || "";
}

function isAllowedAttachmentFile(file = {}) {
    const mimeType = String(file.mimetype || "").toLowerCase();
    const originalExtension = String(path.extname(String(file.originalname || "")) || "").toLowerCase();
    return ALLOWED_ATTACHMENT_MIME_PATTERN.test(mimeType) && ALLOWED_ATTACHMENT_EXTENSIONS.has(originalExtension)
        || (!mimeType || mimeType === "application/octet-stream") && ALLOWED_ATTACHMENT_EXTENSIONS.has(originalExtension);
}

const uploadStorage = multer.diskStorage({
    destination: (_req, _file, callback) => {
        callback(null, uploadDirPath);
    },
    filename: (_req, file, callback) => {
        try {
            const extension = resolveUploadExtension(file);
            const uniqueName = `${Date.now()}-${Math.floor(Math.random() * 1000000000)}`;
            callback(null, `${uniqueName}${extension}`);
        } catch (error) {
            callback(error);
        }
    },
});

const upload = multer({
    storage: uploadStorage,
    limits: { fileSize: 15 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, callback) => {
        try {
            if (isAllowedAttachmentFile(file)) {
                callback(null, true);
                return;
            }

            req.fileValidationError = "invalid-attachment-type";
            callback(null, false);
        } catch (error) {
            callback(error);
        }
    },
});

module.exports = {
    clearUploadDirectoryContents,
    clearUploadsWhenNoTransactionsExist,
    resolveUploadExtension,
    isAllowedAttachmentFile,
    ALLOWED_ATTACHMENT_MIME_PATTERN,
    ALLOWED_ATTACHMENT_EXTENSIONS,
    MIME_EXTENSION_MAP,
    uploadStorage,
    upload,
};
