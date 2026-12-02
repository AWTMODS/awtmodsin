/**
 * Robust version comparator for Android application versions.
 * Handles strings like "v31.1.6", "28.0.8", "v1.0.0.12", "vLatest", "VARY"
 */

export function cleanVersionString(v: string | null | undefined): string {
  if (!v) return "";
  return v
    .trim()
    .replace(/^v/i, "")
    .replace(/[^0-9.]/g, "")
    .replace(/^\.+|\.+$/g, "");
}

export function isPlaceholderVersion(v: string | null | undefined): boolean {
  const raw = String(v || "").trim();
  if (!raw) return true;
  const rawUpper = raw.toUpperCase();
  if (
    rawUpper === "ARY" ||
    rawUpper.includes("LATEST") ||
    rawUpper.includes("VARY") ||
    rawUpper.includes("VARIES")
  ) {
    return true;
  }
  const clean = raw.replace(/^v+(?=\d)/i, "").trim();
  return !clean || clean === "1.0.0" || clean === "1.0";
}

export function normalizeVersionNumber(v: string | null | undefined): string {
  const raw = String(v || "").trim();
  if (!raw || isPlaceholderVersion(raw)) return "";
  return raw.replace(/^v+/i, "").trim();
}

/**
 * Returns:
 *  1 if v1 > v2 (v1 is newer)
 * -1 if v1 < v2 (v2 is newer)
 *  0 if v1 === v2
 */
export function compareVersions(v1: string | null | undefined, v2: string | null | undefined): number {
  if (!v1 && !v2) return 0;
  if (!v1) return -1;
  if (!v2) return 1;

  // Treat "VARY" / "LATEST" placeholders as older than any real numeric version
  const upper1 = v1.toUpperCase();
  const upper2 = v2.toUpperCase();
  const isUnversioned1 = upper1.includes("VARY") || upper1.includes("LATEST") || upper1.includes("VARIES WITH DEVICE");
  const isUnversioned2 = upper2.includes("VARY") || upper2.includes("LATEST") || upper2.includes("VARIES WITH DEVICE");
  if (isUnversioned1 && isUnversioned2) return 0;
  if (isUnversioned1) return -1;
  if (isUnversioned2) return 1;

  const clean1 = cleanVersionString(v1);
  const clean2 = cleanVersionString(v2);

  if (!clean1 || !clean2) {
    return v1.localeCompare(v2, undefined, { numeric: true, sensitivity: "base" });
  }

  const parts1 = clean1.split(".").map((n) => parseInt(n, 10) || 0);
  const parts2 = clean2.split(".").map((n) => parseInt(n, 10) || 0);

  const maxLen = Math.max(parts1.length, parts2.length);

  for (let i = 0; i < maxLen; i++) {
    const num1 = parts1[i] ?? 0;
    const num2 = parts2[i] ?? 0;

    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }

  return 0;
}

/**
 * Checks if candidateVersion is newer than currentVersion
 */
export function isNewerVersion(candidateVersion: string, currentVersion: string): boolean {
  return compareVersions(candidateVersion, currentVersion) > 0;
}
