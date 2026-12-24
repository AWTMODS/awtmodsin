import { isPlaceholderVersion } from "./version-comparator";

export interface UrgencyEvaluation {
  isUrgent: boolean;
  reason?: string;
}

function parseVersionParts(ver?: string | null): number[] | null {
  if (!ver || isPlaceholderVersion(ver)) return null;
  const cleaned = String(ver).trim().replace(/^v+/i, "");
  const match = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return null;
  return [
    Number(match[1] || 0),
    Number(match[2] || 0),
    Number(match[3] || 0),
  ];
}

/**
 * Automatically determines whether a Play Store update requires immediate attention.
 * Respects explicit admin overrides (`explicitIsUrgent === true` or `false`).
 */
export function evaluateUpdateUrgency(input: {
  explicitIsUrgent?: boolean;
  priority?: string;
  currentModVersion?: string | null;
  playStoreVersion?: string | null;
  isFeatured?: boolean;
  isTrending?: boolean;
  workflowStatus?: string;
  detectedAt?: string | null;
}): UrgencyEvaluation {
  // Respect explicit admin pin or dismissal
  if (input.explicitIsUrgent === true) {
    return { isUrgent: true, reason: "Pinned Urgent" };
  }
  if (input.explicitIsUrgent === false) {
    return { isUrgent: false };
  }

  if (input.priority === "Critical") {
    return { isUrgent: true, reason: "Critical Priority" };
  }

  // 1. Major version bump or 3+ minor versions behind
  const modParts = parseVersionParts(input.currentModVersion);
  const playParts = parseVersionParts(input.playStoreVersion);
  if (modParts && playParts) {
    if (playParts[0] > modParts[0]) {
      return { isUrgent: true, reason: "Major Version Jump" };
    }
    if (playParts[0] === modParts[0] && playParts[1] - modParts[1] >= 3) {
      return { isUrgent: true, reason: "Multiple Versions Behind" };
    }
  }

  // 2. Featured or Trending flagship app
  if (input.isFeatured) {
    return { isUrgent: true, reason: "Featured App" };
  }
  if (input.isTrending) {
    return { isUrgent: true, reason: "Trending App" };
  }

  // 3. Overdue update (> 14 days sitting in UPDATE_DETECTED)
  if (
    (!input.workflowStatus || input.workflowStatus === "UPDATE_DETECTED") &&
    input.detectedAt
  ) {
    const detectedMs = new Date(input.detectedAt).getTime();
    if (!isNaN(detectedMs) && Date.now() - detectedMs > 14 * 24 * 60 * 60 * 1000) {
      return { isUrgent: true, reason: "Pending 14+ Days" };
    }
  }

  return { isUrgent: false };
}
