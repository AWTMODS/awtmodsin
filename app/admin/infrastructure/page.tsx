import { InfrastructureManager } from "@/components/admin/infrastructure-manager";

export const dynamic = "force-dynamic";

export default function AdminInfrastructurePage() {
  return (
    <div className="max-w-6xl mx-auto py-6 px-4">
      <InfrastructureManager />
    </div>
  );
}
