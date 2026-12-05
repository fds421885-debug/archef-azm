import { SmartAuditResponse, WorkspaceSnapshot } from '../types/organizer';

async function handleJsonResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = 'حدث خطأ غير متوقع في الخادم.';
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string') {
        message = data.error;
      }
    } catch {
      // Ignore parse error
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export async function fetchWorkspace(): Promise<WorkspaceSnapshot> {
  const res = await fetch('/api/workspace', { cache: 'no-store' });
  return handleJsonResponse<WorkspaceSnapshot>(res);
}

export async function uploadAndOrganizeFiles(
  files: File[],
  targetFolder?: string
): Promise<WorkspaceSnapshot> {
  const formData = new FormData();
  const originalNames = files.map((f) => f.name);
  formData.append('originalNames', JSON.stringify(originalNames));
  if (targetFolder && targetFolder !== 'AUTO') {
    formData.append('targetFolder', targetFolder);
  }
  for (const file of files) {
    formData.append('files', file, file.name);
  }

  const res = await fetch('/api/organize-files', {
    method: 'POST',
    body: formData,
  });
  return handleJsonResponse<WorkspaceSnapshot>(res);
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
