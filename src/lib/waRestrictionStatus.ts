export const WA_RESTRICTION_CHECK_INTERVAL_MS = 5 * 60_000;

export function waRestrictionStatus(restriction: { active: boolean; checkedAt: Date | string | null } | null | undefined, online: boolean, now = Date.now()) {
  if (restriction?.active) return "active";
  if (online && restriction?.checkedAt && now - new Date(restriction.checkedAt).getTime() <= WA_RESTRICTION_CHECK_INTERVAL_MS) return "inactive";
  return "unknown";
}
