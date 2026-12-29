export interface QueryResponse<T = Record<string, unknown>> {
  data: T[];
  count?: number;
  total?: number;
}

export class QueryBuilder<T = Record<string, unknown>> {
  private filters: string[] = [];
  private selectCols = '*';
  private orderClause = '';
  private limitVal?: number;
  private offsetVal?: number;
  private countMode?: 'exact';
  private includeTables: string[] = [];

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly getToken: () => string | undefined,
    private readonly table: string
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

  ilike(col: string, pattern: string) {
    this.filters.push(`${encodeURIComponent(col)}=ilike.${encodeURIComponent(pattern)}`);
    return this;
  }

  in(col: string, values: Array<string | number>) {
    this.filters.push(`${encodeURIComponent(col)}=in.(${values.map(String).join(',')})`);
    return this;
  }

  order(col: string, ascending = true) {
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

  include(...tables: string[]) {
    this.includeTables.push(...tables);
    return this;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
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

  async execute(): Promise<QueryResponse<T>> {
    const res = await fetch(`${this.baseUrl}/v1/rest/${this.table}${this.buildQueryString()}`, {
      headers: this.headers(),
    });
    const json = (await res.json()) as QueryResponse<T> & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `Query failed (${res.status})`);
    return json;
  }

  async insert(rows: Partial<T> | Partial<T>[]): Promise<QueryResponse<T>> {
    const res = await fetch(`${this.baseUrl}/v1/rest/${this.table}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(rows),
    });
    const json = (await res.json()) as QueryResponse<T> & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `Insert failed (${res.status})`);
    return json;
  }

  async upsert(rows: Partial<T> | Partial<T>[], onConflict: string): Promise<QueryResponse<T>> {
    const res = await fetch(
      `${this.baseUrl}/v1/rest/${this.table}?on_conflict=${encodeURIComponent(onConflict)}`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(rows),
      }
    );
    const json = (await res.json()) as QueryResponse<T> & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `Upsert failed (${res.status})`);
    return json;
  }

  async update(values: Partial<T>): Promise<QueryResponse<T>> {
    const res = await fetch(`${this.baseUrl}/v1/rest/${this.table}${this.buildQueryString()}`, {
      method: 'PATCH',
      headers: this.headers(),
      body: JSON.stringify(values),
    });
    const json = (await res.json()) as QueryResponse<T> & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `Update failed (${res.status})`);
    return json;
  }

  async delete(): Promise<QueryResponse<T>> {
    const res = await fetch(`${this.baseUrl}/v1/rest/${this.table}${this.buildQueryString()}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    const json = (await res.json()) as QueryResponse<T> & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `Delete failed (${res.status})`);
    return json;
  }

  /**
   * Reactive live sync (Convex-style): emits initial rows, listens for WebSocket
   * db_change events, and falls back to HTTP polling on serverless hosts.
   */
  subscribe(onData: (rows: T[]) => void, pollIntervalMs = 5000): () => void {
    let closed = false;
    const refresh = () => {
      if (closed) return;
      this.execute()
        .then((r) => {
          if (!closed) onData(r.data);
        })
        .catch(() => {});
    };

    refresh();

    let ws: WebSocket | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const startPolling = () => {
      if (!pollTimer && !closed) pollTimer = setInterval(refresh, pollIntervalMs);
    };
    // Protected tables do not publish row changes to sockets opened with a public key.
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
  private currentUser?: unknown;
  private readonly cleanUrl: string;

  constructor(url: string, private readonly apiKey: string) {
    this.cleanUrl = url.replace(/\/$/, '');
  }

  setAccessToken(token: string | undefined) {
    this.accessToken = token;
  }

  setSession(session: { accessToken?: string; refreshToken?: string; user?: unknown } | null) {
    if (!session) {
      this.accessToken = undefined;
      this.refreshToken = undefined;
      this.currentUser = undefined;
      return;
    }
    this.accessToken = session.accessToken;
    this.refreshToken = session.refreshToken;
    this.currentUser = session.user;
  }

  from<T = Record<string, unknown>>(table: string) {
    return new QueryBuilder<T>(this.cleanUrl, this.apiKey, () => this.accessToken, table);
  }

  auth = {
    signUp: async (payload: {
      email: string;
      password: string;
      metadata?: Record<string, unknown>;
    }) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        user?: unknown;
        accessToken?: string;
        refreshToken?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? 'Signup failed');
      this.setSession(json);
      return json;
    },

    signInWithPassword: async (payload: { email: string; password: string }) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        user?: unknown;
        accessToken?: string;
        refreshToken?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? 'Login failed');
      this.setSession(json);
      return json;
    },

    signInWithOtp: async (payload: {
      email?: string;
      phone?: string;
      purpose?: 'login' | 'signup' | 'verify_email' | 'verify_phone' | 'reset' | 'change_email' | 'change_phone';
    }) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        challengeId?: string;
        channel?: 'email' | 'sms';
        expiresInSeconds?: number;
        resendCooldownSeconds?: number;
        deliveryStatus?: string;
        message?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.message ?? json.error ?? 'OTP request failed');
      return json;
    },

    verifyOtp: async (payload: {
      email?: string;
      phone?: string;
      code: string;
      purpose?: 'login' | 'signup' | 'verify_email' | 'verify_phone' | 'reset' | 'change_email' | 'change_phone';
    }) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        verified?: boolean;
        user?: unknown;
        accessToken?: string;
        refreshToken?: string;
        sessionId?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? 'OTP verification failed');
      this.setSession(json);
      return json;
    },

    resend: async (payload: {
      email?: string;
      phone?: string;
      purpose?: 'login' | 'signup' | 'verify_email' | 'verify_phone' | 'reset' | 'change_email' | 'change_phone';
    }) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/otp/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        challengeId?: string;
        deliveryStatus?: string;
        message?: string;
        retryAfterSeconds?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(json.message ?? json.error ?? 'OTP resend failed');
      return json;
    },

    getSession: () => {
      if (!this.accessToken) return { session: null };
      return {
        session: {
          accessToken: this.accessToken,
          refreshToken: this.refreshToken,
          user: this.currentUser ?? null,
        },
      };
    },

    refreshSession: async (overrideRefreshToken?: string) => {
      const tokenToUse = overrideRefreshToken ?? this.refreshToken;
      if (!tokenToUse) throw new Error('No refresh token available');
      const res = await fetch(`${this.cleanUrl}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ refreshToken: tokenToUse }),
      });
      const json = (await res.json()) as {
        user?: unknown;
        accessToken?: string;
        refreshToken?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? 'Session refresh failed');
      this.setSession(json);
      return json;
    },

    signOut: async () => {
      const token = this.accessToken;
      this.setSession(null);
      if (!token) return { signedOut: true };
      const res = await fetch(`${this.cleanUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          Authorization: `Bearer ${token}`,
        },
      });
      const json = (await res.json()) as { signedOut?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Sign out failed');
      return json;
    },

    getUser: async () => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/me`, {
        headers: {
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
      });
      const json = (await res.json()) as { user?: unknown; error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Failed to fetch user');
      if (json.user) this.currentUser = json.user;
      return json;
    },

    updatePassword: async (payload: { currentPassword: string; newPassword: string }) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/password`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}),
        },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as { updated?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Password update failed');
      return json;
    },

    signInWithGoogleToken: async (idToken: string) => {
      const res = await fetch(`${this.cleanUrl}/v1/auth/google/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ idToken }),
      });
      const json = (await res.json()) as {
        user?: unknown;
        accessToken?: string;
        refreshToken?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? 'Google sign-in failed');
      this.setSession(json);
      return json;
    },

    signInWithOAuth: (opts: { provider: 'google'; redirectTo?: string }) => {
      const url = `${this.cleanUrl}/v1/auth/google?apiKey=${encodeURIComponent(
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
      const res = await fetch(`${this.cleanUrl}/v1/realtime/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ userIds }),
      });
      const result = await res.json() as { room?: { id: string; channel: string }; error?: string };
      if (!res.ok || !result.room) throw new Error(result.error ?? 'Could not create private room');
      return result.room;
    },
    publish: async (channel: string, event: string, payload: unknown) => {
      const res = await fetch(`${this.cleanUrl}/v1/realtime/publish`, {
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
    fetchMessages: async (channel: string, limit = 50) => {
      const res = await fetch(
        `${this.cleanUrl}/v1/realtime/messages?channel=${encodeURIComponent(channel)}&limit=${limit}`,
        { headers: { 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) } }
      );
      return res.json();
    },
  };

  calls = {
    createRoom: async (name: string, type: 'audio' | 'video' = 'video') => {
      const res = await fetch(`${this.cleanUrl}/v1/calls/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ name, type }),
      });
      return res.json();
    },
    sendSignal: async (room: string, signalType: string, data: unknown, targetUserId = '') => {
      const res = await fetch(`${this.cleanUrl}/v1/calls/rooms/${room}/signal`, {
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
        const res = await fetch(`${this.cleanUrl}/v1/storage/buckets/${bucket}/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
          body: JSON.stringify({ path, contentBase64, mimeType }),
        });
        const json = (await res.json()) as { object?: unknown; error?: string };
        if (!res.ok) throw new Error(json.error ?? 'Upload failed');
        return json;
      },
      createSignedUrl: async (path: string, expiresInSeconds = 3600) => {
        const res = await fetch(`${this.cleanUrl}/v1/storage/buckets/${bucket}/sign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': this.apiKey, ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
          body: JSON.stringify({ path, expiresInSeconds }),
        });
        const json = (await res.json()) as { signedUrl?: string; token?: string; error?: string };
        if (!res.ok) throw new Error(json.error ?? 'Sign URL failed');
        return json;
      },
    }),
  };

  channel(channelName: string) {
    const wsUrl = this.cleanUrl.replace(/^http/, 'ws');
    const ws = new WebSocket(
      `${wsUrl}/v1/realtime?apiKey=${encodeURIComponent(this.apiKey)}&channel=${encodeURIComponent(
        channelName
      )}`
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

export function createClient(url: string, apiKey: string): StackwireClient {
  return new StackwireClient(url, apiKey);
}

export { StackwireClient as MySuperBaseClient, StackwireClient as SupabaseClient };
