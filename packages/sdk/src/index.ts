import {
  IndexedDbOfflineAdapter,
  makeOpId,
  MemoryOfflineAdapter,
  OfflineManager,
  type OfflineOperation,
  type OfflineStatus,
  type OfflineStorageAdapter,
} from './offline.js';

export type { OfflineOperation, OfflineStatus, OfflineStorageAdapter };
export { IndexedDbOfflineAdapter, MemoryOfflineAdapter, OfflineManager };

export interface StackwireError {
  message: string;
  status?: number;
  code?: string;
}

export interface QueryResponse<T = Record<string, unknown>> {
  data: T[] | T | null;
  error: StackwireError | null;
  count?: number;
  total?: number;
  queuedOffline?: boolean;
  operationId?: string;
}

export interface ClientOptions {
  compatibility?: 'stackwire' | 'supabase';
  offlineAdapter?: OfflineStorageAdapter;
  fetch?: typeof fetch;
}

export type AuthChangeEvent = 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED';

export class QueryBuilder<T = Record<string, unknown>> implements PromiseLike<QueryResponse<T>> {
  private filters: string[] = [];
  private selectCols = '*';
  private orderClause = '';
  private limitVal?: number;
  private offsetVal?: number;
  private countMode?: 'exact';
  private includeTables: string[] = [];
  private singleMode: 'none' | 'single' | 'maybeSingle' = 'none';
  private pendingExecution?: Promise<QueryResponse<T>>;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly getToken: () => string | undefined,
    private readonly table: string,
    private readonly opts: {
      compatibility: 'stackwire' | 'supabase';
      offline: OfflineManager;
      fetchImpl: typeof fetch;
    }
  ) {}

  select(columns = '*', opts?: { count?: 'exact' }) {
    this.selectCols = columns;
    if (opts?.count) this.countMode = opts.count;
    return this;
  }

  eq(col: string, val: string | number | boolean) {
    this.filters.push(`${encodeURIComponent(col)}=eq.${encodeURIComponent(String(val))}`);
    return this;
  }

  neq(col: string, val: string | number | boolean) {
    this.filters.push(`${encodeURIComponent(col)}=neq.${encodeURIComponent(String(val))}`);
    return this;
  }

  gt(col: string, val: string | number) {
    this.filters.push(`${encodeURIComponent(col)}=gt.${encodeURIComponent(String(val))}`);
    return this;
  }

  gte(col: string, val: string | number) {
    this.filters.push(`${encodeURIComponent(col)}=gte.${encodeURIComponent(String(val))}`);
    return this;
  }

  lt(col: string, val: string | number) {
    this.filters.push(`${encodeURIComponent(col)}=lt.${encodeURIComponent(String(val))}`);
    return this;
  }

  lte(col: string, val: string | number) {
    this.filters.push(`${encodeURIComponent(col)}=lte.${encodeURIComponent(String(val))}`);
    return this;
  }

  like(col: string, pattern: string) {
    this.filters.push(`${encodeURIComponent(col)}=like.${encodeURIComponent(pattern)}`);
    return this;
  }

  ilike(col: string, pattern: string) {
    this.filters.push(`${encodeURIComponent(col)}=ilike.${encodeURIComponent(pattern)}`);
    return this;
  }

  is(col: string, val: null | boolean) {
    this.filters.push(`${encodeURIComponent(col)}=is.${val === null ? 'null' : String(val)}`);
    return this;
  }

  in(col: string, values: Array<string | number>) {
    this.filters.push(`${encodeURIComponent(col)}=in.(${values.map(String).join(',')})`);
    return this;
  }

  order(col: string, optsOrAsc: boolean | { ascending?: boolean } = true) {
    const ascending = typeof optsOrAsc === 'boolean' ? optsOrAsc : (optsOrAsc.ascending ?? true);
    this.orderClause = `${col}.${ascending ? 'asc' : 'desc'}`;
    return this;
  }

  limit(n: number) {
    this.limitVal = n;
    return this;
  }

  offset(n: number) {
    this.offsetVal = n;
    return this;
  }

  range(from: number, to: number) {
    this.offsetVal = Math.max(0, from);
    this.limitVal = Math.max(1, to - from + 1);
    return this;
  }

  single() {
    this.singleMode = 'single';
    this.limitVal = 2;
    return this;
  }

  maybeSingle() {
    this.singleMode = 'maybeSingle';
    this.limitVal = 2;
    return this;
  }

  include(...tables: string[]) {
    this.includeTables.push(...tables);
    return this;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      ...(extra ?? {}),
    };
    const token = this.getToken();
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  private buildQueryString(): string {
    const parts = [...this.filters];
    if (this.selectCols !== '*') parts.push(`select=${encodeURIComponent(this.selectCols)}`);
    if (this.orderClause) parts.push(`order=${encodeURIComponent(this.orderClause)}`);
    if (this.limitVal !== undefined) parts.push(`limit=${this.limitVal}`);
    if (this.offsetVal !== undefined) parts.push(`offset=${this.offsetVal}`);
    if (this.countMode) parts.push(`count=${this.countMode}`);
    if (this.includeTables.length > 0) {
      parts.push(`include=${encodeURIComponent(this.includeTables.join(','))}`);
    }
    return parts.length > 0 ? `?${parts.join('&')}` : '';
  }

  private formatRows(rows: T[], count?: number, total?: number): QueryResponse<T> {
    if (this.singleMode === 'single') {
      if (rows.length !== 1) {
        const err: StackwireError = {
          message: rows.length === 0 ? 'Expected single row, found 0' : 'Expected single row, found multiple',
          code: 'PGRST116',
        };
        if (this.opts.compatibility === 'supabase') return { data: null, error: err };
        throw new Error(err.message);
      }
      return { data: rows[0], error: null, count, total };
    }
    if (this.singleMode === 'maybeSingle') {
      if (rows.length > 1) {
        const err: StackwireError = { message: 'Expected at most 1 row, found multiple', code: 'PGRST116' };
        if (this.opts.compatibility === 'supabase') return { data: null, error: err };
        throw new Error(err.message);
      }
      return { data: rows[0] ?? null, error: null, count, total };
    }
    return { data: rows, error: null, count, total };
  }

  /**
   * Executes the SELECT query once per builder instance.
   * Safe to call explicitly via `.execute()` OR implicitly via `await stackwire.from('t').select('*')`.
   */
  execute(): Promise<QueryResponse<T>> {
    if (this.pendingExecution) return this.pendingExecution;
    this.pendingExecution = this.runSelect();
    return this.pendingExecution;
  }

  then<TResult1 = QueryResponse<T>, TResult2 = never>(
    onfulfilled?: ((value: QueryResponse<T>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
  ): Promise<QueryResponse<T> | TResult> {
    return this.execute().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<QueryResponse<T>> {
    return this.execute().finally(onfinally);
  }

  private async runSelect(): Promise<QueryResponse<T>> {
    const qs = this.buildQueryString();
    const epoch=this.opts.offline.generation();
    let received=false;
    const cacheKey = `${this.table}${qs}`;
    try {
      if (this.opts.offline.isEnabled() && !this.opts.offline.isOnline()) {
        const cached = await this.opts.offline.getCachedRead<T[]>(cacheKey);
        return this.formatRows(cached ?? []);
      }
      const res = await this.opts.fetchImpl(`${this.baseUrl}/v1/rest/${this.table}${qs}`, {
        headers: this.headers(),
      });
      received=true;
      const json = (await res.json()) as { data?: T[]; count?: number; total?: number; error?: string; code?: string };
      if (!res.ok) {
        const err: StackwireError = { message: json.error ?? `Query failed (${res.status})`, status: res.status, code: json.code };
        if (this.opts.compatibility === 'supabase') return { data: null, error: err };
        throw new Error(err.message);
      }
      const rows = Array.isArray(json.data) ? json.data : [];
      if (epoch===this.opts.offline.generation() && this.opts.offline.isEnabled()) {
        await this.opts.offline.cacheRead(cacheKey, rows);
      }
      return this.formatRows(rows, json.count, json.total);
    } catch (e: any) {
      if (!received && epoch===this.opts.offline.generation() && this.opts.offline.isEnabled()) {
        const cached = await this.opts.offline.getCachedRead<T[]>(cacheKey);
        if (cached) return this.formatRows(cached);
      }
      if (this.opts.compatibility === 'supabase') {
        return { data: null, error: { message: e?.message ?? 'Network error' } };
      }
      throw e;
    }
  }

  async insert(rows: Partial<T> | Partial<T>[]): Promise<QueryResponse<T>> {
    if (this.opts.offline.isEnabled() && !this.opts.offline.isOnline()) {
      const op = await this.opts.offline.enqueue({ kind: 'insert', table: this.table, payload: rows });
      return { data: (Array.isArray(rows) ? rows : [rows]) as T[], error: null, queuedOffline: true, operationId: op.id };
    }
    const epoch=this.opts.offline.generation();
    const operationId=makeOpId();
    let received=false;
    try {
      const res = await this.opts.fetchImpl(`${this.baseUrl}/v1/rest/${this.table}`, {
        method: 'POST',
        headers: this.headers(this.opts.offline.isEnabled()?{'x-idempotency-key':operationId}:{}),
        body: JSON.stringify(rows),
      });
      received=true;
      const json = (await res.json()) as { data?: T[]; error?: string; code?: string };
      if (!res.ok) {
        const err: StackwireError = { message: json.error ?? `Insert failed (${res.status})`, status: res.status, code: json.code };
        if (this.opts.compatibility === 'supabase') return { data: null, error: err };
        throw new Error(err.message);
      }
      return { data: json.data ?? [], error: null };
    } catch (e: any) {
      if (!received && epoch===this.opts.offline.generation() && this.opts.offline.isEnabled()) {
        const op = await this.opts.offline.enqueue({ kind: 'insert', table: this.table, payload: rows },operationId);
        return { data: (Array.isArray(rows) ? rows : [rows]) as T[], error: null, queuedOffline: true, operationId: op.id };
      }
      if (this.opts.compatibility === 'supabase') return { data: null, error: { message: e?.message ?? 'Insert failed' } };
      throw e;
    }
  }

  async upsert(rows: Partial<T> | Partial<T>[], onConflict: string | { onConflict: string }): Promise<QueryResponse<T>> {
    const conflictCol = typeof onConflict === 'string' ? onConflict : onConflict.onConflict;
    const res = await this.opts.fetchImpl(
      `${this.baseUrl}/v1/rest/${this.table}?on_conflict=${encodeURIComponent(conflictCol)}`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(rows),
      }
    );
    const json = (await res.json()) as { data?: T[]; error?: string; code?: string };
    if (!res.ok) {
      const err: StackwireError = { message: json.error ?? `Upsert failed (${res.status})`, status: res.status, code: json.code };
      if (this.opts.compatibility === 'supabase') return { data: null, error: err };
      throw new Error(err.message);
    }
    return { data: json.data ?? [], error: null };
  }

  async update(values: Partial<T>, opts?: { expectedUpdatedAt?: string }): Promise<QueryResponse<T>> {
    const qs = this.buildQueryString();
    if (this.opts.offline.isEnabled() && !this.opts.offline.isOnline()) {
      const op = await this.opts.offline.enqueue({
        kind: 'update',
        table: this.table,
        queryString: qs,
        payload: values,
        expectedUpdatedAt: opts?.expectedUpdatedAt,
      });
      return { data: [values as T], error: null, queuedOffline: true, operationId: op.id };
    }
    const extraHeaders: Record<string, string> = {};
    if (opts?.expectedUpdatedAt) extraHeaders['x-expected-updated-at'] = opts.expectedUpdatedAt;
    const epoch=this.opts.offline.generation();
    let received=false;
    try {
      const res = await this.opts.fetchImpl(`${this.baseUrl}/v1/rest/${this.table}${qs}`, {
        method: 'PATCH',
        headers: this.headers(extraHeaders),
        body: JSON.stringify(values),
      });
      received=true;
      const json = (await res.json()) as { data?: T[]; error?: string; code?: string };
      if (!res.ok) {
        const err: StackwireError = { message: json.error ?? `Update failed (${res.status})`, status: res.status, code: json.code };
        if (this.opts.compatibility === 'supabase') return { data: null, error: err };
        throw new Error(err.message);
      }
      return { data: json.data ?? [], error: null };
    } catch (e: any) {
      if (!received && epoch===this.opts.offline.generation() && this.opts.offline.isEnabled()) {
        const op = await this.opts.offline.enqueue({
          kind: 'update',
          table: this.table,
          queryString: qs,
          payload: values,
          expectedUpdatedAt: opts?.expectedUpdatedAt,
        });
        return { data: [values as T], error: null, queuedOffline: true, operationId: op.id };
      }
      if (this.opts.compatibility === 'supabase') return { data: null, error: { message: e?.message ?? 'Update failed' } };
      throw e;
    }
  }

  async delete(): Promise<QueryResponse<T>> {
    const qs = this.buildQueryString();
    if (this.opts.offline.isEnabled() && !this.opts.offline.isOnline()) {
      const op = await this.opts.offline.enqueue({ kind: 'delete', table: this.table, queryString: qs });
      return { data: [], error: null, queuedOffline: true, operationId: op.id };
    }
    const res = await this.opts.fetchImpl(`${this.baseUrl}/v1/rest/${this.table}${qs}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    const json = (await res.json()) as { data?: T[]; error?: string; code?: string };
    if (!res.ok) {
      const err: StackwireError = { message: json.error ?? `Delete failed (${res.status})`, status: res.status, code: json.code };
      if (this.opts.compatibility === 'supabase') return { data: null, error: err };
      throw new Error(err.message);
    }
    return { data: json.data ?? [], error: null };
  }

  subscribe(onData: (rows: T[]) => void, pollIntervalMs = 5000): () => void {
    let closed = false;
    const refresh = () => {
      if (closed) return;
      this.pendingExecution = undefined;
      this.execute()
        .then((r) => {
          if (!closed && Array.isArray(r.data)) onData(r.data);
        })
        .catch(() => {});
    };

    refresh();

    let ws: WebSocket | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const startPolling = () => {
      if (!pollTimer && !closed) pollTimer = setInterval(refresh, pollIntervalMs);
    };
    if (this.getToken()) startPolling();

    if (typeof WebSocket !== 'undefined') {
      try {
        const wsUrl = this.baseUrl.replace(/^http/, 'ws');
        ws = new WebSocket(
          `${wsUrl}/v1/realtime?apiKey=${encodeURIComponent(this.apiKey)}&channel=${encodeURIComponent(
            `table:${this.table}`
          )}`
        );
        ws.onmessage = () => refresh();
        ws.onerror = startPolling;
        ws.onclose = startPolling;
      } catch {
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      closed = true;
      if (ws) ws.close();
      if (pollTimer) clearInterval(pollTimer);
    };
  }
}

export class StackwireClient {
  private accessToken?: string;
  private refreshToken?: string;
  private currentUser?: any;
  private readonly cleanUrl: string;
  private readonly compatibility: 'stackwire' | 'supabase';
  private readonly fetchImpl: typeof fetch;
  private authListeners = new Set<(event: AuthChangeEvent, session: any) => void>();
  public readonly offline: OfflineManager;

  constructor(url: string, private readonly apiKey: string, options: ClientOptions = {}) {
    this.cleanUrl = url.replace(/\/$/, '');
    this.compatibility = options.compatibility ?? 'stackwire';
    this.fetchImpl = options.fetch ?? fetch;
    this.offline = new OfflineManager(
      {
        executeOperation: (op) => this.executeOfflineOperation(op),
      },
      options.offlineAdapter
    );
    this.offline.setNamespace(`proj_${apiKey.slice(-12)}`);
  }

  private async executeOfflineOperation(op: OfflineOperation) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      'x-idempotency-key': op.id,
      ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
      ...(op.expectedUpdatedAt ? { 'x-expected-updated-at': op.expectedUpdatedAt } : {}),
    };
    if (op.kind === 'insert' && op.table) {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/rest/${op.table}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(op.payload),
      });
      const json = (await res.json()) as any;
      return res.ok ? { ok: true } : { ok: false, error: json.error ?? `HTTP ${res.status}` };
    }
    if (op.kind === 'update' && op.table) {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/rest/${op.table}${op.queryString ?? ''}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(op.payload),
      });
      const json = (await res.json()) as any;
      if (res.status === 409 && json.code === 'version_conflict') {
        return { ok: false, conflict: true, serverRow: json.serverRow, error: json.error };
      }
      return res.ok ? { ok: true } : { ok: false, error: json.error ?? `HTTP ${res.status}` };
    }
    if (op.kind === 'delete' && op.table) {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/rest/${op.table}${op.queryString ?? ''}`, {
        method: 'DELETE',
        headers,
      });
      const json = (await res.json()) as any;
      return res.ok ? { ok: true } : { ok: false, error: json.error ?? `HTTP ${res.status}` };
    }
    if (op.kind === 'storage_upload' && op.bucket && op.path) {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/storage/buckets/${op.bucket}/upload`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          path: op.path,
          contentBase64: op.payload,
          mimeType: op.mimeType ?? 'application/octet-stream',
        }),
      });
      const json = (await res.json()) as any;
      return res.ok ? { ok: true } : { ok: false, error: json.error ?? `HTTP ${res.status}` };
    }
    return { ok: false, error: 'Unsupported offline operation' };
  }

  private emitAuth(event: AuthChangeEvent) {
    const sess = this.auth.getSession().session;
    for (const cb of this.authListeners) {
      try {
        cb(event, sess);
      } catch {
        // Ignore listener errors
      }
    }
  }

  setAccessToken(token: string | undefined) {
    this.accessToken = token;
  }

  setSession(session: { accessToken?: string; refreshToken?: string; user?: any } | null, event?: AuthChangeEvent) {
    if (!session) {
      this.accessToken = undefined;
      this.refreshToken = undefined;
      this.currentUser = undefined;
      this.offline.setNamespace(`proj_${this.apiKey.slice(-12)}_anon`);
      if (event) this.emitAuth(event);
      return;
    }
    this.accessToken = session.accessToken;
    this.refreshToken = session.refreshToken;
    this.currentUser = session.user;
    if (session.user?.id) {
      this.offline.setNamespace(`proj_${this.apiKey.slice(-12)}_${String(session.user.id).slice(0, 12)}`);
    }
    if (event) this.emitAuth(event);
  }

  from<T = Record<string, unknown>>(table: string) {
    return new QueryBuilder<T>(this.cleanUrl, this.apiKey, () => this.accessToken, table, {
      compatibility: this.compatibility,
      offline: this.offline,
      fetchImpl: this.fetchImpl,
    });
  }

  async rpc<T = unknown>(fnName: string, params: Record<string, unknown> = {}): Promise<{ data: T | null; error: StackwireError | null }> {
    const res = await this.fetchImpl(`${this.cleanUrl}/v1/functions/${encodeURIComponent(fnName)}/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
      },
      body: JSON.stringify(params),
    });
    const json = (await res.json()) as any;
    if (!res.ok) {
      const err: StackwireError = { message: json.error ?? `RPC failed (${res.status})`, status: res.status };
      if (this.compatibility === 'supabase') return { data: null, error: err };
      throw new Error(err.message);
    }
    return { data: (json.result ?? json) as T, error: null };
  }

  auth = {
    onAuthStateChange: (cb: (event: AuthChangeEvent, session: any) => void) => {
      this.authListeners.add(cb);
      return {
        data: {
          subscription: {
            unsubscribe: () => {
              this.authListeners.delete(cb);
            },
          },
        },
      };
    },

    signUp: async (payload: { email: string; password: string; metadata?: Record<string, unknown> }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Signup failed', status: res.status, code: json.code } };
        throw new Error(json.error ?? 'Signup failed');
      }
      if (json.accessToken) this.setSession(json, 'SIGNED_IN');
      return { ...json, data: json, error: null };
    },

    signInWithPassword: async (payload: { email: string; password: string; totpCode?: string; recoveryCode?: string }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Login failed', status: res.status, code: json.code } };
        throw new Error(json.error ?? 'Login failed');
      }
      if (json.accessToken) this.setSession(json, 'SIGNED_IN');
      return { ...json, data: json, error: null };
    },

    verifyMfaChallenge: async (payload: { mfaChallengeToken: string; code: string }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/mfa/challenge/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'MFA verification failed', status: res.status } };
        throw new Error(json.error ?? 'MFA verification failed');
      }
      if (json.accessToken) this.setSession(json, 'SIGNED_IN');
      return { ...json, data: json, error: null };
    },

    signInAnonymously: async () => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/anonymous`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({}),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Anonymous sign-in failed', status: res.status, code: json.code } };
        throw new Error(json.error ?? 'Anonymous sign-in failed');
      }
      if (json.accessToken) this.setSession(json, 'SIGNED_IN');
      return { ...json, data: json, error: null };
    },

    signInWithOtp: async (payload: {
      email?: string;
      phone?: string;
      purpose?: 'login' | 'signup' | 'verify_email' | 'verify_phone' | 'reset' | 'change_email' | 'change_phone';
    }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.message ?? json.error ?? 'OTP request failed', status: res.status, code: json.code } };
        throw new Error(json.message ?? json.error ?? 'OTP request failed');
      }
      return { ...json, data: json, error: null };
    },

    verifyOtp: async (payload: {
      email?: string;
      phone?: string;
      code: string;
      purpose?: 'login' | 'signup' | 'verify_email' | 'verify_phone' | 'reset' | 'change_email' | 'change_phone';
    }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'OTP verification failed', status: res.status, code: json.code } };
        throw new Error(json.error ?? 'OTP verification failed');
      }
      if (json.accessToken) this.setSession(json, 'SIGNED_IN');
      return { ...json, data: json, error: null };
    },

    resend: async (payload: {
      email?: string;
      phone?: string;
      purpose?: 'login' | 'signup' | 'verify_email' | 'verify_phone' | 'reset' | 'change_email' | 'change_phone';
    }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/otp/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.message ?? json.error ?? 'OTP resend failed', status: res.status } };
        throw new Error(json.message ?? json.error ?? 'OTP resend failed');
      }
      return { ...json, data: json, error: null };
    },

    getSession: () => {
      if (!this.accessToken) return { session: null, data: { session: null }, error: null };
      const session = {
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        user: this.currentUser ?? null,
      };
      return { session, data: { session }, error: null };
    },

    refreshSession: async (overrideRefreshToken?: string) => {
      const tokenToUse = overrideRefreshToken ?? this.refreshToken;
      if (!tokenToUse) throw new Error('No refresh token available');
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ refreshToken: tokenToUse }),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Session refresh failed', status: res.status } };
        throw new Error(json.error ?? 'Session refresh failed');
      }
      this.setSession(json, 'TOKEN_REFRESHED');
      return { ...json, data: json, error: null };
    },

    signOut: async () => {
      const token = this.accessToken;
      if (this.offline.isEnabled()) {
        await this.offline.clearAccountData();
      }
      this.setSession(null, 'SIGNED_OUT');
      if (!token) return { signedOut: true, error: null };
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: { 'x-api-key': this.apiKey, Authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { error: { message: json.error ?? 'Sign out failed', status: res.status } };
        throw new Error(json.error ?? 'Sign out failed');
      }
      return { ...json, error: null };
    },

    getUser: async () => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/me`, {
        headers: {
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: { user: null }, error: { message: json.error ?? 'Failed to fetch user', status: res.status } };
        throw new Error(json.error ?? 'Failed to fetch user');
      }
      if (json.user) this.currentUser = json.user;
      return { ...json, data: { user: json.user }, error: null };
    },

    updatePassword: async (payload: { currentPassword: string; newPassword: string }) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/password`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as any;
      if (!res.ok) throw new Error(json.error ?? 'Password update failed');
      this.emitAuth('USER_UPDATED');
      return { ...json, error: null };
    },

    updateUser: async (payload: { currentPassword?: string; password?: string }) => {
      if (payload.password && payload.currentPassword) {
        return this.auth.updatePassword({ currentPassword: payload.currentPassword, newPassword: payload.password });
      }
      return { data: { user: this.currentUser ?? null }, error: null };
    },

    resetPasswordForEmail: async (email: string) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/request-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ email }),
      });
      const json = (await res.json()) as any;
      if (!res.ok) {
        if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Password reset failed', status: res.status } };
        throw new Error(json.error ?? 'Password reset failed');
      }
      return { data: json, error: null };
    },

    signInWithGoogleToken: async (idToken: string) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/auth/google/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ idToken }),
      });
      const json = (await res.json()) as any;
      if (!res.ok) throw new Error(json.error ?? 'Google sign-in failed');
      if (json.accessToken) this.setSession(json, 'SIGNED_IN');
      return json;
    },

    signInWithOAuth: (opts: { provider: 'google' | 'github' | 'apple' | 'microsoft'; redirectTo?: string }) => {
      const url = `${this.cleanUrl}/v1/auth/oauth/${opts.provider}?apiKey=${encodeURIComponent(
        this.apiKey
      )}&redirectTo=${encodeURIComponent(opts.redirectTo ?? '')}`;
      if (typeof window !== 'undefined') {
        window.location.href = url;
      }
      return { url };
    },
  };

  realtime = {
    createPrivateRoom: async (userIds: string[]) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/realtime/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ userIds }),
      });
      const result = (await res.json()) as { room?: { id: string; channel: string }; error?: string };
      if (!res.ok || !result.room) throw new Error(result.error ?? 'Could not create private room');
      return result.room;
    },

    publish: async (channel: string, event: string, payload: unknown) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/realtime/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
        body: JSON.stringify({ channel, event, payload }),
      });
      return res.json();
    },

    fetchMessages: async (channel: string, limit = 50, after?: number) => {
      const afterPart = after !== undefined ? `&after=${after}` : '';
      const res = await this.fetchImpl(
        `${this.cleanUrl}/v1/realtime/messages?channel=${encodeURIComponent(channel)}&limit=${limit}${afterPart}`,
        { headers: { 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) } }
      );
      return res.json();
    },

    trackPresence: async (channel: string, clientId: string, state: Record<string, unknown> = {}) => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/realtime/presence`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
        body: JSON.stringify({ channel, clientId, state }),
      });
      return res.json();
    },

    getPresence: async (channel: string) => {
      const res = await this.fetchImpl(
        `${this.cleanUrl}/v1/realtime/presence?channel=${encodeURIComponent(channel)}`,
        { headers: { 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) } }
      );
      return res.json();
    },

    /**
     * Distributed realtime subscription using SSE with cursor-based HTTP polling fallback.
     * Works reliably across Vercel serverless instances without manual refresh.
     */
    subscribe: (
      channel: string,
      onMessage: (msg: any) => void,
      opts?: { onTransportChange?: (transport: 'sse' | 'polling' | 'reconnecting' | 'offline') => void; pollIntervalMs?: number; after?: number }
    ) => {
      let closed = false;
      let cursor = opts?.after ?? 0;
      let polling = false;
      const seenIds = new Set<string>();
      let es: EventSource | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const deliver = (msg: any) => {
        if (!msg || closed || (typeof msg.seq === 'number' && msg.seq <= cursor)) return;
        if (seenIds.size >= 1024) seenIds.delete(seenIds.values().next().value!);
        if (msg.id && seenIds.has(msg.id)) return;
        if (msg.id) seenIds.add(msg.id);
        if (typeof msg.seq === 'number' && msg.seq > cursor) cursor = msg.seq;
        onMessage(msg);
      };

      const startPolling = () => {
        if (pollTimer || closed) return;
        opts?.onTransportChange?.('polling');
        const poll = async () => {
          if (closed || polling) return;
          polling = true;
          try {
            const res = (await this.realtime.fetchMessages(channel, 50, cursor)) as { messages?: any[]; nextCursor?: number };
            if (closed) return;
            if (!Array.isArray(res.messages)) throw new Error('Message history unavailable');
            opts?.onTransportChange?.('polling');
            for (const m of res.messages) deliver(m);
            if (typeof res.nextCursor === 'number' && res.nextCursor > cursor) cursor = res.nextCursor;
          } catch {
            if (!closed) opts?.onTransportChange?.('reconnecting');
          } finally { polling = false; }
        };
        void poll();
        pollTimer = setInterval(poll, opts?.pollIntervalMs ?? 2000);
      };

      if (!this.accessToken && this.apiKey.startsWith('msb_anon') && typeof EventSource !== 'undefined') {
        const connectSse = () => {
          if (closed) return;
          const url = `${this.cleanUrl}/v1/realtime/stream?apiKey=${encodeURIComponent(this.apiKey)}&channel=${encodeURIComponent(channel)}&after=${cursor}`;
          es = new EventSource(url);
          es.addEventListener('connected', () => opts?.onTransportChange?.('sse'));
          es.addEventListener('message', (ev: any) => {
            try {
              deliver(JSON.parse(String(ev.data)));
            } catch {
              // Ignore malformed JSON
            }
          });
          es.addEventListener('reconnect', () => {
            es?.close();
            if (!closed) setTimeout(connectSse, 250);
          });
          es.onerror = () => {
            es?.close();
            es = null;
            startPolling();
          };
        };
        connectSse();
      } else {
        startPolling();
      }

      return () => {
        closed = true;
        es?.close();
        if (pollTimer) clearInterval(pollTimer);
      };
    },
  };

  calls = {
    createRoom: async (name: string, type: 'audio' | 'video' = 'video') => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/calls/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ name, type }),
      });
      return res.json();
    },
    sendSignal: async (room: string, signalType: string, data: unknown, targetUserId = '') => {
      const res = await this.fetchImpl(`${this.cleanUrl}/v1/calls/rooms/${room}/signal`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
        body: JSON.stringify({ signalType, data, targetUserId }),
      });
      return res.json();
    },
  };

  storage = {
    from: (bucket: string) => ({
      upload: async (path: string, contentBase64: string, mimeType = 'application/octet-stream') => {
        if (this.offline.isEnabled() && !this.offline.isOnline()) {
          const op = await this.offline.enqueue({
            kind: 'storage_upload',
            bucket,
            path,
            mimeType,
            payload: contentBase64,
          });
          return { object: { path, bucket, queuedOffline: true }, operationId: op.id, error: null };
        }
        const res = await this.fetchImpl(`${this.cleanUrl}/v1/storage/buckets/${bucket}/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
          body: JSON.stringify({ path, contentBase64, mimeType }),
        });
        const json = (await res.json()) as any;
        if (!res.ok) {
          if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Upload failed', status: res.status } };
          throw new Error(json.error ?? 'Upload failed');
        }
        return { ...json, data: json.object ?? json, error: null };
      },
      createSignedUrl: async (path: string, expiresInSeconds = 3600) => {
        const res = await this.fetchImpl(`${this.cleanUrl}/v1/storage/buckets/${bucket}/sign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
          body: JSON.stringify({ path, expiresInSeconds }),
        });
        const json = (await res.json()) as any;
        if (!res.ok) {
          if (this.compatibility === 'supabase') return { data: null, error: { message: json.error ?? 'Sign URL failed', status: res.status } };
          throw new Error(json.error ?? 'Sign URL failed');
        }
        return { ...json, data: json, error: null };
      },
      move: async (fromPath: string, toPath: string) => {
        const res = await this.fetchImpl(`${this.cleanUrl}/v1/storage/buckets/${bucket}/move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
          body: JSON.stringify({ fromPath, toPath }),
        });
        const json = (await res.json()) as any;
        if (!res.ok) throw new Error(json.error ?? 'Move failed');
        return { ...json, error: null };
      },
      remove: async (paths: string[]) => {
        const removed: string[] = [];
        for (const p of paths) {
          const res = await this.fetchImpl(`${this.cleanUrl}/v1/storage/buckets/${bucket}/objects/${p}`, {
            method: 'DELETE',
            headers: { 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
          });
          if (res.ok) removed.push(p);
        }
        return { data: removed, error: null };
      },
    }),
  };

  channel(channelName: string) {
    const wsUrl = this.cleanUrl.replace(/^http/, 'ws');
    const ws = new WebSocket(
      `${wsUrl}/v1/realtime?apiKey=${encodeURIComponent(this.apiKey)}&channel=${encodeURIComponent(channelName)}`
    );
    const listeners: Array<(msg: any) => void> = [];
    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data));
        listeners.forEach((fn) => fn(parsed));
      } catch {
        // Ignore non-JSON frames
      }
    };
    return {
      onMessage: (cb: (msg: any) => void) => {
        listeners.push(cb);
      },
      send: (event: string, payload: unknown) => {
        ws.send(JSON.stringify({ type: 'broadcast', channel: channelName, event, payload }));
      },
      close: () => ws.close(),
    };
  }
}

export function createClient(url: string, apiKey: string, options?: ClientOptions): StackwireClient {
  return new StackwireClient(url, apiKey, options);
}

export { StackwireClient as MySuperBaseClient, StackwireClient as SupabaseClient };

