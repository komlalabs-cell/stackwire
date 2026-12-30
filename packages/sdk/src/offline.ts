export type OfflineOpKind = 'insert' | 'update' | 'delete' | 'storage_upload';

export interface OfflineOperation {
  id: string;
  kind: OfflineOpKind;
  table?: string;
  bucket?: string;
  path?: string;
  mimeType?: string;
  payload?: unknown;
  queryString?: string;
  expectedUpdatedAt?: string;
  createdAt: string;
  attempts: number;
  lastError?: string;
  status: 'pending' | 'conflict';
  serverRow?: Record<string, unknown>;
}

export interface OfflineStatus {
  enabled: boolean;
  online: boolean;
  syncing: boolean;
  pendingCount: number;
  conflictCount: number;
  lastSyncedAt: string | null;
}

export interface OfflineStorageAdapter {
  loadQueue(namespace: string): Promise<OfflineOperation[]>;
  saveQueue(namespace: string, ops: OfflineOperation[]): Promise<void>;
  loadCache(namespace: string, key: string): Promise<unknown | null>;
  saveCache(namespace: string, key: string, value: unknown): Promise<void>;
  clearNamespace(namespace: string): Promise<void>;
}

export class MemoryOfflineAdapter implements OfflineStorageAdapter {
  private queues = new Map<string, OfflineOperation[]>();
  private caches = new Map<string, Map<string, unknown>>();

  async loadQueue(ns: string): Promise<OfflineOperation[]> {
    return [...(this.queues.get(ns) ?? [])];
  }
  async saveQueue(ns: string, ops: OfflineOperation[]): Promise<void> {
    this.queues.set(ns, [...ops]);
  }
  async loadCache(ns: string, key: string): Promise<unknown | null> {
    return this.caches.get(ns)?.get(key) ?? null;
  }
  async saveCache(ns: string, key: string, value: unknown): Promise<void> {
    if (!this.caches.has(ns)) this.caches.set(ns, new Map());
    this.caches.get(ns)!.set(key, value);
  }
  async clearNamespace(ns: string): Promise<void> {
    this.queues.delete(ns);
    this.caches.delete(ns);
  }
}

export class IndexedDbOfflineAdapter implements OfflineStorageAdapter {
  private openDb(namespace: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(`stackwire_offline_${namespace}`, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  private async getKv<T>(ns: string, key: string): Promise<T | null> {
    const db = await this.openDb(ns);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      tx.oncomplete = () => db.close();
      tx.onabort = () => {db.close();reject(tx.error)};
      const req = tx.objectStore('kv').get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  private async putKv(ns: string, key: string, val: unknown): Promise<void> {
    const db = await this.openDb(ns);
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = () => {db.close();resolve()};
      tx.onabort = () => {db.close();reject(tx.error)};
      tx.onerror = () => reject(tx.error);
    });
  }

  async loadQueue(ns: string): Promise<OfflineOperation[]> {
    return (await this.getKv<OfflineOperation[]>(ns, 'queue')) ?? [];
  }
  async saveQueue(ns: string, ops: OfflineOperation[]): Promise<void> {
    await this.putKv(ns, 'queue', ops);
  }
  async loadCache(ns: string, key: string): Promise<unknown | null> {
    return this.getKv(ns, `cache:${key}`);
  }
  async saveCache(ns: string, key: string, value: unknown): Promise<void> {
    await this.putKv(ns, `cache:${key}`, value);
  }
  async clearNamespace(ns: string): Promise<void> {
    const db = await this.openDb(ns);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').clear();
      tx.oncomplete = () => {db.close();resolve()};
      tx.onabort = () => {db.close();reject(tx.error)};
      tx.onerror = () => reject(tx.error);
    });
  }
}

export function makeOpId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface OfflineSyncExecutor {
  executeOperation(op: OfflineOperation): Promise<{ ok: boolean; conflict?: boolean; serverRow?: Record<string, unknown>; error?: string }>;
}

export class OfflineManager {
  private enabled = false;
  private syncing = false;
  private online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  private lastSyncedAt: string | null = null;
  private queue: OfflineOperation[] = [];
  private listeners = new Set<(status: OfflineStatus) => void>();
  private adapter: OfflineStorageAdapter;
  private namespace = 'default';
  private epoch = 0;
  private writes = Promise.resolve();
  private persist() {
    const ns = this.namespace, adapter = this.adapter, snapshot = [...this.queue];
    const saved = this.writes.then(() => adapter.saveQueue(ns, snapshot));
    this.writes = saved.catch(() => {});
    return saved;
  }
  // Coordinate IndexedDB read-modify-write across tabs. Custom adapters own their locking.
  private async exclusive<T>(work:()=>Promise<T>):Promise<T> {
    if (!(this.adapter instanceof IndexedDbOfflineAdapter) || typeof navigator==='undefined' || !navigator.locks)
      return work();
    const ns=this.namespace, epoch=this.epoch;
    return await navigator.locks.request('sw-offline-'+ns, async()=>{
      const queue=await this.adapter.loadQueue(ns);
      if (epoch!==this.epoch) throw new Error('Account changed during sync');
      this.queue=queue;
      return work();
    });
  }
  private maxQueueSize = 500;
  private boundOnline?: () => void;
  private boundOffline?: () => void;
  private boundVisibility?: () => void;

  constructor(
    private readonly executor: OfflineSyncExecutor,
    customAdapter?: OfflineStorageAdapter
  ) {
    this.adapter =
      customAdapter ??
      (typeof indexedDB !== 'undefined' ? new IndexedDbOfflineAdapter() : new MemoryOfflineAdapter());
  }

  setAdapter(adapter: OfflineStorageAdapter) {
    this.adapter = adapter;
  }

  setNamespace(namespace: string) {
    const next = namespace.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
    if (next === this.namespace) return;
    this.epoch++;
    this.namespace = next;
    this.queue = [];
    this.enabled = false;
    this.lastSyncedAt = null;
    this.emit();
  }

  setOnlineState(isOnline: boolean) {
    this.online = isOnline;
    this.emit();
  }

  generation() { return this.epoch; }

  isEnabled(): boolean {
    return this.enabled;
  }

  isOnline(): boolean {
    return this.online;
  }

  async enable(opts?: { namespace?: string; maxQueueSize?: number; adapter?: OfflineStorageAdapter }): Promise<OfflineStatus> {
    if (opts?.adapter) this.adapter = opts.adapter;
    if (opts?.namespace) this.setNamespace(opts.namespace);
    if (opts?.maxQueueSize) this.maxQueueSize = opts.maxQueueSize;

    const epoch = this.epoch;
    await this.writes;
    const loaded = await this.adapter.loadQueue(this.namespace);
    if (epoch !== this.epoch) return this.getStatus();
    this.queue = loaded;
    this.enabled = true;

    if (typeof window !== 'undefined' && !this.boundOnline) {
      this.boundOnline = () => {
        this.online = true;
        this.emit();
        void this.sync();
      };
      this.boundOffline = () => {
        this.online = false;
        this.emit();
      };
      window.addEventListener('online', this.boundOnline);
      window.addEventListener('offline', this.boundOffline);
    }
    if (typeof document !== 'undefined' && !this.boundVisibility) {
      this.boundVisibility = () => {
        if (document.visibilityState === 'visible' && this.online && this.queue.length > 0) {
          void this.sync();
        }
      };
      document.addEventListener('visibilitychange', this.boundVisibility);
    }

    this.emit();
    return this.getStatus();
  }

  getStatus(): OfflineStatus {
    const pendingCount = this.queue.filter((o) => o.status === 'pending').length;
    const conflictCount = this.queue.filter((o) => o.status === 'conflict').length;
    return {
      enabled: this.enabled,
      online: this.online,
      syncing: this.syncing,
      pendingCount,
      conflictCount,
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  getPendingOperations(): OfflineOperation[] {
    return this.queue.filter((o) => o.status === 'pending').map((o) => ({ ...o }));
  }

  getConflicts(): OfflineOperation[] {
    return this.queue.filter((o) => o.status === 'conflict').map((o) => ({ ...o }));
  }

  onStatusChange(cb: (status: OfflineStatus) => void): () => void {
    this.listeners.add(cb);
    cb(this.getStatus());
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit() {
    const snapshot = this.getStatus();
    for (const cb of this.listeners) {
      try {
        cb(snapshot);
      } catch {
        // Isolate listener errors
      }
    }
  }

  async enqueue(op: Omit<OfflineOperation, 'id' | 'createdAt' | 'attempts' | 'status'>, id=makeOpId()): Promise<OfflineOperation> {
    return this.exclusive(()=>this.append(op,id));
  }

  private async append(op:Omit<OfflineOperation,'id'|'createdAt'|'attempts'|'status'>,id:string) {
    if (this.queue.length >= this.maxQueueSize) {
      throw new Error(`Offline queue limit (${this.maxQueueSize}) reached`);
    }
    const entry: OfflineOperation = {
      ...op,
      id,
      createdAt: new Date().toISOString(),
      attempts: 0,
      status: 'pending',
    };
    this.queue.push(entry);
    await this.persist();
    this.emit();
    return entry;
  }

  async cacheRead(key: string, data: unknown): Promise<void> {
    if (!this.enabled) return;
    await this.adapter.saveCache(this.namespace, key, data);
  }

  async getCachedRead<T = unknown>(key: string): Promise<T | null> {
    if (!this.enabled) return null;
    return (await this.adapter.loadCache(this.namespace, key)) as T | null;
  }

  async sync(): Promise<{ synced: number; conflicts: number; remaining: number }> {
    return this.exclusive(()=>this.drain());
  }

  private async drain() {
    if (!this.enabled || this.syncing || !this.online) {
      return { synced: 0, conflicts: this.getConflicts().length, remaining: this.getPendingOperations().length };
    }
    this.syncing = true;
    this.emit();

    const epoch = this.epoch;
    try {
    let synced = 0;
    const nextQueue: OfflineOperation[] = [];
    const batch = [...this.queue];
    for (const op of batch) {
      if (epoch !== this.epoch) break;
      if (op.status === 'conflict') {
        nextQueue.push(op);
        continue;
      }
      try {
        const res = await this.executor.executeOperation(op);
        if (res.ok) {
          // Only remove from queue AFTER valid server acknowledgment
          synced++;
        } else if (res.conflict) {
          // Never silently overwrite conflicting server records
          nextQueue.push({
            ...op,
            attempts: op.attempts + 1,
            status: 'conflict',
            lastError: res.error ?? 'Version conflict detected',
            serverRow: res.serverRow,
          });
        } else {
          nextQueue.push({
            ...op,
            attempts: op.attempts + 1,
            lastError: res.error ?? 'Sync failed',
          });
        }
      } catch (err: any) {
        nextQueue.push({
          ...op,
          attempts: op.attempts + 1,
          lastError: err?.message ?? 'Network unavailable',
        });
      }
    }

    if (epoch !== this.epoch) return {synced,conflicts:0,remaining:0};
    this.queue = nextQueue.concat(this.queue.slice(batch.length));
    await this.persist();
    if (epoch === this.epoch && synced > 0) this.lastSyncedAt = new Date().toISOString();

    return {
      synced,
      conflicts: this.getConflicts().length,
      remaining: this.getPendingOperations().length,
    };
    } finally { this.syncing = false; this.emit(); }
  }

  async retry(): Promise<{ synced: number; conflicts: number; remaining: number }> {
    return this.sync();
  }

  async resolveConflict(opId: string, resolution: 'keep_server' | 'force_local'): Promise<boolean> {
    const resolved=await this.exclusive(()=>this.resolveEntry(opId,resolution));
    if (resolved && resolution==='force_local' && this.online) await this.sync();
    return resolved;
  }

  private async resolveEntry(opId:string,resolution:'keep_server'|'force_local') {
    if (this.syncing) return false;
    const idx = this.queue.findIndex((o) => o.id === opId && o.status === 'conflict');
    if (idx < 0) return false;
    if (resolution === 'keep_server') {
      this.queue.splice(idx, 1);
    } else {
      const target = this.queue[idx];
      this.queue[idx] = {
        ...target,
        status: 'pending',
        expectedUpdatedAt: undefined,
        serverRow: undefined,
        lastError: undefined,
      };
    }
    await this.persist();
    this.emit();

    return true;
  }

  async clearAccountData(): Promise<void> {
    this.epoch++;
    this.queue = [];
    const adapter = this.adapter, ns = this.namespace;
    const clear = this.writes.then(async () =>
      adapter instanceof IndexedDbOfflineAdapter && typeof navigator!=='undefined' && navigator.locks
        ? await navigator.locks.request('sw-offline-'+ns,()=>adapter.clearNamespace(ns))
        : adapter.clearNamespace(ns));
    this.writes = clear.catch(() => {});
    await clear;
    this.emit();
  }
}

