const fs = require("node:fs");
const path = require("node:path");

const file = process.env.NEXORA_DATA_FILE || path.join(__dirname, "data", "nexora.json");

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { queues: [] };
  }
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporaryFile = `${file}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryFile, file);
}

module.exports = { readStore, writeStore };
