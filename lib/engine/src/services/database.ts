import { TABLE_KEYS, type TableName, type Tables } from "./rows";

/**
 * The visitor's own copy of the books. Records live in IndexedDB, so a ledger, a simulated sale and
 * a statement survive a reload and never leave the browser. Where IndexedDB is missing or refused,
 * such as some private windows and Node, the same calls run against memory and last for the page.
 */

const DATABASE = "clearbook";
const VERSION = 1;
const TABLES = Object.keys(TABLE_KEYS) as TableName[];

/** Reads and writes inside one transaction. Await nothing else inside it, or the browser commits early. */
export interface Tx {
  get<T extends TableName>(table: T, key: string): Promise<Tables[T] | undefined>;
  all<T extends TableName>(table: T): Promise<Array<Tables[T]>>;
  put<T extends TableName>(table: T, row: Tables[T]): void;
  delete(table: TableName, key: string): void;
}

interface Database {
  run<R>(tables: TableName[], mode: "readonly" | "readwrite", work: (tx: Tx) => Promise<R>): Promise<R>;
}

const settled = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

function openIndexedDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    // Some browsers leave the request hanging instead of failing it. The page then runs from memory.
    const timer = setTimeout(() => reject(new Error("IndexedDB did not open.")), 4_000);
    request.onupgradeneeded = () => {
      for (const name of TABLES) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: TABLE_KEYS[name] });
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      resolve(request.result);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
}

function indexedDatabase(db: IDBDatabase): Database {
  return {
    async run(tables, mode, work) {
      const tx = db.transaction(tables, mode);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("The browser stopped a storage write."));
      });
      // A failed write also rejects `done`. The error that caused it is the one worth reporting.
      done.catch(() => undefined);
      try {
        const result = await work({
          get: (table, key) => settled(tx.objectStore(table).get(key)),
          all: (table) => settled(tx.objectStore(table).getAll()),
          put: (table, row) => void tx.objectStore(table).put(row),
          delete: (table, key) => void tx.objectStore(table).delete(key),
        });
        await done;
        return result;
      } catch (err) {
        try {
          tx.abort();
        } catch {
          // Already finished.
        }
        throw err;
      }
    },
  };
}

export function memoryDatabase(): Database {
  const tables = Object.fromEntries(TABLES.map((name) => [name, new Map<string, unknown>()])) as Record<TableName, Map<string, unknown>>;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    run(_names, _mode, work) {
      // One transaction at a time, which is the guarantee IndexedDB gives writers. Writes land only when the work succeeds.
      const result = queue.then(async () => {
        const writes: Array<() => void> = [];
        const pending = new Map<string, unknown>();
        const slot = (table: string, key: string) => `${table}\n${key}`;
        const value = await work({
          get: async (table, key) => structuredClone(pending.has(slot(table, key)) ? pending.get(slot(table, key)) : tables[table].get(key)) as never,
          all: async (table) => structuredClone([...tables[table].values()]) as never,
          put: (table, row) => {
            const copy = structuredClone(row) as unknown as Record<string, string>;
            const key = copy[TABLE_KEYS[table]];
            pending.set(slot(table, key), copy);
            writes.push(() => tables[table].set(key, copy));
          },
          delete: (table, key) => {
            pending.set(slot(table, key), undefined);
            writes.push(() => tables[table].delete(key));
          },
        });
        for (const write of writes) write();
        return value;
      });
      queue = result.catch(() => undefined);
      return result;
    },
  };
}

let opened: Promise<Database> | null = null;

function database(): Promise<Database> {
  opened ??= (async () => {
    if (typeof indexedDB === "undefined") return memoryDatabase();
    try {
      const db = await openIndexedDb();
      // Another tab with a newer version, or cleared site data, closes this connection. The next call opens a new one.
      db.onversionchange = () => {
        db.close();
        opened = null;
      };
      db.onclose = () => {
        opened = null;
      };
      return indexedDatabase(db);
    } catch {
      return memoryDatabase();
    }
  })();
  return opened;
}

export async function transact<R>(tables: TableName[], mode: "readonly" | "readwrite", work: (tx: Tx) => Promise<R>): Promise<R> {
  return (await database()).run(tables, mode, work);
}
