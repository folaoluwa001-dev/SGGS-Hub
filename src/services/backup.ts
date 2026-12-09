import fs from 'fs';
import path from 'path';
import { db } from '../lib/db';

const BACKUP_DIR = path.join(process.cwd(), 'backups');

export const BACKUP_SCHEMA_VERSION = '2.0.0';
export const BACKUP_APP_ID = 'SGGS-Hub';

export interface BackupMeta {
  version: string;
  exportedAt: string;
  app: string;
}

export interface BackupDataCollections {
  classes: any[];
  sessions: any[];
  terms: any[];
  subjects: any[];
  settings: any[];
  feeCategories: any[];
  events: any[];
  students: any[];
  results: any[];
  attendances: any[];
  principalRemarks: any[];
  payments: any[];
  applications: any[];
  entranceQuestions: any[];
}

export interface SystemBackupPayload {
  meta: BackupMeta;
  data: BackupDataCollections;
}

export interface RestoreReport {
  success: boolean;
  backupVersion: string;
  exportedAt: string | null;
  restoredCounts: Record<string, number>;
  skippedTables: string[];
  warnings: string[];
}

const KNOWN_COLLECTION_KEYS: Array<keyof BackupDataCollections> = [
  'classes',
  'sessions',
  'terms',
  'subjects',
  'settings',
  'feeCategories',
  'events',
  'students',
  'results',
  'attendances',
  'principalRemarks',
  'payments',
  'applications',
  'entranceQuestions',
];

function ensureBackupDir() {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

function formatBytes(bytes: number, decimals = 2): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

function parseOptionalDate(val: unknown): Date | null {
  if (val === null || val === undefined || val === '') return null;
  const d = new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseRequiredDate(val: unknown, fallback = new Date()): Date {
  const d = parseOptionalDate(val);
  return d ?? fallback;
}

/**
 * Generates a deterministic, versioned JSON backup of all domain data
 * in foreign-key dependency order (excluding auth secrets and transient logs).
 */
export async function generateBackupPayload(): Promise<SystemBackupPayload> {
  const [
    classes,
    sessions,
    terms,
    subjects,
    settings,
    feeCategories,
    events,
    students,
    results,
    attendances,
    principalRemarks,
    payments,
    applications,
    entranceQuestions,
  ] = await Promise.all([
    db.class.findMany({ orderBy: { name: 'asc' } }),
    db.session.findMany({ orderBy: { name: 'asc' } }),
    db.term.findMany({ orderBy: { name: 'asc' } }),
    db.subject.findMany({ orderBy: { name: 'asc' } }),
    db.settings.findMany({ orderBy: { key: 'asc' } }),
    db.feeCategory.findMany({ orderBy: { id: 'asc' } }),
    db.event.findMany({ orderBy: { id: 'asc' } }),
    db.student.findMany({ orderBy: { id: 'asc' } }),
    db.result.findMany({ orderBy: { id: 'asc' } }),
    db.attendance.findMany({ orderBy: { id: 'asc' } }),
    db.principalRemark.findMany({ orderBy: { id: 'asc' } }),
    db.payment.findMany({ orderBy: { id: 'asc' } }),
    db.application.findMany({ orderBy: { id: 'asc' } }),
    db.entranceQuestion.findMany({ orderBy: { id: 'asc' } }),
  ]);

  return {
    meta: {
      version: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      app: BACKUP_APP_ID,
    },
    data: {
      classes,
      sessions,
      terms,
      subjects,
      settings,
      feeCategories,
      events,
      students,
      results,
      attendances,
      principalRemarks,
      payments,
      applications,
      entranceQuestions,
    },
  };
}

/**
 * Exports the structured JSON backup with a deterministic filename.
 */
export async function exportBackupJson(): Promise<{
  fileName: string;
  jsonString: string;
  sizeBytes: number;
  payload: SystemBackupPayload;
}> {
  const payload = await generateBackupPayload();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `sggs_backup_${timestamp}.json`;
  const jsonString = JSON.stringify(payload, null, 2);
  const sizeBytes = Buffer.byteLength(jsonString, 'utf8');

  return { fileName, jsonString, sizeBytes, payload };
}

/**
 * Creates a system JSON backup snapshot, stores a copy on disk when writable,
 * and records the backup entry in the Backup & AuditLog tables.
 */
export async function createBackup(backupType: 'Auto' | 'Manual'): Promise<any> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFileName = `sggs_backup_${backupType.toLowerCase()}_${timestamp}.json`;

  try {
    const { jsonString, sizeBytes } = await exportBackupJson();
    const sizeStr = formatBytes(sizeBytes);

    try {
      ensureBackupDir();
      fs.writeFileSync(path.join(BACKUP_DIR, backupFileName), jsonString, 'utf8');
    } catch (fsErr) {
      console.warn('Backup disk write skipped (non-writable filesystem):', fsErr);
    }

    const backupLog = await db.backup.create({
      data: {
        fileName: backupFileName,
        fileSize: sizeStr,
        backupType,
        status: 'Success',
      },
    });

    await db.auditLog.create({
      data: {
        action: 'Backup Created',
        details: `System JSON backup (${backupType}) created successfully: ${backupFileName} (${sizeStr})`,
        ipAddress: '127.0.0.1',
        userAgent: 'System Service',
      },
    });

    return backupLog;
  } catch (error: any) {
    console.error('Backup creation failed:', error);

    await db.backup.create({
      data: {
        fileName: backupFileName,
        fileSize: '0 Bytes',
        backupType,
        status: 'Failed',
      },
    });

    throw new Error(`Backup failed: ${error.message}`);
  }
}

/**
 * Schema-drift-safe restore protocol.
 * - Missing tables/keys in backup are skipped cleanly without modifying those tables.
 * - Unknown top-level keys or extra fields on records are safely ignored.
 * - Restores in strict foreign-key dependency order inside a transaction.
 */
export async function restoreFromBackupPayload(
  rawInput: unknown,
  restoringUserId?: string
): Promise<RestoreReport> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('Invalid backup JSON: expected a JSON object.');
  }

  const root = rawInput as Record<string, any>;
  const meta = root.meta && typeof root.meta === 'object' ? root.meta : {};
  const dataSource: Record<string, any> =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? root.data
      : root;

  const hasAnyKnownKey = KNOWN_COLLECTION_KEYS.some((key) => Array.isArray(dataSource[key]));
  if (!hasAnyKnownKey) {
    throw new Error(
      'Invalid backup JSON: no recognized domain data collections (e.g., students, classes, sessions, results) were found.'
    );
  }

  const restoredCounts: Record<string, number> = {};
  const skippedTables: string[] = [];
  const warnings: string[] = [];

  for (const key of KNOWN_COLLECTION_KEYS) {
    if (!Array.isArray(dataSource[key])) {
      skippedTables.push(key);
    } else {
      restoredCounts[key] = 0;
    }
  }

  // Pre-fetch existing users so Payment.recordedBy never fails FK checks
  const existingUsers = await db.user.findMany({ select: { id: true } });
  const existingUserIds = new Set(existingUsers.map((u) => u.id));
  const fallbackRecorderId =
    (restoringUserId && existingUserIds.has(restoringUserId) ? restoringUserId : existingUsers[0]?.id) ||
    null;

  await db.$transaction(
    async (tx) => {
      // 1. Classes
      if (Array.isArray(dataSource.classes)) {
        for (const row of dataSource.classes) {
          if (!row?.id || !row?.name) continue;
          await tx.class.upsert({
            where: { name: String(row.name) },
            update: { level: String(row.level || 'JUNIOR') },
            create: {
              id: String(row.id),
              name: String(row.name),
              level: String(row.level || 'JUNIOR'),
            },
          });
          restoredCounts.classes++;
        }
      }

      // 2. Sessions
      if (Array.isArray(dataSource.sessions)) {
        for (const row of dataSource.sessions) {
          if (!row?.id || !row?.name) continue;
          await tx.session.upsert({
            where: { name: String(row.name) },
            update: { active: Boolean(row.active) },
            create: {
              id: String(row.id),
              name: String(row.name),
              active: Boolean(row.active),
            },
          });
          restoredCounts.sessions++;
        }
      }

      // 3. Terms
      if (Array.isArray(dataSource.terms)) {
        for (const row of dataSource.terms) {
          if (!row?.id || !row?.name) continue;
          const resumptionDate = parseOptionalDate(row.resumptionDate);
          await tx.term.upsert({
            where: { name: String(row.name) },
            update: {
              active: Boolean(row.active),
              resumptionDate,
            },
            create: {
              id: String(row.id),
              name: String(row.name),
              active: Boolean(row.active),
              resumptionDate,
            },
          });
          restoredCounts.terms++;
        }
      }

      // 4. Subjects
      if (Array.isArray(dataSource.subjects)) {
        for (const row of dataSource.subjects) {
          if (!row?.id || !row?.name) continue;
          await tx.subject.upsert({
            where: { name: String(row.name) },
            update: { description: row.description ?? null },
            create: {
              id: String(row.id),
              name: String(row.name),
              description: row.description ?? null,
            },
          });
          restoredCounts.subjects++;
        }
      }

      // 5. Settings
      if (Array.isArray(dataSource.settings)) {
        for (const row of dataSource.settings) {
          if (!row?.key) continue;
          await tx.settings.upsert({
            where: { key: String(row.key) },
            update: { value: String(row.value ?? '') },
            create: {
              id: row.id ? String(row.id) : undefined,
              key: String(row.key),
              value: String(row.value ?? ''),
            },
          });
          restoredCounts.settings++;
        }
      }

      // Build ID resolution maps for Class / Session / Term / Subject in case target DB had pre-seeded IDs
      const [dbClasses, dbSessions, dbTerms, dbSubjects] = await Promise.all([
        tx.class.findMany(),
        tx.session.findMany(),
        tx.term.findMany(),
        tx.subject.findMany(),
      ]);

      const classIdMap = new Map<string, string>();
      for (const c of dbClasses) classIdMap.set(c.id, c.id);
      if (Array.isArray(dataSource.classes)) {
        for (const row of dataSource.classes) {
          const match = dbClasses.find((c) => c.name === String(row?.name));
          if (row?.id && match) classIdMap.set(String(row.id), match.id);
        }
      }

      const sessionIdMap = new Map<string, string>();
      for (const s of dbSessions) sessionIdMap.set(s.id, s.id);
      if (Array.isArray(dataSource.sessions)) {
        for (const row of dataSource.sessions) {
          const match = dbSessions.find((s) => s.name === String(row?.name));
          if (row?.id && match) sessionIdMap.set(String(row.id), match.id);
        }
      }

      const termIdMap = new Map<string, string>();
      for (const t of dbTerms) termIdMap.set(t.id, t.id);
      if (Array.isArray(dataSource.terms)) {
        for (const row of dataSource.terms) {
          const match = dbTerms.find((t) => t.name === String(row?.name));
          if (row?.id && match) termIdMap.set(String(row.id), match.id);
        }
      }

      const subjectIdMap = new Map<string, string>();
      for (const s of dbSubjects) subjectIdMap.set(s.id, s.id);
      if (Array.isArray(dataSource.subjects)) {
        for (const row of dataSource.subjects) {
          const match = dbSubjects.find((s) => s.name === String(row?.name));
          if (row?.id && match) subjectIdMap.set(String(row.id), match.id);
        }
      }

      // 6. Fee Categories
      if (Array.isArray(dataSource.feeCategories)) {
        for (const row of dataSource.feeCategories) {
          const resolvedClassId = classIdMap.get(String(row?.classId || ''));
          if (!row?.name || !resolvedClassId) {
            warnings.push(`Skipped feeCategory "${row?.name || row?.id || 'unknown'}": missing class reference.`);
            continue;
          }
          await tx.feeCategory.upsert({
            where: { name_classId: { name: String(row.name), classId: resolvedClassId } },
            update: { defaultAmount: Number(row.defaultAmount ?? 0) },
            create: {
              id: row.id ? String(row.id) : undefined,
              name: String(row.name),
              defaultAmount: Number(row.defaultAmount ?? 0),
              classId: resolvedClassId,
            },
          });
          restoredCounts.feeCategories++;
        }
      }

      // 7. Events
      if (Array.isArray(dataSource.events)) {
        for (const row of dataSource.events) {
          if (!row?.id || !row?.title) continue;
          await tx.event.upsert({
            where: { id: String(row.id) },
            update: {
              title: String(row.title),
              description: String(row.description ?? ''),
              eventDate: parseRequiredDate(row.eventDate),
              category: String(row.category ?? 'academic'),
            },
            create: {
              id: String(row.id),
              title: String(row.title),
              description: String(row.description ?? ''),
              eventDate: parseRequiredDate(row.eventDate),
              category: String(row.category ?? 'academic'),
              createdAt: parseRequiredDate(row.createdAt),
            },
          });
          restoredCounts.events++;
        }
      }

      // 8. Students
      if (Array.isArray(dataSource.students)) {
        for (const row of dataSource.students) {
          const resolvedClassId = classIdMap.get(String(row?.classId || ''));
          const resolvedSessionId = sessionIdMap.get(String(row?.sessionId || ''));
          if (!row?.id || !row?.admissionNumber || !resolvedClassId || !resolvedSessionId) {
            warnings.push(`Skipped student "${row?.id || 'unknown'}": missing class or session reference.`);
            continue;
          }

          await tx.student.upsert({
            where: { id: String(row.id) },
            update: {
              admissionNumber: String(row.admissionNumber),
              fullName: String(row.fullName ?? ''),
              gender: String(row.gender ?? 'Male'),
              dateOfBirth: parseRequiredDate(row.dateOfBirth),
              address: String(row.address ?? ''),
              parentName: String(row.parentName ?? ''),
              parentPhone: String(row.parentPhone ?? ''),
              parentEmail: String(row.parentEmail ?? ''),
              classId: resolvedClassId,
              sessionId: resolvedSessionId,
              passportPhotograph: row.passportPhotograph ?? null,
            },
            create: {
              id: String(row.id),
              admissionNumber: String(row.admissionNumber),
              fullName: String(row.fullName ?? ''),
              gender: String(row.gender ?? 'Male'),
              dateOfBirth: parseRequiredDate(row.dateOfBirth),
              address: String(row.address ?? ''),
              parentName: String(row.parentName ?? ''),
              parentPhone: String(row.parentPhone ?? ''),
              parentEmail: String(row.parentEmail ?? ''),
              classId: resolvedClassId,
              sessionId: resolvedSessionId,
              passportPhotograph: row.passportPhotograph ?? null,
              createdAt: parseRequiredDate(row.createdAt),
            },
          });
          restoredCounts.students++;
        }
      }

      // 9. Results
      if (Array.isArray(dataSource.results)) {
        for (const row of dataSource.results) {
          const resolvedSubjectId = subjectIdMap.get(String(row?.subjectId || ''));
          const resolvedTermId = termIdMap.get(String(row?.termId || ''));
          const resolvedSessionId = sessionIdMap.get(String(row?.sessionId || ''));
          if (!row?.studentId || !resolvedSubjectId || !resolvedTermId || !resolvedSessionId) {
            warnings.push(`Skipped result "${row?.id || 'unknown'}": missing relational key.`);
            continue;
          }

          const caScore = Number(row.caScore ?? 0);
          const examScore = Number(row.examScore ?? 0);
          const totalScore = Number(row.totalScore ?? caScore + examScore);

          await tx.result.upsert({
            where: {
              studentId_subjectId_termId_sessionId: {
                studentId: String(row.studentId),
                subjectId: resolvedSubjectId,
                termId: resolvedTermId,
                sessionId: resolvedSessionId,
              },
            },
            update: {
              caScore,
              examScore,
              totalScore,
              grade: String(row.grade ?? 'F'),
              remark: String(row.remark ?? 'Fail'),
            },
            create: {
              id: row.id ? String(row.id) : undefined,
              studentId: String(row.studentId),
              subjectId: resolvedSubjectId,
              termId: resolvedTermId,
              sessionId: resolvedSessionId,
              caScore,
              examScore,
              totalScore,
              grade: String(row.grade ?? 'F'),
              remark: String(row.remark ?? 'Fail'),
            },
          });
          restoredCounts.results++;
        }
      }

      // 10. Attendances
      if (Array.isArray(dataSource.attendances)) {
        for (const row of dataSource.attendances) {
          const resolvedClassId = classIdMap.get(String(row?.classId || ''));
          const resolvedTermId = termIdMap.get(String(row?.termId || ''));
          const resolvedSessionId = sessionIdMap.get(String(row?.sessionId || ''));
          if (!row?.studentId || !resolvedClassId || !resolvedTermId || !resolvedSessionId) {
            warnings.push(`Skipped attendance "${row?.id || 'unknown'}": missing relational key.`);
            continue;
          }

          await tx.attendance.upsert({
            where: {
              studentId_termId_sessionId: {
                studentId: String(row.studentId),
                termId: resolvedTermId,
                sessionId: resolvedSessionId,
              },
            },
            update: {
              classId: resolvedClassId,
              daysPresent: Number(row.daysPresent ?? 0),
              totalDays: Number(row.totalDays ?? 0),
              percentage: Number(row.percentage ?? 0),
              remark: row.remark ?? null,
            },
            create: {
              id: row.id ? String(row.id) : undefined,
              studentId: String(row.studentId),
              classId: resolvedClassId,
              sessionId: resolvedSessionId,
              termId: resolvedTermId,
              daysPresent: Number(row.daysPresent ?? 0),
              totalDays: Number(row.totalDays ?? 0),
              percentage: Number(row.percentage ?? 0),
              remark: row.remark ?? null,
            },
          });
          restoredCounts.attendances++;
        }
      }

      // 11. Principal Remarks (skipped cleanly if absent in older backups!)
      if (Array.isArray(dataSource.principalRemarks)) {
        for (const row of dataSource.principalRemarks) {
          const resolvedTermId = termIdMap.get(String(row?.termId || ''));
          const resolvedSessionId = sessionIdMap.get(String(row?.sessionId || ''));
          if (!row?.studentId || !resolvedTermId || !resolvedSessionId || !row?.remark) {
            warnings.push(`Skipped principalRemark "${row?.id || 'unknown'}": missing relational key or remark.`);
            continue;
          }

          await tx.principalRemark.upsert({
            where: {
              studentId_termId_sessionId: {
                studentId: String(row.studentId),
                termId: resolvedTermId,
                sessionId: resolvedSessionId,
              },
            },
            update: {
              remark: String(row.remark),
              isCustom: Boolean(row.isCustom),
            },
            create: {
              id: row.id ? String(row.id) : undefined,
              studentId: String(row.studentId),
              sessionId: resolvedSessionId,
              termId: resolvedTermId,
              remark: String(row.remark),
              isCustom: Boolean(row.isCustom),
            },
          });
          restoredCounts.principalRemarks++;
        }
      }

      // 12. Payments
      if (Array.isArray(dataSource.payments)) {
        for (const row of dataSource.payments) {
          if (!row?.studentId || !row?.receiptNumber) continue;
          const recorderId = existingUserIds.has(String(row.recordedBy || ''))
            ? String(row.recordedBy)
            : fallbackRecorderId;

          if (!recorderId) {
            warnings.push(`Skipped payment "${row.receiptNumber}": no valid user account for recordedBy.`);
            continue;
          }

          await tx.payment.upsert({
            where: { receiptNumber: String(row.receiptNumber) },
            update: {
              studentId: String(row.studentId),
              amountPaid: Number(row.amountPaid ?? 0),
              totalExpected: Number(row.totalExpected ?? 0),
              balance: Number(row.balance ?? 0),
              category: String(row.category ?? 'Tuition'),
              paymentDate: parseRequiredDate(row.paymentDate),
              recordedBy: recorderId,
              description: row.description ?? null,
            },
            create: {
              id: row.id ? String(row.id) : undefined,
              studentId: String(row.studentId),
              amountPaid: Number(row.amountPaid ?? 0),
              totalExpected: Number(row.totalExpected ?? 0),
              balance: Number(row.balance ?? 0),
              category: String(row.category ?? 'Tuition'),
              receiptNumber: String(row.receiptNumber),
              paymentDate: parseRequiredDate(row.paymentDate),
              recordedBy: recorderId,
              description: row.description ?? null,
            },
          });
          restoredCounts.payments++;
        }
      }

      // 13. Applications
      if (Array.isArray(dataSource.applications)) {
        for (const row of dataSource.applications) {
          if (!row?.referenceNumber) continue;
          await tx.application.upsert({
            where: { referenceNumber: String(row.referenceNumber) },
            update: {
              studentName: String(row.studentName ?? ''),
              dob: parseRequiredDate(row.dob),
              gender: row.gender === 'Female' ? 'Female' : 'Male',
              targetClass: String(row.targetClass ?? 'JSS1'),
              parentName: String(row.parentName ?? ''),
              parentPhone: String(row.parentPhone ?? ''),
              parentWhatsapp: row.parentWhatsapp ?? null,
              residentialAddress: String(row.residentialAddress ?? ''),
              previousSchool: row.previousSchool ?? null,
              status:
                row.status === 'admitted' || row.status === 'rejected' ? row.status : 'pending',
              assignedStudentId: row.assignedStudentId ?? null,
              assignedClass: row.assignedClass ?? null,
              examMode: String(row.examMode ?? 'ONLINE'),
              examDate: parseOptionalDate(row.examDate),
              examScore: row.examScore !== null && row.examScore !== undefined ? Number(row.examScore) : null,
              examStatus: String(row.examStatus ?? 'pending'),
            },
            create: {
              id: row.id ? String(row.id) : undefined,
              referenceNumber: String(row.referenceNumber),
              studentName: String(row.studentName ?? ''),
              dob: parseRequiredDate(row.dob),
              gender: row.gender === 'Female' ? 'Female' : 'Male',
              targetClass: String(row.targetClass ?? 'JSS1'),
              parentName: String(row.parentName ?? ''),
              parentPhone: String(row.parentPhone ?? ''),
              parentWhatsapp: row.parentWhatsapp ?? null,
              residentialAddress: String(row.residentialAddress ?? ''),
              previousSchool: row.previousSchool ?? null,
              status:
                row.status === 'admitted' || row.status === 'rejected' ? row.status : 'pending',
              assignedStudentId: row.assignedStudentId ?? null,
              assignedClass: row.assignedClass ?? null,
              examMode: String(row.examMode ?? 'ONLINE'),
              examDate: parseOptionalDate(row.examDate),
              examScore: row.examScore !== null && row.examScore !== undefined ? Number(row.examScore) : null,
              examStatus: String(row.examStatus ?? 'pending'),
            },
          });
          restoredCounts.applications++;
        }
      }

      // 14. Entrance Questions
      if (Array.isArray(dataSource.entranceQuestions)) {
        for (const row of dataSource.entranceQuestions) {
          if (!row?.id || !row?.question) continue;
          await tx.entranceQuestion.upsert({
            where: { id: String(row.id) },
            update: {
              subject: String(row.subject ?? 'General'),
              question: String(row.question),
              options: typeof row.options === 'string' ? row.options : JSON.stringify(row.options ?? []),
              correctAnswer: Number(row.correctAnswer ?? 0),
              explanation: row.explanation ?? null,
              targetLevel: String(row.targetLevel ?? 'ALL'),
            },
            create: {
              id: String(row.id),
              subject: String(row.subject ?? 'General'),
              question: String(row.question),
              options: typeof row.options === 'string' ? row.options : JSON.stringify(row.options ?? []),
              correctAnswer: Number(row.correctAnswer ?? 0),
              explanation: row.explanation ?? null,
              targetLevel: String(row.targetLevel ?? 'ALL'),
            },
          });
          restoredCounts.entranceQuestions++;
        }
      }
    },
    { timeout: 60000 }
  );

  await db.auditLog.create({
    data: {
      action: 'Backup Restored',
      userId: restoringUserId || null,
      details: `Restored JSON backup (v${String(meta.version || 'unknown')}). Skipped missing tables: ${
        skippedTables.length > 0 ? skippedTables.join(', ') : 'none'
      }`,
      ipAddress: '127.0.0.1',
      userAgent: 'System Service',
    },
  });

  return {
    success: true,
    backupVersion: String(meta.version || 'unknown'),
    exportedAt: meta.exportedAt ? String(meta.exportedAt) : null,
    restoredCounts,
    skippedTables,
    warnings,
  };
}

/**
 * Restores the system database from a stored JSON backup file on disk.
 */
export async function restoreBackup(
  fileName: string,
  restoringUserId?: string
): Promise<RestoreReport> {
  const safeName = path.basename(fileName);
  const backupFilePath = path.join(BACKUP_DIR, safeName);

  if (!fs.existsSync(backupFilePath)) {
    throw new Error(`Backup file ${safeName} does not exist on disk. Please upload a JSON backup file instead.`);
  }

  if (!safeName.toLowerCase().endsWith('.json')) {
    throw new Error(`Unsupported legacy backup format (${safeName}). Please use a structured .json backup.`);
  }

  const rawText = fs.readFileSync(backupFilePath, 'utf8');
  const parsed = JSON.parse(rawText);
  return restoreFromBackupPayload(parsed, restoringUserId);
}

/**
 * Deletes a backup log record and its file if present.
 */
export async function deleteBackupFile(id: string): Promise<boolean> {
  const backup = await db.backup.findUnique({ where: { id } });
  if (!backup) {
    throw new Error('Backup record not found.');
  }

  const filePath = path.join(BACKUP_DIR, path.basename(backup.fileName));
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  await db.backup.delete({ where: { id } });
  return true;
}

/**
 * Lists all backup logs.
 */
export async function listBackups() {
  return db.backup.findMany({
    orderBy: { createdAt: 'desc' },
  });
}
