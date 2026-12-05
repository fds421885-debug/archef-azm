export type FileNamingStatus = 'renamed_after_review' | 'kept_original_name';

export interface OrganizedFile {
  id: string;
  originalName: string; 
  finalName: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  namingStatus: FileNamingStatus;
  summary: string;
  classificationReason: string;
  addedAt: string;
  batchId: string;
}

export interface DeletedDuplicateEntry {
  id: string;
  originalName: string;
  sizeBytes: number;
  sha256: string;
  matchedFileId: string;
  matchedFileName: string;
  matchedFolderName: string;
  duplicateType: 'exact_hash' | 'content_duplicate';
  reason: string;
  detectedAt: string;
  batchId: string;
}

export interface BatchReportItem {
  originalName: string;
  status: 'renamed_after_review' | 'kept_original_name' | 'deleted_duplicate';
  finalName: string | null;
  folderName: string | null;
  matchedDuplicateName: string | null;
  summary: string;
  reason: string;
  fileId: string | null;
  sizeBytes: number;
}

export interface WorkspaceSnapshot {
  folders: string[];
  files: OrganizedFile[];
  deletedDuplicates: DeletedDuplicateEntry[];
  lastBatchReport: BatchReportItem[];
}

export interface SmartAuditReport {
  verifiedCount: number;
  repairedCount: number;
  importedCount: number;
  cleanedOrphanBlobs: number;
  missingCount: number;
  totalFiles: number;
  scannedAt: string;
}

export interface SmartAuditResponse {
  workspace: WorkspaceSnapshot;
  audit: SmartAuditReport;
}
