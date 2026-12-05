import { BatchReportItem, SmartAuditResponse, WorkspaceSnapshot } from '../types/organizer';

export interface UploadProgressInfo {
  fileIndex: number;
  totalFiles: number;
  fileName: string;
  percent: number;
  phase: 'uploading' | 'processing';
}

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks (safe under proxy limits)

async function handleJsonResponse<T>(res: Response): Promise<T> {
  const rawText = await res.text();
  if (!res.ok) {
    let message = '';
    try {
      const data = JSON.parse(rawText) as { error?: unknown };
      if (data && typeof data.error === 'string' && data.error.trim()) {
        message = data.error;
      }
    } catch {
      // Non-JSON response from proxy/server
    }
    if (!message) {
      if (res.status === 413) {
        message = 'حجم الطلب يتجاوز الحد المسموح به في الشبكة، يرجى إعادة المحاولة.';
      } else if (res.status === 502 || res.status === 504) {
        message = 'انتهت مهلة الاتصال بالخادم أثناء معالجة الملف، يرجى المحاولة مرة أخرى.';
      } else {
        message = `حدث خطأ في الخادم (رمز ${res.status}).`;
      }
    }
    throw new Error(message);
  }
  return JSON.parse(rawText) as T;
}

export async function fetchWorkspace(): Promise<WorkspaceSnapshot> {
  const res = await fetch('/api/workspace', { cache: 'no-store' });
  return handleJsonResponse<WorkspaceSnapshot>(res);
}

async function uploadSingleFileChunked(
  file: File,
  options: {
    fileIndex: number;
    totalFiles: number;
    targetFolder?: string;
    batchId: string;
    resetBatchReport: boolean;
    onProgress?: (info: UploadProgressInfo) => void;
  }
): Promise<{ workspace: WorkspaceSnapshot; item: BatchReportItem }> {
  const { fileIndex, totalFiles, targetFolder, batchId, resetBatchReport, onProgress } = options;
  const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));

  onProgress?.({
    fileIndex: fileIndex + 1,
    totalFiles,
    fileName: file.name,
    percent: 0,
    phase: 'uploading',
  });

  const initRes = await fetch('/api/uploads/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      totalSize: file.size,
      totalChunks,
      mimeType: file.type || 'application/octet-stream',
    }),
  });
  const { uploadId } = await handleJsonResponse<{ uploadId: string }>(initRes);

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * CHUNK_SIZE;
    const end = Math.min(file.size, start + CHUNK_SIZE);
    const chunkBlob = file.slice(start, end);

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = new FormData();
        fd.append('uploadId', uploadId);
        fd.append('chunkIndex', String(chunkIndex));
        fd.append('chunk', chunkBlob, `chunk_${chunkIndex}`);

        const chunkRes = await fetch('/api/uploads/chunk', {
          method: 'POST',
          body: fd,
        });
        await handleJsonResponse<{ ok: boolean }>(chunkRes);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) {
      throw lastErr;
    }

    onProgress?.({
      fileIndex: fileIndex + 1,
      totalFiles,
      fileName: file.name,
      percent: Math.round(((chunkIndex + 1) / totalChunks) * 100),
      phase: 'uploading',
    });
  }

  onProgress?.({
    fileIndex: fileIndex + 1,
    totalFiles,
    fileName: file.name,
    percent: 100,
    phase: 'processing',
  });

  const completeRes = await fetch('/api/uploads/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uploadId,
      originalName: file.name,
      mimeType: file.type || 'application/octet-stream',
      targetFolder: targetFolder && targetFolder !== 'AUTO' ? targetFolder : 'AUTO',
      batchId,
      resetBatchReport,
      fileIndex,
    }),
  });

  return handleJsonResponse<{ workspace: WorkspaceSnapshot; item: BatchReportItem }>(completeRes);
}

export async function uploadAndOrganizeFiles(
  files: File[],
  targetFolder?: string,
  callbacks?: {
    onProgress?: (info: UploadProgressInfo) => void;
    onFileComplete?: (workspace: WorkspaceSnapshot, completedIndex: number) => void;
  }
): Promise<WorkspaceSnapshot> {
  if (files.length === 0) {
    throw new Error('يرجى اختيار ملف واحد على الأقل.');
  }

  const batchId = `batch-${Date.now()}`;
  let latestWorkspace: WorkspaceSnapshot | null = null;

  for (let i = 0; i < files.length; i++) {
    const result = await uploadSingleFileChunked(files[i], {
      fileIndex: i,
      totalFiles: files.length,
      targetFolder,
      batchId,
      resetBatchReport: i === 0,
      onProgress: callbacks?.onProgress,
    });
    latestWorkspace = result.workspace;
    callbacks?.onFileComplete?.(result.workspace, i);
  }

  if (!latestWorkspace) {
    return fetchWorkspace();
  }
  return latestWorkspace;
}

export async function createFolder(name: string): Promise<WorkspaceSnapshot> {
  const res = await fetch('/api/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return handleJsonResponse<WorkspaceSnapshot>(res);
}

export async function updateOrganizedFile(
  id: string,
  updates: { finalName?: string; folderName?: string }
): Promise<WorkspaceSnapshot> {
  const res = await fetch(`/api/files/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
  return handleJsonResponse<WorkspaceSnapshot>(res);
}

export async function deleteOrganizedFile(id: string): Promise<WorkspaceSnapshot> {
  const res = await fetch(`/api/files/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return handleJsonResponse<WorkspaceSnapshot>(res);
}

export function getFileDownloadUrl(fileId: string): string {
  return `/api/download/file/${encodeURIComponent(fileId)}`;
}

export function getFilePreviewUrl(fileId: string): string {
  return `/api/preview/file/${encodeURIComponent(fileId)}`;
}

export async function fetchFilePreviewText(
  fileId: string
): Promise<{ text: string; truncated: boolean }> {
  const res = await fetch(`/api/preview/text/${encodeURIComponent(fileId)}`);
  return handleJsonResponse<{ text: string; truncated: boolean }>(res);
}

export function getFolderZipDownloadUrl(folderName: string): string {
  return `/api/download/folder/${encodeURIComponent(folderName)}`;
}

export function getAllFoldersZipDownloadUrl(): string {
  return '/api/download/all';
}

export async function runSmartAudit(): Promise<SmartAuditResponse> {
  const res = await fetch('/api/smart-audit', {
    method: 'POST',
  });
  return handleJsonResponse<SmartAuditResponse>(res);
}
