export interface GradeResult {
  grade: string;
  remark: string;
}

export interface ScoreInput {
  subjectId?: string;
  subjectName?: string;
  caScore?: number | null;
  examScore?: number | null;
  totalScore?: number | null;
}

export interface NormalizedScore {
  subjectName: string;
  caScore: number;
  examScore: number;
  totalScore: number;
  grade: string;
  remark: string;
}

/**
 * Single source of truth for SGGS grading scale.
 * Matches the teacher gradebook and report card grading key.
 */
export function calculateGradeAndRemark(totalScore: number): GradeResult {
  const safeTotal = Number.isFinite(totalScore) ? totalScore : 0;

  if (safeTotal >= 70) {
    return { grade: 'A', remark: 'Excellent' };
  }
  if (safeTotal >= 60) {
    return { grade: 'B', remark: 'Very Good' };
  }
  if (safeTotal >= 50) {
    return { grade: 'C', remark: 'Good' };
  }
  if (safeTotal >= 45) {
    return { grade: 'D', remark: 'Fair' };
  }
  if (safeTotal >= 40) {
    return { grade: 'E', remark: 'Pass' };
  }
  return { grade: 'F', remark: 'Fail' };
}

/**
 * Computes normalized subject score, safely handling null/undefined inputs during summation.
 * Returns null for completely unentered/unoffered subjects (where both CA and Exam are null/undefined).
 */
export function normalizeSubjectScore(
  caScore: number | null | undefined,
  examScore: number | null | undefined,
  subjectName: string
): NormalizedScore | null {
  if (caScore == null && examScore == null) {
    return null;
  }

  const ca = caScore ?? 0;
  const exam = examScore ?? 0;
  const totalScore = Math.round((ca + exam) * 100) / 100;
  const { grade, remark } = calculateGradeAndRemark(totalScore);

  return {
    subjectName,
    caScore: ca,
    examScore: exam,
    totalScore,
    grade,
    remark,
  };
}

/**
 * Deduplicates results by subjectId (falling back to subjectName) and excludes unoffered subjects.
 */
export function prepareReportCardResults<
  T extends {
    subjectId?: string;
    subject?: { id?: string; name: string };
    subjectName?: string;
    caScore?: number | null;
    examScore?: number | null;
  }
>(rows: T[]): NormalizedScore[] {
  const seenSubjects = new Set<string>();
  const prepared: NormalizedScore[] = [];

  for (const row of rows) {
    const subjectName = row.subject?.name ?? row.subjectName ?? 'Unknown Subject';
    const dedupeKey = row.subjectId ?? row.subject?.id ?? subjectName.toLowerCase();

    if (seenSubjects.has(dedupeKey)) {
      continue;
    }

    const normalized = normalizeSubjectScore(row.caScore, row.examScore, subjectName);
    if (!normalized) {
      continue;
    }

    seenSubjects.add(dedupeKey);
    prepared.push(normalized);
  }

  return prepared;
}

/**
 * Aggregates student scores across offered subjects only.
 */
export function aggregateStudentScores(
  results: Array<{ totalScore?: number | null; caScore?: number | null; examScore?: number | null }>
): {
  totalAggregate: number;
  subjectCount: number;
  totalObtainable: number;
  average: string;
} {
  let totalAggregate = 0;
  let subjectCount = 0;

  for (const row of results) {
    // Exclude unoffered/unentered rows if both components and total are null/undefined
    if (row.totalScore == null && row.caScore == null && row.examScore == null) {
      continue;
    }
    const rowTotal = row.totalScore ?? ((row.caScore ?? 0) + (row.examScore ?? 0));
    totalAggregate += Number.isFinite(rowTotal) ? rowTotal : 0;
    subjectCount += 1;
  }

  const roundedAggregate = Math.round(totalAggregate * 100) / 100;
  const totalObtainable = subjectCount * 100;
  const average = subjectCount > 0 ? (roundedAggregate / subjectCount).toFixed(2) : '0.00';

  return {
    totalAggregate: roundedAggregate,
    subjectCount,
    totalObtainable,
    average,
  };
}
