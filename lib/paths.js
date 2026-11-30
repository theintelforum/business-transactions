const path = require("path");

const rootDir = path.join(__dirname, "..");

module.exports = {
    rootDir,
    // DATA_DIR / UPLOAD_DIR let tests and alternative deployments keep their data elsewhere.
    dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, "data"),
    uploadDirPath: process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.join(rootDir, "uploads"),
    credentialsPath: path.join(rootDir, "credentials.json"),
};
