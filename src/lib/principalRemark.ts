export interface PrincipalRemarkInput {
  average: number | null;
  subjectCount: number;
  failCount: number;
  attendance: {
    daysPresent: number;
    totalDays: number;
    percentage: number;
  } | null;
}

/**
 * Ensures any principal remark stays strictly on a single line without extra whitespace.
 */
export function sanitizeSingleLineRemark(remark: string): string {
  return remark.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Deterministically generates a natural, human, single-sentence principal remark
 * from a student's academic performance and attendance ledger.
 * Safely handles missing or partial scores/attendance.
 */
export function generatePrincipalRemark(input: PrincipalRemarkInput): string {
  const { average, subjectCount, failCount, attendance } = input;
  const hasScores = subjectCount > 0 && average !== null && Number.isFinite(average);
  const hasAttendance =
    attendance !== null &&
    Number.isFinite(attendance.percentage) &&
    attendance.totalDays > 0;

  if (!hasScores && !hasAttendance) {
    return 'Academic and attendance records for this term are currently being compiled.';
  }

  if (hasScores && !hasAttendance) {
    const avg = average as number;
    if (avg >= 75 && failCount === 0) {
      return 'An outstanding academic performance this term; keep up the commendable dedication.';
    }
    if (avg >= 65 && failCount === 0) {
      return 'A very good academic result; maintain this steady focus and hard work.';
    }
    if (avg >= 50) {
      return 'A good effort this term; greater consistency will yield even stronger results.';
    }
    if (avg >= 40) {
      return 'A fair performance; dedicate more time to daily study to improve next term.';
    }
    return 'Below expected standards; consistent revision and extra effort are strongly advised.';
  }

  if (!hasScores && hasAttendance) {
    const attPct = attendance!.percentage;
    if (attPct >= 85) {
      return 'Commendable regularity in school attendance; keep up the positive commitment.';
    }
    if (attPct >= 65) {
      return 'Fairly regular attendance; strive for even better punctuality next term.';
    }
    return 'Attendance needs significant improvement to support steady academic progress.';
  }

  // Both scores and attendance are available
  const avg = average as number;
  const attPct = attendance!.percentage;

  if (avg >= 75 && failCount === 0) {
    if (attPct >= 85) {
      return 'Outstanding performance backed by excellent attendance; keep setting the pace.';
    }
    if (attPct >= 65) {
      return 'An impressive academic result; aim for even stronger attendance next term.';
    }
    return 'Brilliant academic potential shown; improve punctuality and attendance next term.';
  }

  if (avg >= 65 && failCount === 0) {
    if (attPct >= 85) {
      return 'Very good result and commendable attendance; keep striving for excellence.';
    }
    if (attPct >= 65) {
      return 'A commendable result; maintaining regular attendance will push you even higher.';
    }
    return 'A good academic showing, though more consistent attendance is needed next term.';
  }

  if (avg >= 50) {
    if (attPct >= 85) {
      return 'A good effort with reliable attendance; stay focused for even better grades.';
    }
    if (attPct >= 65) {
      return 'A satisfactory performance; greater consistency in class will boost your scores.';
    }
    return 'Fair progress, but frequent absences are holding back your full potential.';
  }

  if (avg >= 40) {
    if (attPct >= 85) {
      return 'Good attendance noted; channel that presence into deeper study for better grades.';
    }
    if (attPct >= 65) {
      return 'A fair attempt; stronger study habits and regular attendance are encouraged.';
    }
    return 'Below par performance; both attendance and study habits require urgent improvement.';
  }

  if (attPct >= 85) {
    return 'Commendable attendance, but extra academic support and revision are needed.';
  }
  return 'Needs serious improvement in both class attendance and academic commitment.';
}
