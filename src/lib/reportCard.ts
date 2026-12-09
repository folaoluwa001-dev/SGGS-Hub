import { db } from '@/lib/db';
import { aggregateStudentScores, prepareReportCardResults } from '@/lib/grading';
import { generatePrincipalRemark, sanitizeSingleLineRemark } from '@/lib/principalRemark';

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

/**
 * Computes a student's auto-generated single-sentence principal remark from
 * their normalized results and attendance summary.
 */
export function computeAutoRemarkFromData(
  results: Array<{
    subjectId?: string;
    subject?: { id?: string; name: string };
    subjectName?: string;
    caScore?: number | null;
    examScore?: number | null;
  }>,
  attendance: {
    daysPresent: number;
    totalDays: number;
    percentage: number;
    remark?: string | null;
  } | null
): {
  autoRemark: string;
  average: number | null;
  subjectCount: number;
  attendanceSummary: ReturnType<typeof formatAttendanceSummary>;
} {
  const prepared = prepareReportCardResults(results);
  const { subjectCount, average } = aggregateStudentScores(prepared);
  const failCount = prepared.filter((r) => r.grade === 'F').length;
  const attendanceSummary = formatAttendanceSummary(attendance);

  const autoRemark = generatePrincipalRemark({
    average: subjectCount > 0 ? parseFloat(average) : null,
    subjectCount,
    failCount,
    attendance: attendanceSummary
      ? {
          daysPresent: attendanceSummary.daysPresent,
          totalDays: attendanceSummary.totalDays,
          percentage: attendanceSummary.percentage,
        }
      : null,
  });

  return {
    autoRemark,
    average: subjectCount > 0 ? parseFloat(average) : null,
    subjectCount,
    attendanceSummary,
  };
}

/**
 * Resolves the final plain-text principal remark for a student's report card.
 * Uses a saved manual override when `isCustom` is true; otherwise returns the
 * deterministic single-sentence auto-generated remark from marksheets & attendance.
 */
export async function resolvePrincipalRemark(params: {
  studentId: string;
  termId: string;
  sessionId: string;
  results: Array<{
    subjectId?: string;
    subject?: { id?: string; name: string };
    subjectName?: string;
    caScore?: number | null;
    examScore?: number | null;
  }>;
  attendance: {
    daysPresent: number;
    totalDays: number;
    percentage: number;
    remark?: string | null;
  } | null;
}): Promise<string> {
  const saved = await db.principalRemark.findUnique({
    where: {
      studentId_termId_sessionId: {
        studentId: params.studentId,
        termId: params.termId,
        sessionId: params.sessionId,
      },
    },
  });

  if (saved?.isCustom && saved.remark.trim().length > 0) {
    return sanitizeSingleLineRemark(saved.remark);
  }

  const { autoRemark, subjectCount, attendanceSummary } = computeAutoRemarkFromData(
    params.results,
    params.attendance
  );

  if (subjectCount === 0 && !attendanceSummary && saved?.remark?.trim()) {
    return sanitizeSingleLineRemark(saved.remark);
  }

  return autoRemark;
}
