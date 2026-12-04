import { NextResponse } from "next/server";
import {
  getInfraRoutingState,
  listConfiguredProviders,
  checkProviderHealth,
  syncDatabases,
  switchActiveDatabase,
  getInfraAuditLogs,
  type DbProviderId,
} from "@/lib/db-infra";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const routing = await getInfraRoutingState();
    const providers = listConfiguredProviders();
    const reports = await Promise.all(
      providers.map((p) => checkProviderHealth(p.id, routing.activeProvider))
    );
    const logs = await getInfraAuditLogs(30);

    return NextResponse.json({
      success: true,
      routing,
      providers: reports,
      logs,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Failed to load infrastructure status" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const action = String(body?.action || "");

    if (action === "test") {
      const targetId = body.providerId as DbProviderId;
      const routing = await getInfraRoutingState();
      const report = await checkProviderHealth(targetId, routing.activeProvider);
      return NextResponse.json({ success: report.healthy, report });
    }

    if (action === "sync") {
      const source = (body.source || "neon") as DbProviderId;
      const target = (body.target || "supabase") as DbProviderId;
      const result = await syncDatabases(source, target);
      return NextResponse.json(result, { status: result.success ? 200 : 400 });
    }

    if (action === "sync_all") {
      const routing = await getInfraRoutingState();
      const source = routing.activeProvider;
      const providers = listConfiguredProviders().filter((p) => p.id !== source && p.configured);
      const results: Record<string, any> = {};
      let anySuccess = false;
      for (const p of providers) {
        const res = await syncDatabases(source, p.id);
        results[p.id] = res;
        if (res.success) anySuccess = true;
      }
      return NextResponse.json({ success: anySuccess, source, results }, { status: anySuccess ? 200 : 400 });
    }

    if (action === "switch") {
      const targetId = body.targetId as DbProviderId;
      const reason = String(body.reason || "Manual switch from Admin Panel");
      const result = await switchActiveDatabase(targetId, reason);
      return NextResponse.json(result, { status: result.success ? 200 : 400 });
    }

    return NextResponse.json({ success: false, error: "Unsupported action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Infrastructure action failed" },
      { status: 500 }
    );
  }
}
