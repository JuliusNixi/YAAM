const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

function rdpProfiles(directory, storage) {
  const scope = (root, chatId) => JSON.stringify([path.resolve(root), chatId]);
  const file = key => path.join(directory, createHash("sha256").update(key).digest("hex"));
  function secureStorage() {
    if (!storage?.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === "basic_text") {
      throw new Error("Secure storage is unavailable.");
    }
    return storage;
  }
  return {
    has(root, chatId) { return fs.existsSync(file(scope(root, chatId))); },
    forget(root, chatId) { fs.rmSync(file(scope(root, chatId)), { force: true }); },
    prepare(root, chatId, params) {
      const key = scope(root, chatId);
      const encrypted = secureStorage().encryptString(JSON.stringify({ key, params }));
      return () => {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const target = file(key);
        const temporary = target + "." + randomUUID();
        try {
          fs.writeFileSync(temporary, encrypted, { flag: "wx", mode: 0o600 });
          fs.renameSync(temporary, target);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
      };
    },
    load(root, chatId) {
      const key = scope(root, chatId);
      const record = JSON.parse(secureStorage().decryptString(fs.readFileSync(file(key))));
      if (record.key !== key) throw new Error("Invalid remote desktop profile.");
      return record.params;
    },
  };
}

module.exports = { rdpProfiles };
