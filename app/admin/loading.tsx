import { Loader2 } from "lucide-react";

export default function AdminLoading() {
  return (
    <div className="space-y-6 animate-pulse">
      <div className="flex items-center justify-between pb-4 border-b border-border">
        <div className="space-y-2">
          <div className="h-7 w-48 rounded-xl bg-muted" />
          <div className="h-4 w-72 rounded-lg bg-muted/70" />
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          <span>Loading...</span>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
        {Array.from({ length: 6 }).map((_, i) => (
          <div
            key={i}
            className="h-28 rounded-3xl border border-border bg-card p-4 space-y-3"
          >
            <div className="h-3 w-20 rounded bg-muted" />
            <div className="h-7 w-14 rounded bg-muted" />
            <div className="h-2.5 w-24 rounded bg-muted/60" />
          </div>
        ))}
      </div>

      <div className="h-64 rounded-3xl border border-border bg-card p-6 space-y-4">
        <div className="h-5 w-40 rounded bg-muted" />
        <div className="h-44 w-full rounded-2xl bg-muted/50" />
      </div>
    </div>
  );
}
