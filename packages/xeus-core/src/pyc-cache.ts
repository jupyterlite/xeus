// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

/**
 * Persistent cache for the Python bytecode compiled at runtime.
 *
 * Environments are usually shipped without .pyc files (to keep the download small),
 * so every kernel start compiles every imported module from source. Python writes the
 * compiled bytecode to __pycache__ in the in-memory FS, but that is lost with the worker.
 *
 * `PycCache` records the pycs Python writes (it always writes them to a temporary file
 * renamed in place, so wrapping `FS.rename` is enough, without scanning the FS). On
 * `save`, only these new pycs are read, turned into "unchecked hash-based" pycs
 * (PEP 552) and handed to an `IPycCacheStorage`. Unchecked pycs are used without
 * comparing them to their source: Python does not stat the sources, and the pycs stay
 * valid even if the sources don't keep the same mtime in every worker (mambajs >= 0.25
 * unpacks them with the mtime of the package archive, older versions with the current
 * time). `PycCache.restore` writes them back into the FS of a new worker before Python
 * starts.
 *
 * Kernels opt in by overriding `XeusRemoteKernelBase.createPycCache`. The storage is
 * pluggable (`IPycCacheStorage`, IndexedDB by default), and `PycCache` can be subclassed
 * to change how files are collected or restored.
 */

/**
 * A list of [absolute path, content] of pyc files.
 */
export type PycFiles = [string, Uint8Array][];

/**
 * Where the pycs are persisted.
 */
export interface IPycCacheStorage {
  /**
   * Load all the pycs stored under `key`, if any.
   */
  load(key: string): Promise<PycFiles | undefined>;

  /**
   * Add pycs under `key`, replacing the ones of the same path.
   *
   * Called with the pycs compiled since the previous save only, not with all of them.
   */
  save(key: string, files: PycFiles): Promise<void>;
}

/**
 * The default storage, backed by IndexedDB, with one record per pyc.
 *
 * Keys are expected to be of the form `<scope>:<fingerprint>`. The first save of an
 * instance drops the pycs of the other keys of the same scope (e.g. the pycs of an
 * older version of the same environment). The pycs are written in small transactions,
 * so that the worker is never blocked for long. If IndexedDB is not available, nothing
 * is loaded nor saved.
 */
export class IndexedDBPycCacheStorage implements IPycCacheStorage {
  constructor(options: IndexedDBPycCacheStorage.IOptions = {}) {
    this._dbName = options.dbName ?? 'jupyterlite-xeus-pyc-cache';
    this._chunkSize = options.chunkSize ?? 256 * 1024;
  }

  async load(key: string): Promise<PycFiles | undefined> {
    if (typeof indexedDB === 'undefined') {
      return undefined;
    }
    const db = await this._openDb();
    try {
      const tx = db.transaction(STORE, 'readonly');
      const records = (await idbRequest(
        tx.objectStore(STORE).getAll(keyRange(key))
      )) as IPycRecord[];
      return records.map(r => [r.path, r.data]);
    } finally {
      db.close();
    }
  }

  async save(key: string, files: PycFiles): Promise<void> {
    if (typeof indexedDB === 'undefined') {
      return;
    }
    const db = await this._openDb();
    try {
      if (!this._pruned.has(key)) {
        await this._prune(db, key);
        this._pruned.add(key);
      }
      // One transaction per chunk: the structured clone of the data happens
      // synchronously in put(), awaiting each transaction lets other work run.
      let start = 0;
      while (start < files.length) {
        let size = 0;
        let end = start;
        while (
          end < files.length &&
          (end === start || size < this._chunkSize)
        ) {
          size += files[end][1].byteLength;
          end++;
        }
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        for (const [path, data] of files.slice(start, end)) {
          const record: IPycRecord = { key, path, data };
          store.put(record);
        }
        await idbTransaction(tx);
        start = end;
      }
    } finally {
      db.close();
    }
  }

  /**
   * Drop the pycs of the other keys of the same scope.
   */
  private async _prune(db: IDBDatabase, key: string): Promise<void> {
    const scope = key.substring(0, key.lastIndexOf(':'));
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const keys = (await idbRequest(store.getAllKeys())) as [string, string][];
    const stale = new Set<string>();
    for (const [k] of keys) {
      if (k !== key && k.startsWith(`${scope}:`)) {
        stale.add(k);
      }
    }
    for (const k of stale) {
      store.delete(keyRange(k));
    }
    await idbTransaction(tx);
  }

  private _openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this._dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of Array.from(db.objectStoreNames)) {
          db.deleteObjectStore(name);
        }
        db.createObjectStore(STORE, { keyPath: ['key', 'path'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  private _dbName: string;
  private _chunkSize: number;
  private _pruned = new Set<string>();
}

export namespace IndexedDBPycCacheStorage {
  export interface IOptions {
    /**
     * The IndexedDB database name.
     */
    dbName?: string;

    /**
     * The approximate number of bytes written per transaction. Defaults to 256 kB.
     */
    chunkSize?: number;
  }
}

/**
 * Restores and saves the pycs of one environment.
 */
export class PycCache {
  constructor(options: PycCache.IOptions) {
    this.Module = options.Module;
    this.key = options.key;
    this.root = options.root;
    this.storage = options.storage ?? new IndexedDBPycCacheStorage();
    this._tracking = this._trackRenames();
  }

  /**
   * Write the stored pycs into the FS. Must be called before Python starts.
   */
  async restore(): Promise<void> {
    this.restoreFiles((await this.storage.load(this.key)) ?? []);
  }

  /**
   * Write the given pycs into the FS, e.g. the cached pycs of a package installed at
   * runtime. They are not saved again unless Python recompiles them.
   */
  restoreFiles(files: PycFiles): void {
    const FS = this.Module.FS;
    for (const [path, data] of files) {
      try {
        FS.mkdirTree(path.substring(0, path.lastIndexOf('/')));
        FS.writeFile(path, data);
        this._restored.add(path);
      } catch {
        // ignore single files
      }
    }
  }

  /**
   * Store the pycs compiled since the previous save, if any. Can be called at any
   * time, e.g. after each execution: it costs nothing when no pyc was compiled.
   * Does nothing once the cache was invalidated.
   */
  save(): Promise<void> {
    // Serialize the saves, so that a slow save can't overwrite a more recent one
    this._saving = this._saving.catch(() => undefined).then(() => this._save());
    return this._saving;
  }

  /**
   * To call before the environment is changed at runtime (e.g. %conda / %pip install).
   *
   * The restored pycs are "unchecked": Python would use them even if the package
   * sources change. They are removed (Python recompiles what it needs) and nothing
   * is saved anymore for this kernel.
   */
  invalidate(): void {
    this._invalidated = true;
    this._pending.clear();
    for (const path of this._restored) {
      try {
        this.Module.FS.unlink(path);
      } catch {
        // already gone
      }
    }
    this._restored.clear();
  }

  /**
   * Whether `path` is a pyc below `root`.
   */
  protected isPyc(path: string): boolean {
    return (
      path.startsWith(`${this.root}/`) &&
      path.endsWith('.pyc') &&
      path.includes('/__pycache__/')
    );
  }

  /**
   * Read the pycs at `paths`, with their header rewritten to "unchecked hash-based"
   * (PEP 552: flags = 0b01).
   */
  protected read(paths: Iterable<string>): PycFiles {
    const FS = this.Module.FS;
    const out: PycFiles = [];
    for (const path of paths) {
      let data: Uint8Array;
      try {
        data = FS.readFile(path);
      } catch {
        continue; // removed since
      }
      if (data.length >= 16) {
        // bytes 4..8: little-endian flags; 0b01 = hash-based, don't check the source
        data.set([1, 0, 0, 0], 4);
        out.push([path, data]);
      }
    }
    return out;
  }

  /**
   * The paths of all the pycs below `root`. Only used if the renames can't be
   * tracked.
   */
  protected scan(): string[] {
    const FS = this.Module.FS;
    const out: string[] = [];
    const walk = (dir: string) => {
      let names: string[];
      try {
        names = FS.readdir(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (name === '.' || name === '..') {
          continue;
        }
        const path = `${dir}/${name}`;
        if (FS.isDir(FS.lstat(path).mode)) {
          walk(path);
        } else if (this.isPyc(path)) {
          out.push(path);
        }
      }
    };
    walk(this.root);
    return out;
  }

  protected readonly Module: any;
  protected readonly key: string;
  protected readonly root: string;
  protected readonly storage: IPycCacheStorage;

  /**
   * Record the pycs Python writes: it writes them to a temporary file, renamed in
   * place. Returns false if FS.rename can't be wrapped.
   */
  private _trackRenames(): boolean {
    const FS = this.Module?.FS;
    if (typeof FS?.rename !== 'function') {
      return false;
    }
    const rename = FS.rename;
    FS.rename = (oldPath: string, newPath: string, ...rest: any[]) => {
      const result = rename.call(FS, oldPath, newPath, ...rest);
      if (!this._invalidated && this.isPyc(newPath)) {
        this._pending.add(newPath);
        // Python replaced a restored (unchecked) pyc with one it checks
        this._restored.delete(newPath);
      }
      return result;
    };
    return true;
  }

  private async _save(): Promise<void> {
    if (this._invalidated) {
      return;
    }
    let paths: string[];
    if (this._tracking) {
      if (this._pending.size === 0) {
        return;
      }
      paths = Array.from(this._pending);
      this._pending.clear();
    } else {
      // Can't know what is new: one full save, by the first call only
      if (this._scanned) {
        return;
      }
      this._scanned = true;
      paths = this.scan().filter(path => !this._restored.has(path));
    }
    const files = this.read(paths);
    if (files.length) {
      await this.storage.save(this.key, files);
    }
  }

  private _tracking: boolean;
  private _scanned = false;
  private _pending = new Set<string>();
  private _restored = new Set<string>();
  private _invalidated = false;
  private _saving: Promise<void> = Promise.resolve();
}

export namespace PycCache {
  export interface IOptions {
    /**
     * The emscripten Module, with its FS populated.
     */
    Module: any;

    /**
     * The cache key. It must change whenever the environment changes.
     */
    key: string;

    /**
     * The directory below which pycs are cached, e.g. `<prefix>/lib`.
     */
    root: string;

    /**
     * Where the pycs are persisted. Defaults to an `IndexedDBPycCacheStorage`.
     */
    storage?: IPycCacheStorage;
  }
}

const STORE = 'pycs';
const DB_VERSION = 2;

interface IPycRecord {
  key: string;
  path: string;
  data: Uint8Array;
}

/**
 * The range of all the records of `key`.
 */
function keyRange(key: string): IDBKeyRange {
  return IDBKeyRange.bound([key, ''], [key, '￿']);
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
