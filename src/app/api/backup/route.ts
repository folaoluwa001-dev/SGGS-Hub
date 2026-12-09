import { NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { requireAuth, logAuditEvent } from '@/lib/auth';
import { db } from '@/lib/db';
import {
  createBackup,
  deleteBackupFile,
  exportBackupJson,
  listBackups,
  restoreBackup,
  restoreFromBackupPayload,
} from '@/services/backup';

export const dynamic = 'force-dynamic';

function revalidateAllPaths() {
  revalidatePath('/admin');
  revalidatePath('/teacher');
  revalidatePath('/bursar');
  revalidatePath('/result-checker');
  revalidatePath('/admissions');
  revalidatePath('/api/results/pdf');
  revalidatePath('/api/results/pdf/bulk');
  revalidatePath('/api/public/check-result');
}

// 1. GET: Fetch backup history OR download a fresh structured JSON backup (?download=1)
export async function GET(request: Request) {
  try {
    const sessionUser = await requireAuth(['SUPER_ADMIN']);
    const { searchParams } = new URL(request.url);
    const shouldDownload = searchParams.get('download') === '1' || searchParams.get('format') === 'json';

    if (shouldDownload) {
      const { fileName, jsonString, sizeBytes } = await exportBackupJson();
      const sizeStr = `${(sizeBytes / 1024).toFixed(2)} KB`;

      await db.backup.create({
        data: {
          fileName,
          fileSize: sizeStr,
          backupType: 'Manual',
          status: 'Success',
        },
      });

      await logAuditEvent(
        'Backup Created',
        `Admin exported JSON backup: ${fileName} (${sizeStr})`,
        sessionUser.userId,
        request.headers.get('x-forwarded-for') || '127.0.0.1',
        request.headers.get('user-agent') || 'Unknown'
      );

      return new Response(jsonString, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Cache-Control': 'no-store, max-age=0',
        },
      });
    }

    const backups = await listBackups();
    return NextResponse.json(backups);
  } catch (error: any) {
    const status = error.status || 500;
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status });
  }
}

// 2. POST: Trigger a manual backup OR restore from uploaded JSON payload
export async function POST(request: Request) {
  try {
    const sessionUser = await requireAuth(['SUPER_ADMIN']);
    let body: any = null;

    try {
      const text = await request.text();
      if (text.trim()) {
        body = JSON.parse(text);
      }
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
    }

    if (body && (body.action === 'restore' || body.payload)) {
      const payload = body.payload ?? body;
      const report = await restoreFromBackupPayload(payload, sessionUser.userId);
      revalidateAllPaths();
      return NextResponse.json({ success: true, report });
    }

    const backupLog = await createBackup('Manual');
    return NextResponse.json({ success: true, backup: backupLog });
  } catch (error: any) {
    const status = error.status || 500;
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status });
  }
}

// 3. PUT: Restore from a stored backup fileName or uploaded JSON payload
export async function PUT(request: Request) {
  try {
    const sessionUser = await requireAuth(['SUPER_ADMIN']);
    const body = await request.json();

    if (body?.payload) {
      const report = await restoreFromBackupPayload(body.payload, sessionUser.userId);
      revalidateAllPaths();
      return NextResponse.json({ success: true, report });
    }

    const { fileName } = body || {};
    if (!fileName) {
      return NextResponse.json({ error: 'fileName or JSON payload is required for restore' }, { status: 400 });
    }

    const report = await restoreBackup(fileName, sessionUser.userId);
    revalidateAllPaths();
    return NextResponse.json({ success: true, report });
  } catch (error: any) {
    const status = error.status || 500;
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status });
  }
}

// 4. DELETE: Remove a backup record and file
export async function DELETE(request: Request) {
  try {
    await requireAuth(['SUPER_ADMIN']);
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Backup ID is required' }, { status: 400 });
    }

    const success = await deleteBackupFile(id);
    return NextResponse.json({ success });
  } catch (error: any) {
    const status = error.status || 500;
    return NextResponse.json({ error: error.message || 'Internal Server Error' }, { status });
  }
}
