"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Database,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  ArrowLeftRight,
  ShieldCheck,
  Activity,
  Server,
  Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

type ProviderReport = {
  id: "neon" | "supabase" | "tertiary" | "prisma";
  name: string;
  role: string;
  configured: boolean;
  maskedHost: string | null;
  isActive: boolean;
  healthy: boolean;
  latencyMs: number | null;
  dbSizeBytes: number | null;
  dbSizeLabel: string;
  counts: {
    applications: number;
    versions: number;
    sources: number;
    categories: number;
    settings: number;
  } | null;
  quotaMetrics: {
    source: string;
    storageUsedBytes?: number | null;
    storageLimitBytes?: number | null;
    egressUsedBytes?: number | null;
    egressLimitBytes?: number | null;
  } | null;
  error?: string;
};

type RoutingState = {
  activeProvider: "neon" | "supabase" | "tertiary" | "prisma";
  autoFailoverEnabled: boolean;
  readOnlyMode: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncSource: string | null;
  lastSyncTarget: string | null;
  lastFailoverAt: string | null;
};

type AuditLog = {
  id: string;
  event_type: string;
  provider_id: string | null;
  status: string;
  message: string;
  created_at: string;
};

function fmtBytes(bytes?: number | null) {
  if (!bytes || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function InfrastructureManager() {
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [routing, setRouting] = useState<RoutingState | null>(null);
  const [providers, setProviders] = useState<ProviderReport[]>([]);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [confirmSwitchId, setConfirmSwitchId] = useState<"neon" | "supabase" | "tertiary" | "prisma" | null>(null);

  const fetchStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/infrastructure", { cache: "no-store" });
      const data = await res.json();
      if (data.success) {
        setRouting(data.routing);
        setProviders(data.providers || []);
        setLogs(data.logs || []);
      }
    } catch {
      toast.error("Failed to fetch database infrastructure status");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const handleTest = async (providerId: string) => {
    setBusyAction(`test_${providerId}`);
    try {
      const res = await fetch("/api/admin/infrastructure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", providerId }),
      });
      const data = await res.json();
      if (data.success) {
        toast.success(`${data.report?.name || providerId} healthy (${data.report?.latencyMs}ms)`);
      } else {
        toast.error(data.report?.error || "Connection test failed");
      }
      await fetchStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const handleSync = async (source: string, target: string) => {
    setBusyAction(`sync_${source}_${target}`);
    try {
      const res = await fetch("/api/admin/infrastructure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sync", source, target }),
      });
      const data = await res.json();
      if (data.success) {
        toast.success(`Synced ${source} -> ${target} (${data.summary?.applications ?? 0} apps)`);
      } else {
        toast.error(data.error || "Sync failed");
      }
      await fetchStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncAll = async () => {
    setBusyAction("sync_all");
    try {
      const res = await fetch("/api/admin/infrastructure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sync_all" }),
      });
      const data = await res.json();
      if (data.success) {
        toast.success("Synced active database to all healthy backup servers!");
      } else {
        toast.error(data.error || "Sync All failed");
      }
      await fetchStatus();
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitch = async (targetId: "neon" | "supabase" | "tertiary" | "prisma") => {
    setBusyAction(`switch_${targetId}`);
    setConfirmSwitchId(null);
    try {
      const res = await fetch("/api/admin/infrastructure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "switch",
          targetId,
          reason: "Admin manually switched active database from Infrastructure panel",
        }),
      });
      const data = await res.json();
      if (data.success) {
        toast.success(`Active production database switched to ${targetId.toUpperCase()}`);
      } else {
        toast.error(data.error || "Switch failed");
      }
      await fetchStatus();
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold text-foreground tracking-tight flex items-center gap-2.5">
            <Database className="h-6 w-6 text-emerald-500" />
            Database &amp; Failover Manager
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Monitor Neon &amp; Supabase health, synchronize records, and switch the active production database.
          </p>
        </div>
        <Button onClick={fetchStatus} disabled={loading} variant="outline" className="gap-2">
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          Refresh Status
        </Button>
      </div>

      {/* Active Database Banner */}
      {routing && (
        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <ShieldCheck className="h-6 w-6 text-emerald-500 shrink-0" />
            <div>
              <div className="text-sm font-bold text-foreground">
                Active Production Writer:{" "}
                <span className="text-emerald-500 uppercase">{routing.activeProvider}</span>
              </div>
              <div className="text-xs text-muted-foreground">
                Last Sync:{" "}
                {routing.lastSyncAt
                  ? `${new Date(routing.lastSyncAt).toLocaleString()} (${routing.lastSyncStatus})`
                  : "Not yet synced"}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="default"
              disabled={busyAction !== null}
              onClick={handleSyncAll}
              className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {busyAction === "sync_all" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              Sync Active → All Healthy
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => handleSync("neon", "supabase")}
              className="gap-1.5"
            >
              {busyAction === "sync_neon_supabase" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-3.5 w-3.5" />
              )}
              Sync Neon → Supabase
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busyAction !== null}
              onClick={() => handleSync("supabase", "neon")}
              className="gap-1.5"
            >
              {busyAction === "sync_supabase_neon" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-3.5 w-3.5" />
              )}
              Sync Supabase → Neon
            </Button>
          </div>
        </div>
      )}

      {/* Provider Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {providers.map((p) => (
          <div
            key={p.id}
            className={`rounded-2xl border p-5 bg-card space-y-4 ${
              p.isActive ? "border-emerald-500/50 shadow-sm" : "border-border"
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-muted flex items-center justify-center">
                  <Server className="h-5 w-5 text-emerald-500" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-foreground">{p.name}</h3>
                    {p.isActive && (
                      <span className="px-2 py-0.5 text-[10px] font-bold rounded-full bg-emerald-500/15 text-emerald-500 border border-emerald-500/30">
                        ACTIVE WRITER
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground font-mono">
                    {p.maskedHost || "Not configured in environment variables"}
                  </div>
                </div>
              </div>
              {p.healthy ? (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-500">
                  <CheckCircle2 className="h-4 w-4" />
                  {p.latencyMs}ms
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-400">
                  <AlertTriangle className="h-4 w-4" />
                  {p.configured ? "Unreachable" : "Not Configured"}
                </span>
              )}
            </div>

            {p.error && (
              <div className="rounded-xl bg-rose-500/10 border border-rose-500/20 px-3 py-2 text-xs text-rose-400">
                {p.error}
              </div>
            )}

            {p.counts && (
              <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 text-center">
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="text-sm font-bold text-foreground">{p.counts.applications}</div>
                  <div className="text-[10px] text-muted-foreground">Apps</div>
                </div>
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="text-sm font-bold text-foreground">{p.counts.versions}</div>
                  <div className="text-[10px] text-muted-foreground">Versions</div>
                </div>
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="text-sm font-bold text-foreground">{p.counts.sources}</div>
                  <div className="text-[10px] text-muted-foreground">Mirrors</div>
                </div>
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="text-sm font-bold text-foreground">{p.counts.categories}</div>
                  <div className="text-[10px] text-muted-foreground">Categories</div>
                </div>
                <div className="rounded-xl bg-muted/40 p-2">
                  <div className="text-sm font-bold text-foreground">{p.dbSizeLabel}</div>
                  <div className="text-[10px] text-muted-foreground">DB Size</div>
                </div>
              </div>
            )}

            {p.quotaMetrics && (
              <div className="rounded-xl border border-border/60 bg-muted/20 p-3 text-xs space-y-1">
                <div className="font-semibold text-foreground">{p.quotaMetrics.source}</div>
                <div className="flex justify-between text-muted-foreground">
                  <span>Storage Used:</span>
                  <span>
                    {fmtBytes(p.quotaMetrics.storageUsedBytes)} / {fmtBytes(p.quotaMetrics.storageLimitBytes)}
                  </span>
                </div>
                <div className="flex justify-between text-muted-foreground">
                  <span>Data Transfer (Egress):</span>
                  <span>
                    {fmtBytes(p.quotaMetrics.egressUsedBytes)} / {fmtBytes(p.quotaMetrics.egressLimitBytes)}
                  </span>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                size="sm"
                variant="outline"
                disabled={!p.configured || busyAction !== null}
                onClick={() => handleTest(p.id)}
              >
                {busyAction === `test_${p.id}` ? "Testing..." : "Test Connection"}
              </Button>
              {!p.isActive && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!p.healthy || busyAction !== null || !routing}
                    onClick={() => routing && handleSync(routing.activeProvider, p.id)}
                  >
                    {busyAction === `sync_${routing?.activeProvider}_${p.id}` ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                    ) : (
                      <ArrowLeftRight className="h-3.5 w-3.5 mr-1.5" />
                    )}
                    Sync from Active
                  </Button>
                  <Button
                    size="sm"
                    variant="default"
                    disabled={!p.healthy || busyAction !== null}
                    onClick={() => setConfirmSwitchId(p.id)}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                  >
                    Use as Active Database
                  </Button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Confirmation Modal */}
      {confirmSwitchId && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-2xl border border-border bg-card p-6 space-y-4 shadow-xl">
            <h3 className="text-lg font-bold text-foreground">Confirm Database Switch</h3>
            <p className="text-sm text-muted-foreground">
              Switch active production database to{" "}
              <span className="font-bold text-foreground uppercase">{confirmSwitchId}</span>? All live
              reads, writes, and Telegram bot queries will immediately route to this provider.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirmSwitchId(null)}>
                Cancel
              </Button>
              <Button
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={() => handleSwitch(confirmSwitchId)}
              >
                Confirm Switch
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Audit Logs */}
      <div className="rounded-2xl border border-border bg-card p-5 space-y-3">
        <div className="flex items-center gap-2 font-bold text-foreground">
          <Activity className="h-4 w-4 text-emerald-500" />
          Infrastructure Audit &amp; Failover Logs
        </div>
        {logs.length === 0 ? (
          <p className="text-xs text-muted-foreground">No infrastructure events recorded yet.</p>
        ) : (
          <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
            {logs.map((l) => (
              <div
                key={l.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 rounded-xl border border-border/50 bg-muted/20 px-3 py-2 text-xs"
              >
                <div className="flex items-center gap-2">
                  <span className="font-mono font-semibold text-emerald-500">{l.event_type}</span>
                  <span className="text-foreground">{l.message}</span>
                </div>
                <span className="text-muted-foreground shrink-0">
                  {new Date(l.created_at).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
