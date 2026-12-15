export const ARTIFACT_DATABASE = "buzz-artifacts-v1";
const keyPaths = {
  records: ["scope", "collection", "id"],
  preferences: ["scope", "collection", "id"],
  entries: ["scope", "collection", "index", "value", "order", "id"],
  metadata: ["scope", "collection", "key"],
};
export const ARTIFACT_STORES = Object.keys(keyPaths);

function upgradeArtifactDatabase(db: IDBDatabase, transaction: IDBTransaction) {
  if (db.objectStoreNames.contains("members")) db.deleteObjectStore("members");
  if (db.objectStoreNames.contains("records")) {
    const records = transaction.objectStore("records");
    if (!records.indexNames.contains("channel"))
      records.createIndex("channel", [
        "scope",
        "collection",
        "record.channelId",
        "id",
      ]);
  }
  for (const [name, keyPath] of Object.entries(keyPaths)) {
    if (db.objectStoreNames.contains(name)) continue;
    const store = db.createObjectStore(name, { keyPath });
    if (name === "entries")
      store.createIndex("record", ["scope", "collection", "id"]);
    if (name === "records")
      store.createIndex("channel", [
        "scope",
        "collection",
        "record.channelId",
        "id",
      ]);
  }
}

export function openArtifactDatabase(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(ARTIFACT_DATABASE, 3);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (!request.transaction)
        throw new Error("Artifact database upgrade has no transaction");
      upgradeArtifactDatabase(request.result, request.transaction);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Close other Buzz windows to open artifact storage"));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) db.close();
      else resolve(db);
    };
  });
}
