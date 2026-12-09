import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { db } from '@/lib/db';
import { requireAuth, logAuditEvent } from '@/lib/auth';
import { computeAutoRemarkFromData } from '@/lib/reportCard';
import { sanitizeSingleLineRemark } from '@/lib/principalRemark';

export const dynamic = 'force-dynamic';

function revalidateRemarkPaths() {
  revalidatePath('/teacher');
  revalidatePath('/admin');
  revalidatePath('/result-checker');
  revalidatePath('/api/results/pdf');
  revalidatePath('/api/results/pdf/bulk');
  revalidatePath('/api/public/check-result');
}

// GET: Fetch students in a class with their auto-generated and saved principal remarks
export async function GET(request: Request) {
  try {
    await requireAuth(['SUPER_ADMIN', 'TEACHER']);

    const { searchParams } = new URL(request.url);
    const classId = searchParams.get('classId')?.trim();
    const classCategory = searchParams.get('classCategory')?.trim();
    const termId = searchParams.get('termId')?.trim();
    const sessionId = searchParams.get('sessionId')?.trim();

    if ((!classId && !classCategory) || !termId || !sessionId) {
      return NextResponse.json(
        { error: 'classId (or classCategory), termId, and sessionId are required' },
        { status: 400 }
      );
    }

    let targetClassIds: string[] = [];
    if (classId) {
      targetClassIds = [classId];
    } else if (classCategory) {
      const allClasses = await db.class.findMany();
      targetClassIds = allClasses
        .filter((c) => c.name.trim().toUpperCase().startsWith(classCategory.toUpperCase()))
        .map((c) => c.id);
    }

    if (targetClassIds.length === 0) {
      return NextResponse.json([]);
    }

    // Include students currently in the class(es) as well as any student with
    // attendance recorded in the class(es) for the selected session & term
    const [directStudents, classAttendances] = await Promise.all([
      db.student.findMany({
        where: { classId: { in: targetClassIds } },
        select: {
          id: true,
          admissionNumber: true,
          fullName: true,
          gender: true,
        },
        orderBy: { fullName: 'asc' },
      }),
      db.attendance.findMany({
        where: {
          classId: { in: targetClassIds },
          termId,
          sessionId,
        },
        select: { studentId: true },
      }),
    ]);

    const studentMap = new Map(directStudents.map((s) => [s.id, s]));
    const missingStudentIds = classAttendances
      .map((a) => a.studentId)
      .filter((id) => !studentMap.has(id));

    if (missingStudentIds.length > 0) {
      const extraStudents = await db.student.findMany({
        where: { id: { in: missingStudentIds } },
        select: {
          id: true,
          admissionNumber: true,
          fullName: true,
          gender: true,
        },
      });
      for (const s of extraStudents) {
        studentMap.set(s.id, s);
      }
    }

    const students = Array.from(studentMap.values()).sort((a, b) =>
      a.fullName.localeCompare(b.fullName)
    );

    const studentIds = students.map((s) => s.id);
    if (studentIds.length === 0) {
      return NextResponse.json([]);
    }

    const [results, attendances, savedRemarks] = await Promise.all([
      db.result.findMany({
        where: {
          studentId: { in: studentIds },
          termId,
          sessionId,
        },
        include: { subject: true },
      }),
      db.attendance.findMany({
        where: {
          studentId: { in: studentIds },
          termId,
          sessionId,
        },
      }),
      db.principalRemark.findMany({
        where: {
          studentId: { in: studentIds },
          termId,
          sessionId,
        },
      }),
    ]);

    const resultsByStudent = new Map<string, typeof results>();
    for (const r of results) {
      const list = resultsByStudent.get(r.studentId) || [];
      list.push(r);
      resultsByStudent.set(r.studentId, list);
    }

    const attendanceByStudent = new Map<string, (typeof attendances)[number]>();
    for (const a of attendances) {
      attendanceByStudent.set(a.studentId, a);
    }

    const savedByStudent = new Map<string, (typeof savedRemarks)[number]>();
    for (const rem of savedRemarks) {
      savedByStudent.set(rem.studentId, rem);
    }

    const payload = students.map((student) => {
      const studentResults = resultsByStudent.get(student.id) || [];
      const studentAtt = attendanceByStudent.get(student.id) || null;
      const saved = savedByStudent.get(student.id);

      const { autoRemark, average, subjectCount, attendanceSummary } =
        computeAutoRemarkFromData(studentResults, studentAtt);

      const isCustom = Boolean(saved?.isCustom && saved.remark.trim().length > 0);
      const remark = isCustom ? sanitizeSingleLineRemark(saved!.remark) : autoRemark;

      return {
        studentId: student.id,
        admissionNumber: student.admissionNumber,
        fullName: student.fullName,
        average,
        subjectCount,
        attendancePercentage: attendanceSummary?.percentage ?? null,
        daysPresent: attendanceSummary?.daysPresent ?? null,
        totalDays: attendanceSummary?.totalDays ?? null,
        autoRemark,
        remark,
        isCustom,
      };
    });

    return NextResponse.json(payload);
  } catch (error: any) {
    const status = error.status || 500;
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status });
  }
}

// POST: Save principal remarks for one or more students in a session & term
export async function POST(request: Request) {
  try {
    const sessionUser = await requireAuth(['SUPER_ADMIN', 'TEACHER']);
    const body = await request.json();
    const ip = request.headers.get('x-forwarded-for') || '127.0.0.1';
    const userAgent = request.headers.get('user-agent') || 'Unknown';

    const rawRecords = Array.isArray(body.records) ? body.records : [body];
    if (rawRecords.length === 0) {
      return NextResponse.json({ error: 'No remark records provided' }, { status: 400 });
    }

    const sessionId = String(body.sessionId || rawRecords[0]?.sessionId || '').trim();
    const termId = String(body.termId || rawRecords[0]?.termId || '').trim();

    if (!sessionId || !termId) {
      return NextResponse.json(
        { error: 'sessionId and termId are required' },
        { status: 400 }
      );
    }

    const studentIds = rawRecords
      .map((r: any) => String(r?.studentId || '').trim())
      .filter(Boolean);

    const [results, attendances] = await Promise.all([
      db.result.findMany({
        where: {
          studentId: { in: studentIds },
          termId,
          sessionId,
        },
        include: { subject: true },
      }),
      db.attendance.findMany({
        where: {
          studentId: { in: studentIds },
          termId,
          sessionId,
        },
      }),
    ]);

    const resultsByStudent = new Map<string, typeof results>();
    for (const r of results) {
      const list = resultsByStudent.get(r.studentId) || [];
      list.push(r);
      resultsByStudent.set(r.studentId, list);
    }

    const attendanceByStudent = new Map<string, (typeof attendances)[number]>();
    for (const a of attendances) {
      attendanceByStudent.set(a.studentId, a);
    }

    const savedRecords = [];

    for (const item of rawRecords) {
      const studentId = String(item?.studentId || '').trim();
      if (!studentId) continue;

      const rawRemark = typeof item?.remark === 'string' ? sanitizeSingleLineRemark(item.remark) : '';
      const wantsCustom = Boolean(item?.isCustom) && rawRemark.length > 0;

      const { autoRemark } = computeAutoRemarkFromData(
        resultsByStudent.get(studentId) || [],
        attendanceByStudent.get(studentId) || null
      );

      // Crucial fallback guarantee: never persist a blank remark; resolve auto-generated if not custom
      const finalRemark = wantsCustom ? rawRemark : autoRemark;
      const finalIsCustom = wantsCustom && rawRemark !== autoRemark;

      const record = await db.principalRemark.upsert({
        where: {
          studentId_termId_sessionId: {
            studentId,
            termId,
            sessionId,
          },
        },
        update: {
          remark: finalRemark,
          isCustom: finalIsCustom,
        },
        create: {
          studentId,
          termId,
          sessionId,
          remark: finalRemark,
          isCustom: finalIsCustom,
        },
      });

      savedRecords.push(record);
    }

    await logAuditEvent(
      'Principal Remarks Updated',
      `Saved principal remarks for ${savedRecords.length} student(s) by ${sessionUser.username}`,
      sessionUser.userId,
      ip,
      userAgent
    );

    revalidateRemarkPaths();

    return NextResponse.json({
      success: true,
      count: savedRecords.length,
      message: `Principal remarks saved for ${savedRecords.length} student(s).`,
      records: savedRecords,
    });
  } catch (error: any) {
    console.error('Principal remarks save error:', error);
    const status = error.status || 500;
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status });
  }
}
