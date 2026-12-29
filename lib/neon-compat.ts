import { Pool } from "pg";
import dns from "dns";
import { createClient as createSupabaseJsClient } from "@supabase/supabase-js";
import { unstable_cache } from "next/cache";

const DEFAULT_SUPABASE_URL = "https://uzmskxruuvfgokststox.supabase.co";
const DEFAULT_SUPABASE_SERVICE_ROLE_KEY = "";

let sharedSbHttpsClient: any = null;
function getSupabaseHttpsClient() {
  if (sharedSbHttpsClient) return sharedSbHttpsClient;
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL).trim();
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    DEFAULT_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ""
  ).trim();
  if (!url || !key) return null;
  sharedSbHttpsClient = createSupabaseJsClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return sharedSbHttpsClient;
}

// Ensure local Windows dev environments with stale ISP DNS can still resolve *.neon.tech
let dnsPatched = false;
function ensureNeonDnsFallback() {
  if (dnsPatched) return;
  dnsPatched = true;
  const origLookup = dns.lookup;
  (dns as any).lookup = function (hostname: string, options: any, callback: any) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    return (origLookup as any).call(dns, hostname, options, (err: any, address: any, family: any) => {
      if (
        err &&
        err.code === "ENOTFOUND" &&
        hostname &&
        (hostname.includes("neon.tech") ||
          hostname.includes("aivencloud.com") ||
          hostname.includes("supabase.com") ||
          hostname.includes("prisma.io"))
      ) {
        const resolver = new dns.Resolver();
        resolver.setServers(["8.8.8.8", "1.1.1.1"]);
        return resolver.resolve4(hostname, (rErr, addrs) => {
          if (rErr || !addrs || !addrs.length) return callback(err, address, family);
          if (options && options.all) {
            return callback(null, addrs.map((a) => ({ address: a, family: 4 })));
          }
          return callback(null, addrs[0], 4);
        });
      }
      return callback(err, address, family);
    });
  };
}

const poolsByConnStr = new Map<string, Pool>();

let cachedActiveConnStr: string | null = null;
let cachedActiveAt = 0;
let cachedActiveProvider: string | null = null;
let inflightResolvePromise: Promise<string> | null = null;

function getSupabaseConnStr(): string {
  return (process.env.SUPABASE_DATABASE_URL || process.env.SECONDARY_DATABASE_URL || "").trim();
}

function getTertiaryConnStr(): string {
  return (process.env.TERTIARY_DATABASE_URL || "").trim();
}

function getPrismaConnStr(): string {
  return (process.env.PRISMA_DATABASE_URL || process.env.QUATERNARY_DATABASE_URL || "").trim();
}

function getNeonConnStr(): string {
  return (process.env.DATABASE_URL || "").trim();
}

function getFallbackConnStrs(excludeUrl?: string): string[] {
  return [getTertiaryConnStr(), getPrismaConnStr(), getSupabaseConnStr(), getNeonConnStr()].filter(
    (u) => Boolean(u) && u !== excludeUrl
  );
}

function isQuotaOrConnError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    msg.includes("quota") ||
    msg.includes("exceeded") ||
    msg.includes("max clients") ||
    msg.includes("emaxconnsession") ||
    msg.includes("enotfound") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("connection terminated") ||
    msg.includes("timeout")
  );
}

async function fetchActiveProviderCached(): Promise<string | null> {
  const sb = getSupabaseHttpsClient();
  if (!sb) return null;
  const fetcher = unstable_cache(
    async () => {
      const { data } = await Promise.race([
        sb
          .from("site_settings")
          .select("setting_value")
          .eq("setting_key", "infra_routing_config")
          .limit(1)
          .maybeSingle(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("infra_routing_config REST timeout")), 3000)
        ),
      ]);
      return (data?.setting_value?.activeProvider as string) || null;
    },
    ["infra-routing-config"],
    { revalidate: 60, tags: ["infra-routing"] }
  );
  try {
    return await fetcher();
  } catch {
    return null;
  }
}

async function resolveActiveConnStr(explicitOverride?: string): Promise<string> {
  if (explicitOverride) {
    cachedActiveConnStr = explicitOverride.trim();
    cachedActiveAt = Date.now();
    cachedActiveProvider =
      cachedActiveConnStr === getSupabaseConnStr()
        ? "supabase"
        : cachedActiveConnStr === getTertiaryConnStr()
        ? "tertiary"
        : cachedActiveConnStr === getPrismaConnStr()
        ? "prisma"
        : cachedActiveConnStr === getNeonConnStr()
        ? "neon"
        : null;
    return cachedActiveConnStr;
  }

  const now = Date.now();
  if (cachedActiveConnStr !== null && now - cachedActiveAt < 60000) {
    return cachedActiveConnStr;
  }

  if (inflightResolvePromise) {
    return inflightResolvePromise;
  }

  inflightResolvePromise = (async () => {
    try {
      const supaUrl = getSupabaseConnStr();
      const tertUrl = getTertiaryConnStr();
      const prismaUrl = getPrismaConnStr();
      const neonUrl = getNeonConnStr();

      // 1. Check infra_routing_config via shared Next.js Data Cache / Supabase HTTPS REST
      const sb = getSupabaseHttpsClient();
      if (sb) {
        try {
          const activeProvider = await fetchActiveProviderCached();
          if (activeProvider === "supabase") {
            cachedActiveProvider = "supabase";
            cachedActiveConnStr = supaUrl || "__supabase_https__";
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
          if (activeProvider === "tertiary" && tertUrl) {
            cachedActiveProvider = "tertiary";
            cachedActiveConnStr = tertUrl;
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
          if (activeProvider === "prisma" && prismaUrl) {
            cachedActiveProvider = "prisma";
            cachedActiveConnStr = prismaUrl;
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
          if (activeProvider === "neon" && neonUrl) {
            cachedActiveProvider = "neon";
            cachedActiveConnStr = neonUrl;
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
        } catch {
          // Fallback to pg probe
        }
      }

      // 2. Fallback: probe Postgres pools
      for (const probeUrl of [tertUrl, prismaUrl, supaUrl, neonUrl].filter(Boolean)) {
        const p = getNeonPool(probeUrl);
        if (!p) continue;
        try {
          const res = await p.query(
            `SELECT setting_value FROM site_settings WHERE setting_key = 'infra_routing_config' LIMIT 1`
          );
          const activeProvider = res.rows[0]?.setting_value?.activeProvider;
          if (activeProvider === "supabase") {
            cachedActiveProvider = "supabase";
            cachedActiveConnStr = supaUrl || "__supabase_https__";
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
          if (activeProvider === "tertiary" && tertUrl) {
            cachedActiveProvider = "tertiary";
            cachedActiveConnStr = tertUrl;
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
          if (activeProvider === "prisma" && prismaUrl) {
            cachedActiveProvider = "prisma";
            cachedActiveConnStr = prismaUrl;
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
          if (activeProvider === "neon" && neonUrl) {
            cachedActiveProvider = "neon";
            cachedActiveConnStr = neonUrl;
            cachedActiveAt = Date.now();
            return cachedActiveConnStr;
          }
        } catch {
          continue;
        }
      }

      cachedActiveProvider = sb ? "supabase" : tertUrl ? "tertiary" : prismaUrl ? "prisma" : "neon";
      cachedActiveConnStr = supaUrl || tertUrl || prismaUrl || neonUrl || "__supabase_https__";
      cachedActiveAt = Date.now();
      return cachedActiveConnStr;
    } finally {
      inflightResolvePromise = null;
    }
  })();

  return inflightResolvePromise;
}

export function getNeonPool(connectionStringOverride?: string): Pool | null {
  let connStr = (
    connectionStringOverride ||
    getSupabaseConnStr() ||
    getTertiaryConnStr() ||
    getPrismaConnStr() ||
    getNeonConnStr()
  ).trim();
  if (!connStr) return null;
  // Ensure pg-connection-string does not reject self-signed CAs (e.g. Aiven) when sslmode=require is in URI
  if (connStr.includes("sslmode=require") && !connStr.includes("uselibpqcompat=")) {
    connStr = connStr.replace("sslmode=require", "sslmode=no-verify");
  }
  let pool = poolsByConnStr.get(connStr);
  if (!pool) {
    ensureNeonDnsFallback();
    pool = new Pool({
      connectionString: connStr,
      ssl: { rejectUnauthorized: false },
      max: 8,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 5000,
    });
    poolsByConnStr.set(connStr, pool);
  }
  return pool;
}

type RelationSpec = {
  alias: string;
  table: string;
  columns: string;
  nested: RelationSpec[];
};

type FKRule = {
  fromTable: string;
  fromCol: string;
  toTable: string;
  toCol: string;
  isMany: boolean; // true = parent has many children; false = child belongs to one parent
};

const FK_RULES: FKRule[] = [
  { fromTable: "applications", fromCol: "category_id", toTable: "categories", toCol: "id", isMany: false },
  { fromTable: "applications", fromCol: "id", toTable: "application_versions", toCol: "application_id", isMany: true },
  { fromTable: "applications", fromCol: "id", toTable: "screenshots", toCol: "application_id", isMany: true },
  { fromTable: "applications", fromCol: "id", toTable: "application_reviews", toCol: "application_id", isMany: true },
  { fromTable: "application_versions", fromCol: "application_id", toTable: "applications", toCol: "id", isMany: false },
  { fromTable: "application_versions", fromCol: "id", toTable: "download_sources", toCol: "version_id", isMany: true },
  { fromTable: "download_sources", fromCol: "version_id", toTable: "application_versions", toCol: "id", isMany: false },
];

const JSONB_COLUMNS = new Set([
  "setting_value",
  "mod_features",
  "details",
  "tags",
]);

function splitTopLevel(str: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseSelectExpr(expr: string): { baseCols: string[]; relations: RelationSpec[] } {
  const tokens = splitTopLevel(expr || "*");
  const baseCols: string[] = [];
  const relations: RelationSpec[] = [];

  for (const tok of tokens) {
    const parenIdx = tok.indexOf("(");
    if (parenIdx > 0 && tok.endsWith(")")) {
      const head = tok.slice(0, parenIdx).trim();
      const inner = tok.slice(parenIdx + 1, -1).trim();
      const [aliasPart, tablePart] = head.includes(":")
        ? head.split(":").map((s) => s.trim())
        : [head, head];
      const cleanTable = tablePart.replace(/!inner$/i, "").trim();
      const parsedInner = parseSelectExpr(inner);
      relations.push({
        alias: aliasPart,
        table: cleanTable,
        columns: parsedInner.baseCols.join(", ") || "*",
        nested: parsedInner.relations,
      });
    } else {
      baseCols.push(tok);
    }
  }
  if (baseCols.length === 0) baseCols.push("*");
  return { baseCols, relations };
}

function quoteIdent(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9_]/g, "");
  return `"${clean}"`;
}

function formatSqlCols(cols: string[]): string {
  if (cols.length === 0 || (cols.length === 1 && cols[0] === "*")) return "*";
  return cols.map((c) => (c === "*" ? "*" : quoteIdent(c))).join(", ");
}

function serializeValue(col: string, val: any): any {
  if (val === undefined) return null;
  if (val !== null && JSONB_COLUMNS.has(col)) {
    return typeof val === "string" ? val : JSON.stringify(val);
  }
  return val;
}

class NeonQueryBuilder {
  private pool: Pool;
  private explicitOverride?: string;
  private table: string;
  private sbCalls: Array<{ method: string; args: any[] }> = [];
  private op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private selectExpr = "*";
  private selectCountMode: "exact" | null = null;
  private selectHeadOnly = false;
  private payload: any = null;
  private onConflictCol: string | null = null;
  private filters: Array<{ sql: string; params: any[] }> = [];
  private orders: Array<{ col: string; asc: boolean }> = [];
  private limitVal: number | null = null;
  private offsetVal: number | null = null;
  private singleMode: "none" | "single" | "maybeSingle" = "none";

  constructor(pool: Pool, table: string, explicitOverride?: string) {
    this.pool = pool;
    this.explicitOverride = explicitOverride;
    this.table = table.replace(/[^a-zA-Z0-9_]/g, "");
  }

  select(columns = "*", opts?: { count?: "exact"; head?: boolean }) {
    this.sbCalls.push({ method: "select", args: opts ? [columns, opts] : [columns] });
    if (this.op === "select") {
      this.selectExpr = columns || "*";
    }
    if (opts?.count === "exact") this.selectCountMode = "exact";
    if (opts?.head) this.selectHeadOnly = true;
    return this;
  }

  insert(rows: any) {
    this.sbCalls.push({ method: "insert", args: [rows] });
    this.op = "insert";
    this.payload = rows;
    return this;
  }

  upsert(rows: any, opts?: { onConflict?: string }) {
    this.sbCalls.push({ method: "upsert", args: opts ? [rows, opts] : [rows] });
    this.op = "upsert";
    this.payload = rows;
    this.onConflictCol = opts?.onConflict || "id";
    return this;
  }

  update(patch: Record<string, any>) {
    this.sbCalls.push({ method: "update", args: [patch] });
    this.op = "update";
    this.payload = patch;
    return this;
  }

  delete() {
    this.sbCalls.push({ method: "delete", args: [] });
    this.op = "delete";
    return this;
  }

  eq(col: string, val: any) {
    this.sbCalls.push({ method: "eq", args: [col, val] });
    if (val === null) {
      this.filters.push({ sql: `${quoteIdent(col)} IS NULL`, params: [] });
    } else {
      this.filters.push({ sql: `${quoteIdent(col)} = $P`, params: [val] });
    }
    return this;
  }

  neq(col: string, val: any) {
    this.sbCalls.push({ method: "neq", args: [col, val] });
    if (val === null) {
      this.filters.push({ sql: `${quoteIdent(col)} IS NOT NULL`, params: [] });
    } else {
      this.filters.push({ sql: `${quoteIdent(col)} IS DISTINCT FROM $P`, params: [val] });
    }
    return this;
  }

  gt(col: string, val: any) {
    this.sbCalls.push({ method: "gt", args: [col, val] });
    this.filters.push({ sql: `${quoteIdent(col)} > $P`, params: [val] });
    return this;
  }

  gte(col: string, val: any) {
    this.sbCalls.push({ method: "gte", args: [col, val] });
    this.filters.push({ sql: `${quoteIdent(col)} >= $P`, params: [val] });
    return this;
  }

  lt(col: string, val: any) {
    this.sbCalls.push({ method: "lt", args: [col, val] });
    this.filters.push({ sql: `${quoteIdent(col)} < $P`, params: [val] });
    return this;
  }

  lte(col: string, val: any) {
    this.sbCalls.push({ method: "lte", args: [col, val] });
    this.filters.push({ sql: `${quoteIdent(col)} <= $P`, params: [val] });
    return this;
  }

  like(col: string, pattern: string) {
    this.sbCalls.push({ method: "like", args: [col, pattern] });
    this.filters.push({ sql: `${quoteIdent(col)} LIKE $P`, params: [pattern] });
    return this;
  }

  ilike(col: string, pattern: string) {
    this.sbCalls.push({ method: "ilike", args: [col, pattern] });
    this.filters.push({ sql: `${quoteIdent(col)} ILIKE $P`, params: [pattern] });
    return this;
  }

  is(col: string, val: null | boolean) {
    this.sbCalls.push({ method: "is", args: [col, val] });
    if (val === null) {
      this.filters.push({ sql: `${quoteIdent(col)} IS NULL`, params: [] });
    } else {
      this.filters.push({ sql: `${quoteIdent(col)} IS ${val ? "TRUE" : "FALSE"}`, params: [] });
    }
    return this;
  }

  in(col: string, vals: any[]) {
    this.sbCalls.push({ method: "in", args: [col, vals] });
    if (!vals || vals.length === 0) {
      this.filters.push({ sql: "FALSE", params: [] });
    } else {
      this.filters.push({ sql: `${quoteIdent(col)} = ANY($P)`, params: [vals] });
    }
    return this;
  }

  not(col: string, op: string, val: any) {
    this.sbCalls.push({ method: "not", args: [col, op, val] });
    if (op === "is" && val === null) {
      this.filters.push({ sql: `${quoteIdent(col)} IS NOT NULL`, params: [] });
    } else if (op === "eq") {
      this.filters.push({ sql: `${quoteIdent(col)} IS DISTINCT FROM $P`, params: [val] });
    } else if (op === "in" && Array.isArray(val)) {
      this.filters.push({ sql: `NOT (${quoteIdent(col)} = ANY($P))`, params: [val] });
    }
    return this;
  }

  or(expr: string) {
    this.sbCalls.push({ method: "or", args: [expr] });
    const clauses = splitTopLevel(expr);
    const sqlParts: string[] = [];
    const params: any[] = [];
    for (const cl of clauses) {
      const firstDot = cl.indexOf(".");
      const secondDot = cl.indexOf(".", firstDot + 1);
      if (firstDot > 0 && secondDot > firstDot) {
        const col = cl.slice(0, firstDot).trim();
        const op = cl.slice(firstDot + 1, secondDot).trim().toLowerCase();
        const val = cl.slice(secondDot + 1).trim();
        if (op === "ilike") {
          sqlParts.push(`${quoteIdent(col)} ILIKE $P`);
          params.push(val);
        } else if (op === "eq") {
          sqlParts.push(`${quoteIdent(col)} = $P`);
          params.push(val);
        } else if (op === "neq") {
          sqlParts.push(`${quoteIdent(col)} IS DISTINCT FROM $P`);
          params.push(val);
        } else if (op === "is" && val.toLowerCase() === "null") {
          sqlParts.push(`${quoteIdent(col)} IS NULL`);
        }
      }
    }
    if (sqlParts.length > 0) {
      this.filters.push({ sql: `(${sqlParts.join(" OR ")})`, params });
    }
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }) {
    this.sbCalls.push({ method: "order", args: opts ? [col, opts] : [col] });
    this.orders.push({ col, asc: opts?.ascending !== false });
    return this;
  }

  limit(n: number) {
    this.sbCalls.push({ method: "limit", args: [n] });
    this.limitVal = n;
    return this;
  }

  range(from: number, to: number) {
    this.sbCalls.push({ method: "range", args: [from, to] });
    this.offsetVal = Math.max(0, from);
    this.limitVal = Math.max(1, to - from + 1);
    return this;
  }

  single() {
    this.sbCalls.push({ method: "single", args: [] });
    this.singleMode = "single";
    this.limitVal = 1;
    return this;
  }

  maybeSingle() {
    this.sbCalls.push({ method: "maybeSingle", args: [] });
    this.singleMode = "maybeSingle";
    this.limitVal = 1;
    return this;
  }

  private buildWhere(startIdx = 1): { sql: string; params: any[]; nextIdx: number } {
    if (this.filters.length === 0) return { sql: "", params: [], nextIdx: startIdx };
    let idx = startIdx;
    const params: any[] = [];
    const parts = this.filters.map((f) => {
      let s = f.sql;
      for (const p of f.params) {
        s = s.replace("$P", `$${idx++}`);
        params.push(p);
      }
      return s;
    });
    return { sql: ` WHERE ${parts.join(" AND ")}`, params, nextIdx: idx };
  }

  private async attachRelations(parentTable: string, rows: any[], relations: RelationSpec[]) {
    if (!rows.length || !relations.length) return;
    for (const rel of relations) {
      const rule = FK_RULES.find((r) => r.fromTable === parentTable && r.toTable === rel.table);
      if (!rule) continue;

      const keys = Array.from(new Set(rows.map((r) => r[rule.fromCol]).filter((v) => v !== null && v !== undefined)));
      if (keys.length === 0) {
        for (const r of rows) r[rel.alias] = rule.isMany ? [] : null;
        continue;
      }

      const requestedCols = splitTopLevel(rel.columns);
      let effectiveCols = requestedCols;
      if (!requestedCols.includes("*")) {
        const extra = new Set<string>([rule.toCol]);
        for (const nr of rel.nested) {
          const nRule = FK_RULES.find((x) => x.fromTable === rel.table && x.toTable === nr.table);
          if (nRule) extra.add(nRule.fromCol);
        }
        effectiveCols = Array.from(new Set([...requestedCols, ...Array.from(extra)]));
      }
      const childCols = formatSqlCols(effectiveCols);
      const { rows: childRows } = await this.pool.query(
        `SELECT ${childCols} FROM ${quoteIdent(rel.table)} WHERE ${quoteIdent(rule.toCol)} = ANY($1)`,
        [keys]
      );

      if (rel.nested.length > 0 && childRows.length > 0) {
        await this.attachRelations(rel.table, childRows, rel.nested);
      }

      const byKey = new Map<any, any[]>();
      for (const cr of childRows) {
        const k = cr[rule.toCol];
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k)!.push(cr);
      }

      for (const r of rows) {
        const matched = byKey.get(r[rule.fromCol]) || [];
        r[rel.alias] = rule.isMany ? matched : matched[0] || null;
      }
    }
  }

  private finalizeResult(rows: any[], count: number | null) {
    if (this.singleMode === "single") {
      if (rows.length === 0) {
        return { data: null, error: { message: "Row not found", code: "PGRST116" }, count };
      }
      return { data: rows[0], error: null, count };
    }
    if (this.singleMode === "maybeSingle") {
      return { data: rows[0] ?? null, error: null, count };
    }
    return { data: rows, error: null, count };
  }

  private async executeOnSupabaseHttps(): Promise<{ data: any; error: any; count?: number | null } | null> {
    const sb = getSupabaseHttpsClient();
    if (!sb) return null;
    let q: any = sb.from(this.table);
    for (const c of this.sbCalls) {
      if (typeof q[c.method] === "function") {
        let args = c.args;
        // PostgREST requires .not(col, "in", "(a,b,c)") string instead of a JS array
        if (c.method === "not" && args[1] === "in" && Array.isArray(args[2])) {
          const list = args[2].map((v: any) => `"${String(v).replace(/"/g, '\\"')}"`).join(",");
          args = [args[0], args[1], `(${list})`];
        }
        q = q[c.method](...args);
      }
    }
    return await q;
  }

  async execute(isRetry = false): Promise<{ data: any; error: any; count?: number | null }> {
    try {
      if (!isRetry) {
        const activeUrl = await resolveActiveConnStr(this.explicitOverride);
        if (cachedActiveProvider === "supabase" || activeUrl === "__supabase_https__") {
          const sbRes: any = await this.executeOnSupabaseHttps();
          const isSbRestricted =
            sbRes &&
            (sbRes.status === 402 ||
              isQuotaOrConnError(sbRes.error) ||
              String(sbRes.error?.message || "").toLowerCase().includes("exceed_egress_quota"));
          if (sbRes && !isSbRestricted) return sbRes;
          if (isSbRestricted) {
            for (const fallbackUrl of getFallbackConnStrs()) {
              const fbPool = getNeonPool(fallbackUrl);
              if (!fbPool) continue;
              this.pool = fbPool;
              cachedActiveConnStr = fallbackUrl;
              cachedActiveAt = Date.now();
              cachedActiveProvider = null;
              break;
            }
          }
        }
        const resolvedPool = getNeonPool(activeUrl);
        if (resolvedPool) this.pool = resolvedPool;
      }
      if (this.op === "select") {
        const { baseCols, relations } = parseSelectExpr(this.selectExpr);
        const { sql: whereSql, params } = this.buildWhere(1);

        let exactCount: number | null = null;
        if (this.selectCountMode === "exact" || this.selectHeadOnly) {
          const cRes = await this.pool.query(
            `SELECT count(*)::int AS cnt FROM ${quoteIdent(this.table)}${whereSql}`,
            params
          );
          exactCount = cRes.rows[0]?.cnt ?? 0;
          if (this.selectHeadOnly) {
            return { data: null, error: null, count: exactCount };
          }
        }

        const orderSql =
          this.orders.length > 0
            ? ` ORDER BY ${this.orders.map((o) => `${quoteIdent(o.col)} ${o.asc ? "ASC" : "DESC"}`).join(", ")}`
            : "";
        const limitSql = this.limitVal !== null ? ` LIMIT ${Math.max(0, this.limitVal)}` : "";
        const offsetSql = this.offsetVal !== null ? ` OFFSET ${Math.max(0, this.offsetVal)}` : "";

        const sql = `SELECT ${formatSqlCols(baseCols)} FROM ${quoteIdent(this.table)}${whereSql}${orderSql}${limitSql}${offsetSql}`;
        const res = await this.pool.query(sql, params);
        const rows = res.rows;

        if (relations.length > 0 && rows.length > 0) {
          await this.attachRelations(this.table, rows, relations);
        }

        return this.finalizeResult(rows, exactCount);
      }

      if (this.op === "insert" || this.op === "upsert") {
        const list = Array.isArray(this.payload) ? this.payload : [this.payload];
        if (list.length === 0) return { data: [], error: null };

        const cols = Array.from(new Set(list.flatMap((item) => Object.keys(item || {}))));
        const params: any[] = [];
        let idx = 1;
        const tuples = list.map((item) => {
          const ph = cols.map((c) => {
            params.push(serializeValue(c, item[c]));
            return `$${idx++}`;
          });
          return `(${ph.join(", ")})`;
        });

        const quotedCols = cols.map(quoteIdent).join(", ");
        let conflictSql = "";
        if (this.op === "upsert" && this.onConflictCol) {
          const conflictCols = this.onConflictCol.split(",").map((c) => quoteIdent(c.trim())).join(", ");
          const updateCols = cols
            .filter((c) => c !== this.onConflictCol)
            .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
            .join(", ");
          conflictSql = updateCols
            ? ` ON CONFLICT (${conflictCols}) DO UPDATE SET ${updateCols}`
            : ` ON CONFLICT (${conflictCols}) DO NOTHING`;
        }

        const sql = `INSERT INTO ${quoteIdent(this.table)} (${quotedCols}) VALUES ${tuples.join(", ")}${conflictSql} RETURNING *`;
        const res = await this.pool.query(sql, params);
        return this.finalizeResult(res.rows, null);
      }

      if (this.op === "update") {
        const entries = Object.entries(this.payload || {}).filter(([, v]) => v !== undefined);
        if (entries.length === 0) return { data: [], error: null };

        const params: any[] = [];
        let idx = 1;
        const setSql = entries
          .map(([k, v]) => {
            params.push(serializeValue(k, v));
            return `${quoteIdent(k)} = $${idx++}`;
          })
          .join(", ");

        const { sql: whereSql, params: whereParams } = this.buildWhere(idx);
        params.push(...whereParams);

        const sql = `UPDATE ${quoteIdent(this.table)} SET ${setSql}${whereSql} RETURNING *`;
        const res = await this.pool.query(sql, params);
        return this.finalizeResult(res.rows, null);
      }

      if (this.op === "delete") {
        const { sql: whereSql, params } = this.buildWhere(1);
        const sql = `DELETE FROM ${quoteIdent(this.table)}${whereSql} RETURNING *`;
        const res = await this.pool.query(sql, params);
        return this.finalizeResult(res.rows, null);
      }

      return { data: null, error: null };
    } catch (err: any) {
      // Auto-failover across configured servers (Supabase -> Tertiary -> Neon) on quota or network error
      if (!isRetry && !this.explicitOverride && isQuotaOrConnError(err)) {
        for (const fallbackUrl of getFallbackConnStrs(cachedActiveConnStr || undefined)) {
          const fallbackPool = getNeonPool(fallbackUrl);
          if (fallbackPool && fallbackPool !== this.pool) {
            console.warn("[DB Failover] Switching active pool due to:", err?.message || err);
            cachedActiveConnStr = fallbackUrl;
            cachedActiveAt = Date.now();
            this.pool = fallbackPool;
            return this.execute(true);
          }
        }
      }
      console.error(`[NeonDB:${this.table}:${this.op}]`, err?.message || err);
      return { data: null, error: { message: err?.message || "Database error", code: err?.code } };
    }
  }

  then<TResult1 = { data: any; error: any; count?: number | null }, TResult2 = never>(
    onfulfilled?: ((value: { data: any; error: any; count?: number | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

export function createNeonCompatClient(connectionStringOverride?: string) {
  const pool = getNeonPool(connectionStringOverride);
  if (!pool) return null;

  return {
    from(table: string) {
      return new NeonQueryBuilder(pool, table, connectionStringOverride);
    },
    async rpc(fnName: string, params: Record<string, any> = {}) {
      const activeUrl = await resolveActiveConnStr(connectionStringOverride);
      if (cachedActiveProvider === "supabase" || activeUrl === "__supabase_https__") {
        const sb = getSupabaseHttpsClient();
        if (sb) {
          return await sb.rpc(fnName, params);
        }
      }
      let activePool = getNeonPool(activeUrl) || pool;
      const runRpc = async (p: Pool) => {
        const cleanFn = fnName.replace(/[^a-zA-Z0-9_]/g, "");
        if (cleanFn === "admin_save_application") {
          const res = await p.query(`SELECT ${quoteIdent(cleanFn)}($1::jsonb) AS result`, [
            JSON.stringify(params.p_app ?? params),
          ]);
          return { data: res.rows[0]?.result ?? null, error: null };
        }
        const vals = Object.values(params);
        const placeholders = vals.map((_, i) => `$${i + 1}`).join(", ");
        const res = await p.query(`SELECT * FROM ${quoteIdent(cleanFn)}(${placeholders})`, vals);
        const first = res.rows[0];
        if (first && cleanFn in first) {
          return { data: first[cleanFn], error: null };
        }
        return { data: res.rows.length === 1 ? first : res.rows, error: null };
      };
      try {
        return await runRpc(activePool);
      } catch (err: any) {
        const supaUrl = getSupabaseConnStr();
        if (!connectionStringOverride && supaUrl && isQuotaOrConnError(err)) {
          const fallbackPool = getNeonPool(supaUrl);
          if (fallbackPool && fallbackPool !== activePool) {
            cachedActiveConnStr = supaUrl;
            cachedActiveAt = Date.now();
            return await runRpc(fallbackPool).catch((e2: any) => ({
              data: null,
              error: { message: e2?.message || "RPC error", code: e2?.code },
            }));
          }
        }
        console.error(`[NeonRPC:${fnName}]`, err?.message || err);
        return { data: null, error: { message: err?.message || "RPC error", code: err?.code } };
      }
    },
  };
}
