import { db } from '@/lib/db';

/**
 * Resolves the formatted Next Term Resumption Date for a given term.
 * Checks `Term.resumptionDate` first, then falls back to `Settings` table.
 */
export async function resolveTermResumptionDate(term: {
  id: string;
  name: string;
  resumptionDate: Date | null;
}): Promise<{ resumptionDate: Date | null; formatted: string }> {
  let resolvedDate: Date | null = term.resumptionDate ? new Date(term.resumptionDate) : null;

  if (!resolvedDate || Number.isNaN(resolvedDate.getTime())) {
    const settingKey = `resumption_date_${term.name.toLowerCase().replace(/\s+/g, '_')}`;
    const setting = await db.settings.findUnique({ where: { key: settingKey } });
    if (setting?.value) {
      const parsed = new Date(setting.value);
      if (!Number.isNaN(parsed.getTime())) {
        resolvedDate = parsed;
      }
    }
  }

  if (!resolvedDate || Number.isNaN(resolvedDate.getTime())) {
    return { resumptionDate: null, formatted: 'To be announced' };
  }

  const formatted = resolvedDate.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });

  return { resumptionDate: resolvedDate, formatted };
}

/**
 * Formats an attendance record dynamically from daysPresent and totalDays.
 */
export function formatAttendanceSummary(
  attendance: {
    daysPresent: number;
    totalDays: number;
    percentage: number;
    remark?: string | null;
  } | null
): {
  daysPresent: number;
  totalDays: number;
  daysAbsent: number;
  percentage: number;
  remark: string | null;
  displayText: string;
} | null {
  if (!attendance) {
    return null;
  }

  const totalDays = Math.max(0, attendance.totalDays ?? 0);
  const daysPresent = Math.max(0, attendance.daysPresent ?? 0);
  const daysAbsent = Math.max(0, totalDays - daysPresent);
  const percentage =
    totalDays > 0
      ? Math.min(100, Math.max(0, Math.round((daysPresent / totalDays) * 1000) / 10))
      : Math.min(100, Math.max(0, attendance.percentage ?? 0));

  return {
    daysPresent,
    totalDays,
    daysAbsent,
    percentage,
    remark: attendance.remark ?? null,
    displayText: totalDays > 0 ? `${percentage}% (${daysPresent}/${totalDays} days)` : `${percentage}%`,
  };
}
