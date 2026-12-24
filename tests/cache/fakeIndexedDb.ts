/**
 * Minimal in-memory IndexedDB test double supporting object stores, indexes,
 * key ranges, version upgrades, clear/get/put/delete/getAll/getAllKeys,
 * and async microtask-scheduled request/transaction completion.
 */

interface FakeIndexDef {
  name: string;
  keyPath: string;
  unique: boolean;
}

interface FakeStoreState {
  name: string;
  keyPath: string;
  records: Map<string, any>;
  indexes: Map<string, FakeIndexDef>;
}

interface FakeDbState {
  name: string;
  version: number;
  stores: Map<string, FakeStoreState>;
}

export function createFakeIndexedDB() {
  const databases = new Map<string, FakeDbState>();

  function schedule(fn: () => void) {
    queueMicrotask(fn);
  }

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req: any = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      readyState: 'pending',
    };
    schedule(() => {
      try {
        req.result = executor();
        req.readyState = 'done';
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.readyState = 'done';
        req.onerror?.({ target: req });
      }
    });
    return req as IDBRequest<T>;
  }

  function matchesRange(val: any, query: any): boolean {
    if (query === undefined || query === null) return true;
    if (typeof query === 'object' && '__only' in query) {
      return val === query.__only;
    }
    return val === query;
  }

  function wrapIndex(storeState: FakeStoreState, idxDef: FakeIndexDef, tx: any) {
    return {
      getAll(query?: any) {
        return tx._run(() => {
          const out: any[] = [];
          for (const rec of storeState.records.values()) {
            if (matchesRange(rec?.[idxDef.keyPath], query)) {
              out.push(structuredClone(rec));
            }
          }
          return out;
        });
      },
      getAllKeys(query?: any) {
        return tx._run(() => {
          const out: any[] = [];
          for (const [k, rec] of storeState.records.entries()) {
            if (matchesRange(rec?.[idxDef.keyPath], query)) {
              out.push(k);
            }
          }
          return out;
        });
      },
    };
  }

  function wrapStore(storeState: FakeStoreState, tx: any) {
    return {
      name: storeState.name,
      keyPath: storeState.keyPath,
      createIndex(name: string, keyPath: string, opts?: { unique?: boolean }) {
        const def: FakeIndexDef = { name, keyPath, unique: Boolean(opts?.unique) };
        storeState.indexes.set(name, def);
        return wrapIndex(storeState, def, tx);
      },
      index(name: string) {
        const def = storeState.indexes.get(name);
        if (!def) throw new Error(`Index not found: ${name}`);
        return wrapIndex(storeState, def, tx);
      },
      get(key: string) {
        return tx._run(() => {
          const val = storeState.records.get(key);
          return val === undefined ? undefined : structuredClone(val);
        });
      },
      getAll() {
        return tx._run(() => Array.from(storeState.records.values()).map((v) => structuredClone(v)));
      },
      getAllKeys() {
        return tx._run(() => Array.from(storeState.records.keys()));
      },
      put(value: any) {
        return tx._run(() => {
          const key = value?.[storeState.keyPath];
          storeState.records.set(String(key), structuredClone(value));
          return key;
        });
      },
      delete(key: string) {
        return tx._run(() => {
          storeState.records.delete(String(key));
          return undefined;
        });
      },
      clear() {
        return tx._run(() => {
          storeState.records.clear();
          return undefined;
        });
      },
    };
  }

  function makeTransaction(dbState: FakeDbState, storeNames: string[]) {
    let pending = 0;
    let failed = false;
    let completed = false;
    let completionScheduled = false;

    const tx: any = {
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore(name: string) {
        const s = dbState.stores.get(name);
        if (!s || !storeNames.includes(name)) {
          throw new Error(`Object store not in transaction: ${name}`);
        }
        return wrapStore(s, tx);
      },
      _maybeComplete() {
        if (completed || failed || completionScheduled || pending > 0) return;
        completionScheduled = true;
        schedule(() => {
          completionScheduled = false;
          if (!completed && !failed && pending === 0) {
            completed = true;
            tx.oncomplete?.({});
          }
        });
      },
      _run<T>(fn: () => T): IDBRequest<T> {
        pending += 1;
        const req: any = {
          result: undefined,
          error: null,
          onsuccess: null,
          onerror: null,
          readyState: 'pending',
        };
        schedule(() => {
          try {
            req.result = fn();
            req.readyState = 'done';
            req.onsuccess?.({ target: req });
          } catch (err) {
            req.error = err;
            req.readyState = 'done';
            failed = true;
            tx.error = err;
            req.onerror?.({ target: req });
            tx.onerror?.({ target: tx });
          } finally {
            pending -= 1;
            tx._maybeComplete();
          }
        });
        return req as IDBRequest<T>;
      },
    };

    tx._maybeComplete();
    return tx;
  }

  function wrapDb(dbState: FakeDbState): IDBDatabase {
    const db: any = {
      name: dbState.name,
      version: dbState.version,
      onversionchange: null,
      objectStoreNames: {
        contains: (name: string) => dbState.stores.has(name),
      },
      createObjectStore(name: string, opts: { keyPath: string }) {
        const st: FakeStoreState = {
          name,
          keyPath: opts.keyPath,
          records: new Map(),
          indexes: new Map(),
        };
        dbState.stores.set(name, st);
        const upgradeTx = makeTransaction(dbState, Array.from(dbState.stores.keys()));
        return wrapStore(st, upgradeTx);
      },
      transaction(storeNames: string | string[]) {
        const list = Array.isArray(storeNames) ? storeNames : [storeNames];
        return makeTransaction(dbState, list);
      },
      close() {
        // No-op in fake
      },
    };
    return db as IDBDatabase;
  }

  const factory: IDBFactory = {
    open(name: string, version = 1) {
      const req: any = {
        result: undefined,
        error: null,
        transaction: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      schedule(() => {
        const existing = databases.get(name);
        const oldVersion = existing ? existing.version : 0;
        const dbState: FakeDbState = existing || { name, version, stores: new Map() };
        const db = wrapDb(dbState);
        req.result = db;

        if (!existing || version > existing.version) {
          dbState.version = version;
          databases.set(name, dbState);
          const upgradeTx = makeTransaction(dbState, Array.from(dbState.stores.keys()));
          req.transaction = upgradeTx;
          req.onupgradeneeded?.({ oldVersion, newVersion: version, target: req });
        }

        req.onsuccess?.({ target: req });
      });

      return req as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  const keyRange = {
    only: (val: any) => ({ __only: val }),
  };

  return {
    factory,
    keyRange,
    databases,
    seedMeta(dbName: string, key: string, value: any) {
      const db = databases.get(dbName);
      if (!db) throw new Error(`DB ${dbName} not initialized`);
      const meta = db.stores.get('meta');
      if (!meta) throw new Error('meta store missing');
      meta.records.set(key, { key, value });
    },
  };
}
