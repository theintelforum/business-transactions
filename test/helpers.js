// Points the app at throwaway directories; must be required before any lib module.
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bt-test-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.UPLOAD_DIR = path.join(root, "uploads");
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });

module.exports = { root, dataDir: process.env.DATA_DIR };
