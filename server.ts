import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import JSZip from 'jszip';
import multer from 'multer';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

const DEFAULT_FOLDERS: string[] = [
  'الألعاب',
  'القيم',
  'المتون',
  'المنهج الإيماني',
  'المنهج التربوي',
  'المنهج التعليمي (قراءة)',
  'المنهج التعليمي (كتابة)',
  'المنهج القرءاني',
  'المنهج القصصي',
];

const WORKSPACE_DIR = path.resolve(__dirname, 'storage');
const BLOBS_DIR = path.join(WORKSPACE_DIR, 'blobs');
const LIBRARY_DIR = path.join(WORKSPACE_DIR, 'library');
const STATE_FILE = path.join(WORKSPACE_DIR, 'state.json');
const TMP_UPLOADS_DIR = path.join(WORKSPACE_DIR, 'tmp-uploads');
const LEGACY_WORKSPACE_DIR = path.join(os.tmpdir(), 'curriculum-organizer-workspace-v1');

interface OrganizedFileRecord {
  id: string;
  originalName: string;
  finalName: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  namingStatus: 'renamed_after_review' | 'kept_original_name';
  summary: string;
  classificationReason: string;
  addedAt: string;
  batchId: string;
}

interface DeletedDuplicateRecord {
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

interface BatchReportItem {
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

interface WorkspaceState {
  folders: string[];
  files: OrganizedFileRecord[];
  deletedDuplicates: DeletedDuplicateRecord[];
  lastBatchReport: BatchReportItem[];
  appliedBatches?: string[];
}

interface AIFileAnalysis {
  suggestedArabicName: string;
  targetFolderName: string;
  shouldCreateNewFolder: boolean;
  newFolderName: string;
  summary: string;
  classificationReason: string;
  duplicateOfExistingFileId: string | null;
  duplicateReason: string;
}

interface SmartAuditReport {
  verifiedCount: number;
  repairedCount: number;
  importedCount: number;
  cleanedOrphanBlobs: number;
  missingCount: number;
  totalFiles: number;
  scannedAt: string;
}

function getGenAIClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function computeSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitExtension(fileName: string): { stem: string; ext: string } {
  const trimmed = fileName.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot === -1) {
    return { stem: trimmed, ext: '' };
  }
  if (lastDot === 0) {
    return { stem: '', ext: trimmed.slice(1).toLowerCase() };
  }
  return {
    stem: trimmed.slice(0, lastDot),
    ext: trimmed.slice(lastDot + 1).toLowerCase(),
  };
}

function ensureExtension(suggestedName: string, extension: string): string {
  const cleaned = sanitizeFileName(suggestedName);
  if (!extension) {
    return cleaned || 'ملف_منظم';
  }
  const cleanExt = extension.replace(/^\./, '').toLowerCase();
  if (!cleanExt) {
    return cleaned || 'ملف_منظم';
  }
  if (cleaned.toLowerCase().endsWith(`.${cleanExt}`)) {
    return cleaned;
  }
  return `${cleaned || 'ملف_منظم'}.${cleanExt}`;
}

function isMeaninglessFileName(fileName: string): boolean {
  const { stem } = splitExtension(fileName);
  const trimmed = stem.trim();
  if (!trimmed) {
    return true;
  }

  // Strip copy/index indicators like (1), [2], copy, نسخة
  const withoutCopyMarkers = trimmed
    .replace(/\(\s*\d+\s*\)/g, '')
    .replace(/\[\s*\d+\s*\]/g, '')
    .replace(/\b(copy|new|untitled|document|doc|file|scan|img|image|photo|pic|screenshot|whatsapp|telegram|pdf|draft|final|test|v\d+)\b/gi, '')
    .replace(/(بدون اسم|نسخة|ملف جديد|ملف|صورة|مستند|لقطة شاشة)/g, '')
    .replace(/[\s_\-.~=+*&^%$#@!?,،؛:()\[\]{}0-9٠-٩]+/g, '')
    .trim();

  // If fewer than 3 meaningful letters remain, consider it unnamed / numeric / symbolic
  return withoutCopyMarkers.length < 3;
}

function decodeOriginalFilename(multerName: string, explicitName?: string): string {
  if (explicitName && explicitName.trim().length > 0) {
    return explicitName.trim();
  }
  if (!multerName) {
    return 'ملف_بدون_اسم';
  }
  // If already contains non-Latin1 Unicode (like Arabic), return as-is
  for (let i = 0; i < multerName.length; i++) {
    if (multerName.charCodeAt(i) > 255) {
      return multerName;
    }
  }
  try {
    const decoded = Buffer.from(multerName, 'latin1').toString('utf8');
    if (decoded && !decoded.includes('\uFFFD')) {
      return decoded;
    }
  } catch {
    // Fallback to raw name
  }
  return multerName;
}

function deduplicateTargetFileName(
  desiredName: string,
  folderName: string,
  existingFiles: OrganizedFileRecord[],
  excludeId?: string
): string {
  const siblings = new Set(
    existingFiles
      .filter((f) => f.folderName === folderName && f.id !== excludeId)
      .map((f) => f.finalName.toLowerCase())
  );

  if (!siblings.has(desiredName.toLowerCase())) {
    return desiredName;
  }

  const { stem, ext } = splitExtension(desiredName);
  let counter = 2;
  while (counter < 1000) {
    const candidate = ext ? `${stem} (${counter}).${ext}` : `${stem} (${counter})`;
    if (!siblings.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
  return desiredName;
}

function makeContentDisposition(filename: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const safeAscii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encodedUtf8 = encodeURIComponent(filename).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${safeAscii}"; filename*=UTF-8''${encodedUtf8}`;
}

function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
  const hasher = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  let totalSize = 0;
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hasher.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      totalSize += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hasher.digest('hex'), sizeBytes: totalSize };
}

function syncLibraryDirectory(state: WorkspaceState): void {
  try {
    fs.mkdirSync(LIBRARY_DIR, { recursive: true });

    const expectedFolders = new Map<string, string>();
    for (const folder of state.folders) {
      const safeFolder = sanitizeFileName(folder) || 'ملفات';
      expectedFolders.set(folder, safeFolder);
      fs.mkdirSync(path.join(LIBRARY_DIR, safeFolder), { recursive: true });
    }

    const expectedFilesByFolder = new Map<string, Set<string>>();
    for (const safeFolder of expectedFolders.values()) {
      expectedFilesByFolder.set(safeFolder, new Set());
    }

    for (const file of state.files) {
      const safeFolder =
        expectedFolders.get(file.folderName) || sanitizeFileName(file.folderName) || 'ملفات';
      const folderDir = path.join(LIBRARY_DIR, safeFolder);
      fs.mkdirSync(folderDir, { recursive: true });
      if (!expectedFilesByFolder.has(safeFolder)) {
        expectedFilesByFolder.set(safeFolder, new Set());
      }

      const safeFile = sanitizeFileName(file.finalName) || `${file.id}.bin`;
      expectedFilesByFolder.get(safeFolder)!.add(safeFile);

      const blobPath = getBlobPath(file.sha256);
      if (!fs.existsSync(blobPath)) continue;

      const targetPath = path.join(folderDir, safeFile);
      const blobStat = fs.statSync(blobPath);
      let needsWrite = true;
      if (fs.existsSync(targetPath)) {
        const targetStat = fs.statSync(targetPath);
        if (targetStat.size === blobStat.size && targetStat.ino === blobStat.ino) {
          needsWrite = false;
        } else {
          fs.unlinkSync(targetPath);
        }
      }
      if (needsWrite) {
        try {
          fs.linkSync(blobPath, targetPath);
        } catch {
          fs.copyFileSync(blobPath, targetPath);
        }
      }
    }

    // Remove stale files and folders not in workspace state
    for (const entry of fs.readdirSync(LIBRARY_DIR, { withFileTypes: true })) {
      const fullFolderPath = path.join(LIBRARY_DIR, entry.name);
      if (!entry.isDirectory()) {
        fs.unlinkSync(fullFolderPath);
        continue;
      }
      const allowedFiles = expectedFilesByFolder.get(entry.name);
      if (!allowedFiles) {
        fs.rmSync(fullFolderPath, { recursive: true, force: true });
        continue;
      }
      for (const fileEntry of fs.readdirSync(fullFolderPath, { withFileTypes: true })) {
        const fullFilePath = path.join(fullFolderPath, fileEntry.name);
        if (fileEntry.isDirectory()) {
          fs.rmSync(fullFilePath, { recursive: true, force: true });
        } else if (!allowedFiles.has(fileEntry.name)) {
          fs.unlinkSync(fullFilePath);
        }
      }
    }
  } catch (err) {
    console.warn('Could not sync storage/library directory:', err);
  }
}

function saveState(state: WorkspaceState): void {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  syncLibraryDirectory(state);
}

function getBlobPath(sha256: string): string {
  return path.join(BLOBS_DIR, sha256);
}

function seedInitialWorkspace(): WorkspaceState {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });

  const assetsDir = path.resolve(__dirname, 'public/assets/aistudio');
  const now = new Date().toISOString();
  const initialBatchId = 'batch-initial-5';

  const state: WorkspaceState = {
    folders: [...DEFAULT_FOLDERS],
    files: [],
    deletedDuplicates: [],
    lastBatchReport: [],
    appliedBatches: ['batch-initial-5'],
  };

  interface SeedSpec {
    diskName: string;
    originalName: string;
    finalName: string;
    folderName: string;
    summary: string;
    classificationReason: string;
  }

  const uniqueSeeds: SeedSpec[] = [
    {
      diskName: '.pdf_92a1f8c2',
      originalName: '.pdf',
      finalName: 'اختبار القبول والتسجيل (لغتي والرياضيات والفاتحة).pdf',
      folderName: 'المنهج التعليمي (قراءة)',
      summary:
        'اختبار قبول وتسجيل من 3 صفحات يتضمن: أولاً لغتي (قراءة ونسخ الحروف الهجائية - 10 درجات)، ثانياً الرياضيات (قراءة الأرقام 1–10 والتعرف على الأشكال الهندسية - 10 درجات)، ثالثاً الإدراك وتمييز الألوان (5 درجات)، رابعاً أسئلة ذكاء (3 درجات)، خامساً قراءة سورة الفاتحة لمعرفة مخارج الحروف (درجتان).',
      classificationReason:
        'يبدأ الاختبار بقياس قراءة الحروف ونسخها وقراءة الأرقام وتلاوة سورة الفاتحة كأداة تقييم تأسيسية لدخول البرنامج التعليمي (ويمكنك نقله أو إنشاء مجلد خاص مثل «القبول والتقييم» بضغطة واحدة إذا رغبت).',
    },
    {
      diskName: '__-___f31fa244.pdf',
      originalName: '_ -  .pdf',
      finalName: 'عرض برنامج جيل القرآن لتعليم القراءة والكتابة بالقرآن.pdf',
      folderName: 'المنهج القرءاني',
      summary:
        'عرض تعريفي متكامل من 18 صفحة لبرنامج «جيل القرآن» (الرياض): التحديات والفرص والحل، الرؤية والرسالة، الأهداف، التوافق مع رؤية 2030، المراحل التعليمية الثلاث على مدى 6 سنوات (الروضة، الابتدائي المبكر، الابتدائي المتقدم) باستخدام التبيان ونور البيان والتجويد وتحفة الأطفال وقواعد البيان ومتن ما لا يسع الطفل المسلم جهله، والهيكل التنظيمي والشركاء والإنجازات.',
      classificationReason:
        'برنامج قرآني متكامل مخرجه النهائي ختم القرآن إتقاناً وتجويداً قبل سن العاشرة مع التأسيس اللغوي والتربوي.',
    },
    {
      diskName: '-____1__e6eee009.pdf',
      originalName: '-   (1).pdf',
      finalName: 'ملف برنامج براعم عزم التعليمي لتعليم القراءة والكتابة بالقرآن.pdf',
      folderName: 'المنهج القرءاني',
      summary:
        'ملف تعريفي ومالي من 22 صفحة لبرنامج «براعم عزم» بمجمع عزم التعليمي التابع لجمعية مكنون: المقدمة، الرؤية والرسالة والأهداف الثمانية، مهارات التهجي والتجويد والإعراب والاستدلال بالمتون العلمية والتأسيس السلوكي، المستويات الأربعة، الإنجازات، المدة الزمنية، التكلفة الإجمالية (74,000 ريال ومسيّر المكافآت والمصاريف)، مخرجات المجمع، والأوسمة والجوائز.',
      classificationReason:
        'برنامج تعليمي قرآني متكامل في التهجي والتجويد والإعراب وختم القرآن الكريم تابع لمجمع عزم التعليمي وجمعية مكنون.',
    },
    {
      diskName: '_1__1a88e7ee.pdf',
      originalName: '(1).pdf',
      finalName: 'المنظومة القيمية الأساسية للطفل - جمعية مكارم الأخلاق.pdf',
      folderName: 'القيم',
      summary:
        'دراسة علمية وتطبيقية شاملة من 96 صفحة صادرة عن جمعية مكارم الأخلاق (الإصدار الأول 2020) في أربعة أقسام: المدخل إلى القيم وتصنيفها ونموذج منظومة قيم الطفولة، الحاجات الإنسانية ومراحل النمو النفسي والأخلاقي، 8 نماذج وتجارب عالمية وعربية لغرس القيم، ورصد 50 قيمة وإضافة 4 قيم روحية مع اختيار القيم الأساسية والفرعية ووصفها لمراحل الطفولة المبكرة (2–5) والمتوسطة (6–9) والمتأخرة (10–12).',
      classificationReason:
        'مرجع تأسيسي متخصص بالكامل في بناء منظومة القيم التربوية والأخلاقية للطفل وترشيحها وتصنيفها حسب المراحل العمرية.',
    },
  ];

  const hashToRecord = new Map<string, OrganizedFileRecord>();

  for (let i = 0; i < uniqueSeeds.length; i++) {
    const seed = uniqueSeeds[i];
    const srcPath = path.join(assetsDir, seed.diskName);
    if (!fs.existsSync(srcPath)) continue;

    const buffer = fs.readFileSync(srcPath);
    const sha256 = computeSha256(buffer);
    fs.writeFileSync(getBlobPath(sha256), buffer);

    const record: OrganizedFileRecord = {
      id: `file-init-${i + 1}`,
      originalName: seed.originalName,
      finalName: seed.finalName,
      folderName: seed.folderName,
      sizeBytes: buffer.length,
      mimeType: 'application/pdf',
      sha256,
      namingStatus: 'renamed_after_review',
      summary: seed.summary,
      classificationReason: seed.classificationReason,
      addedAt: now,
      batchId: initialBatchId,
    };

    state.files.push(record);
    hashToRecord.set(sha256, record);
    state.lastBatchReport.push({
      originalName: seed.originalName,
      status: 'renamed_after_review',
      finalName: record.finalName,
      folderName: record.folderName,
      matchedDuplicateName: null,
      summary: record.summary,
      reason: record.classificationReason,
      fileId: record.id,
      sizeBytes: record.sizeBytes,
    });
  }

  // Check the 5th file (-___e6eee009.pdf) -> exact duplicate of -____1__e6eee009.pdf
  const dupPath = path.join(assetsDir, '-___e6eee009.pdf');
  if (fs.existsSync(dupPath)) {
    const dupBuf = fs.readFileSync(dupPath);
    const dupHash = computeSha256(dupBuf);
    const matched = hashToRecord.get(dupHash);
    if (matched) {
      const reason = `ملف متطابق تماماً في البصمة الرقمية (SHA-256) وعدد الصفحات (22 صفحة) والمحتوى مع الملف «${matched.originalName}» الذي تمت تسميته وحفظه باسم «${matched.finalName}» داخل مجلد «${matched.folderName}»، لذا تم حذفه منعاً للتكرار.`;
      state.deletedDuplicates.push({
        id: 'dup-init-1',
        originalName: '-  .pdf',
        sizeBytes: dupBuf.length,
        sha256: dupHash,
        matchedFileId: matched.id,
        matchedFileName: matched.finalName,
        matchedFolderName: matched.folderName,
        duplicateType: 'exact_hash',
        reason,
        detectedAt: now,
        batchId: initialBatchId,
      });
      state.lastBatchReport.push({
        originalName: '-  .pdf',
        status: 'deleted_duplicate',
        finalName: null,
        folderName: null,
        matchedDuplicateName: matched.finalName,
        summary: 'نسخة مكررة مطابقة بنسبة 100% لملف برنامج براعم عزم التعليمي.',
        reason,
        fileId: null,
        sizeBytes: dupBuf.length,
      });
    }
  }

  saveState(state);
  return applyBatch3Migration(applyBatch2Migration(state));
}

function applyBatch2Migration(state: WorkspaceState): WorkspaceState {
  if (!Array.isArray(state.appliedBatches)) {
    state.appliedBatches = [];
  }
  if (state.appliedBatches.includes('batch-2')) {
    return applyBatch3Migration(state);
  }

  const assetsDir = path.resolve(__dirname, 'public/assets/aistudio');
  const quranFolder = 'المنهج القرءاني';
  if (!state.folders.includes(quranFolder)) {
    state.folders.push(quranFolder);
  }

  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });

  const now = new Date().toISOString();
  const batchId = 'batch-2';
  const batch2Report: BatchReportItem[] = [];

  // 1) ______15__1446__9af75a7c.pdf -> New 3-page landscape achievement report
  const thaniyanDisk = path.join(assetsDir, '______15__1446__9af75a7c.pdf');
  if (fs.existsSync(thaniyanDisk)) {
    const buf = fs.readFileSync(thaniyanDisk);
    const sha256 = computeSha256(buf);
    fs.writeFileSync(getBlobPath(sha256), buf);

    const existing = state.files.find((f) => f.sha256 === sha256);
    if (!existing) {
      const record: OrganizedFileRecord = {
        id: 'file-batch2-1',
        originalName: '      15  1446 .pdf',
        finalName: deduplicateTargetFileName(
          'تقرير إنجازات حلقات براعم الثنيان لتعليم القراءة بالقرآن حتى 1446-1-15هـ.pdf',
          quranFolder,
          state.files
        ),
        folderName: quranFolder,
        sizeBytes: buf.length,
        mimeType: 'application/pdf',
        sha256,
        namingStatus: 'renamed_after_review',
        summary:
          'تقرير متابعة وإنجاز مجدول من 3 صفحات لحلقات «براعم الثنيان / براعم عزم» في برنامج تعليم القراءة بالقرآن حتى يوم الأحد 1446/1/15هـ، يقارن بين 3 حلقات (الأبطال أ/ توفيق: 12 طالباً، الأذكياء أ/ محمد: 9 طلاب، الفرسان أ/ إبراهيم والمبدعون أ/ حسام: 15 طالباً) عبر 18 بنداً تشمل: الحضور والانقطاع، تحفة الأطفال، نور البيان، التبيان، التهجي، الأذكار، العقيدة، الفقه، الحديث، قصص القرآن وخير القرون، دور ولي الأمر والأنشطة، وجدول درجات حفظ القرآن لـ 33 طالباً بالاسم والسورة.',
        classificationReason:
          'تقرير دوري متخصص في تقييم حلقات تعليم القراءة بالقرآن وحفظه وتجويده وبناء نور البيان والتبيان وتحفة الأطفال، لذا أُدرج في مجلد المنهج القرءاني وسُمّي باسم يعكس محتواه وتاريخه بدقة.',
        addedAt: now,
        batchId,
      };
      state.files.push(record);
      batch2Report.push({
        originalName: record.originalName,
        status: 'renamed_after_review',
        finalName: record.finalName,
        folderName: record.folderName,
        matchedDuplicateName: null,
        summary: record.summary,
        reason: record.classificationReason,
        fileId: record.id,
        sizeBytes: record.sizeBytes,
      });
    }
  }

  // 2) __-__5899063a.pdf -> Expanded 24-page complete edition of Baraem Azm
  const baraem24Disk = path.join(assetsDir, '__-__5899063a.pdf');
  let baraem24Record: OrganizedFileRecord | undefined;
  if (fs.existsSync(baraem24Disk)) {
    const buf = fs.readFileSync(baraem24Disk);
    const sha256 = computeSha256(buf);
    fs.writeFileSync(getBlobPath(sha256), buf);

    const old22pHash = 'e6eee009742a2aefb0cbf69166e776da79df3551eb66adb0ce6831144c49e727';
    const old22pIndex = state.files.findIndex(
      (f) => f.id === 'file-init-3' || f.sha256 === old22pHash
    );
    const old22pRecord = old22pIndex !== -1 ? state.files[old22pIndex] : undefined;

    if (old22pIndex !== -1) {
      state.files.splice(old22pIndex, 1);
    }

    const existing24 = state.files.find((f) => f.sha256 === sha256);
    if (!existing24) {
      const targetName = deduplicateTargetFileName(
        'ملف برنامج براعم عزم التعليمي لتعليم القراءة والكتابة بالقرآن.pdf',
        quranFolder,
        state.files
      );
      baraem24Record = {
        id: 'file-batch2-2',
        originalName: '  - .pdf',
        finalName: targetName,
        folderName: quranFolder,
        sizeBytes: buf.length,
        mimeType: 'application/pdf',
        sha256,
        namingStatus: 'renamed_after_review',
        summary:
          'النسخة الموسّعة الكاملة من 24 صفحة لبرنامج «براعم عزم» بمجمع عزم التعليمي التابع لجمعية مكنون: تحتوي على جميع شرائح النسخة السابقة (22 صفحة) مضافاً إليها صفحتان جديدتان هما: شريحة «طريقة التدريس» التي توضّح الجمع بين التعليم والتربية وفق منهج نور البيان (الصفحة 10)، وشريحة الخطاب الرسمي «إلى محبي القرآن وأهله سلمهم الله» الموثّق بتصريح جمعية مكنون رقم (16/2/43) والخمسة جوامع والمقرأة عن بُعد (الصفحة 17).',
        classificationReason:
          'أشمل وأحدث نسخة من ملف برنامج براعم عزم في التعليم القرآني؛ تم اعتمادها في مجلد المنهج القرءاني وحذف النسخة الأقدم الناقصة (22 صفحة) منعاً لتكرار الملفات المتشابهة.',
        addedAt: now,
        batchId,
      };
      state.files.push(baraem24Record);

      if (old22pRecord) {
        const supersedeReason = `نسخة أقدم ناقصة صفحتين (22 صفحة) مطابقة لـ 22 صفحة من النسخة الموسعة الجديدة (24 صفحة: «${baraem24Record.finalName}») التي أضافت شريحة «طريقة التدريس» والخطاب الرسمي بتصريح (16/2/43)، لذا حُذفت النسخة الأقدم وأُبقيت النسخة الكاملة.`;
        for (const dup of state.deletedDuplicates) {
          if (dup.matchedFileId === old22pRecord.id) {
            dup.matchedFileId = baraem24Record.id;
            dup.matchedFileName = baraem24Record.finalName;
            dup.matchedFolderName = baraem24Record.folderName;
          }
        }
        if (!state.deletedDuplicates.some((d) => d.sha256 === old22pRecord.sha256 && d.id === 'dup-batch2-supersede-22p')) {
          state.deletedDuplicates.unshift({
            id: 'dup-batch2-supersede-22p',
            originalName: old22pRecord.originalName,
            sizeBytes: old22pRecord.sizeBytes,
            sha256: old22pRecord.sha256,
            matchedFileId: baraem24Record.id,
            matchedFileName: baraem24Record.finalName,
            matchedFolderName: baraem24Record.folderName,
            duplicateType: 'content_duplicate',
            reason: supersedeReason,
            detectedAt: now,
            batchId,
          });
        }
      }

      batch2Report.push({
        originalName: baraem24Record.originalName,
        status: 'renamed_after_review',
        finalName: baraem24Record.finalName,
        folderName: baraem24Record.folderName,
        matchedDuplicateName: null,
        summary: baraem24Record.summary,
        reason: baraem24Record.classificationReason,
        fileId: baraem24Record.id,
        sizeBytes: baraem24Record.sizeBytes,
      });
    }
  }

  // Locate existing 18-page Jeel Al-Quran file for duplicate comparison
  const jeel18Hash = 'f31fa244e3b41067e85e8ec4ded2ab75361f064cf73c28bf1338e0adf41e3339';
  const jeel18Match =
    state.files.find((f) => f.id === 'file-init-2' || f.sha256 === jeel18Hash) ||
    state.files.find((f) => f.finalName.includes('جيل القرآن'));

  // 3) _-____060ed55a.pdf -> Earlier 12-page draft with red handwritten annotations (already merged in 18p)
  const jeelAnnotatedDisk = path.join(assetsDir, '_-____060ed55a.pdf');
  if (fs.existsSync(jeelAnnotatedDisk) && jeel18Match) {
    const buf = fs.readFileSync(jeelAnnotatedDisk);
    const sha256 = computeSha256(buf);
    const reason = `مسودة قديمة من 12 صفحة (بتاريخ 2025م - 1447هـ) لبرنامج «جيل القرآن» تحتوي على ملاحظات تحريرية مكتوبة باللون الأحمر (تعديل: التميز، ومواكبة التقدم التقني، والجزرية، وتسمية جيل القرآن، وتصحيح الأعمار 4-6 و6-8 و8-10، وجزء أ، ومكتبة الملك فهد). وبعد مراجعة النسخة الأحدث ذات الـ 18 صفحة الموجودة مسبقاً («${jeel18Match.finalName}») تبيّن أن جميع تلك التعديلات قد نُفّذت بالفعل مع إضافة 6 شرائح جديدة، لذا حُذفت المسودة منعاً للتكرار.`;

    if (!state.deletedDuplicates.some((d) => d.sha256 === sha256)) {
      state.deletedDuplicates.unshift({
        id: 'dup-batch2-1',
        originalName: ' -   .pdf',
        sizeBytes: buf.length,
        sha256,
        matchedFileId: jeel18Match.id,
        matchedFileName: jeel18Match.finalName,
        matchedFolderName: jeel18Match.folderName,
        duplicateType: 'content_duplicate',
        reason,
        detectedAt: now,
        batchId,
      });
    }

    batch2Report.push({
      originalName: ' -   .pdf',
      status: 'deleted_duplicate',
      finalName: null,
      folderName: null,
      matchedDuplicateName: jeel18Match.finalName,
      summary: 'مسودة عرض برنامج جيل القرآن (12 صفحة) بملاحظات مراجعة حمراء تم تطبيقها في النسخة الأحدث (18 صفحة).',
      reason,
      fileId: null,
      sizeBytes: buf.length,
    });
  }

  // 4) _-_001_39a983b3.pdf -> Earlier 12-page unannotated clean draft (100% covered in 18p)
  const jeelDraftDisk = path.join(assetsDir, '_-_001_39a983b3.pdf');
  if (fs.existsSync(jeelDraftDisk) && jeel18Match) {
    const buf = fs.readFileSync(jeelDraftDisk);
    const sha256 = computeSha256(buf);
    const reason = `نسخة مسودة قديمة غير منقّحة من 12 صفحة لبرنامج «جيل القرآن» تطابق نفس العرض المحدّث والأشمل الموجود مسبقاً من 18 صفحة («${jeel18Match.finalName}») في مجلد «${jeel18Match.folderName}» دون أي إضافات جديدة، لذا تم حذفها تلقائياً منعاً للتكرار.`;

    if (!state.deletedDuplicates.some((d) => d.sha256 === sha256)) {
      state.deletedDuplicates.unshift({
        id: 'dup-batch2-2',
        originalName: ' - 001.pdf',
        sizeBytes: buf.length,
        sha256,
        matchedFileId: jeel18Match.id,
        matchedFileName: jeel18Match.finalName,
        matchedFolderName: jeel18Match.folderName,
        duplicateType: 'content_duplicate',
        reason,
        detectedAt: now,
        batchId,
      });
    }

    batch2Report.push({
      originalName: ' - 001.pdf',
      status: 'deleted_duplicate',
      finalName: null,
      folderName: null,
      matchedDuplicateName: jeel18Match.finalName,
      summary: 'مسودة قديمة غير منقّحة (12 صفحة) لبرنامج جيل القرآن، مكررة ومشمولة بالكامل في النسخة المحدثة (18 صفحة).',
      reason,
      fileId: null,
      sizeBytes: buf.length,
    });
  }

  if (batch2Report.length > 0) {
    state.lastBatchReport = batch2Report;
  }
  state.appliedBatches.push('batch-2');
  saveState(state);
  return applyBatch3Migration(state);
}

function applyBatch3Migration(state: WorkspaceState): WorkspaceState {
  if (!Array.isArray(state.appliedBatches)) {
    state.appliedBatches = [];
  }
  if (state.appliedBatches.includes('batch-3')) {
    return applyBatch4Migration(state);
  }

  const assetsDir = path.resolve(__dirname, 'public/assets/aistudio');
  const opsFolder = 'الإدارة والحوكمة والتشغيل';
  const quranFolder = 'المنهج القرءاني';

  if (!state.folders.includes(quranFolder)) {
    state.folders.push(quranFolder);
  }
  if (!state.folders.includes(opsFolder)) {
    state.folders.push(opsFolder);
  }

  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });

  const now = new Date().toISOString();
  const batchId = 'batch-3';
  const batch3Report: BatchReportItem[] = [];

  interface Batch3FileSpec {
    id: string;
    diskName: string;
    originalName: string;
    finalName: string;
    folderName: string;
    summary: string;
    classificationReason: string;
  }

  const newFiles: Batch3FileSpec[] = [
    {
      id: 'file-batch3-1',
      diskName: '____a50ad95f.pdf',
      originalName: '___.pdf',
      finalName: 'وثيقة الحوكمة التنفيذية والمجلس التنفيذي - برنامج ناشئ.pdf',
      folderName: opsFolder,
      summary:
        'وثيقة حوكمة تنفيذية من 12 صفحة لبرنامج «ناشئ» بعنوان «المجلس التنفيذي والحوكمة المؤسسية — نموذج مرحلي خلال الاحتضان يمهّد للاستقلال»: تعرض السياق والرهان المؤسسي، فلسفة الحوكمة، الهيكل المؤسسي (منظمة ناشئ ← المجلس التنفيذي المرحلي ← الرئيس التنفيذي المتفرغ ← الوحدات التخصصية)، المقاعد السبعة للمكونات الستة، حدود الأدوار وفصل الرقابة عن التنفيذ، مصفوفة القرار والتفويض (محجوز/مفوض/متخصص/طارئ)، نظام اللجان الدائمة والمؤقتة، مصفوفة RACI، إيقاع المتابعة والتقارير، إدارة المخاطر والضوابط، ومسار التحول المؤسسي إلى كيان مستقل.',
      classificationReason:
        'وثيقة حوكمة مؤسسية ولجان وصلاحيات تفويض لا تندرج ضمن أي من مجلدات المناهج التسعة الحالية، لذا أُنشئ لها مجلد جديد باسم «الإدارة والحوكمة والتشغيل» وسُمّيت باسم يعكس محتواها بعد مراجعة جميع صفحاتها.',
    },
    {
      id: 'file-batch3-2',
      diskName: '_____833a86d4.pdf',
      originalName: '____.pdf',
      finalName: 'نموذج رأس المال البشري والقوى العاملة (سلم الدرجات والتشغيل) - برنامج ناشئ.pdf',
      folderName: opsFolder,
      summary:
        'عرض تشغيلي وموارد بشرية من 12 صفحة لبرنامج «ناشئ» بعنوان «رأس المال البشري والقوى العاملة — نموذج تشغيلي لتوسع منضبط عبر خمس مدارس»: يحدد طاقة 500 طالب عبر 42 دوراً أساسياً (7 مركزية، 10 تنسيق مواقع، 25 معلماً) بتكلفة مكافآت أساسية 70,000 ر.س شهرياً (840,000 ر.س سنوياً)، الهيكل التشغيلي بين المركز والمدارس، تقييم الوظائف بالنقاط المرجحة (G1–G7)، سلم المكافآت، المحاور الستة لاستراتيجية الموارد البشرية، مسارات الجدارات والترقي، مراحل التدريب الخمس قبل التكليف، ميزان تقييم الأداء (60% نتائج، 25% جدارات، 15% التزام)، خطة التعاقب، وخارطة التفعيل خلال 90 يوماً.',
      classificationReason:
        'ملف تخطيط قوى عاملة وهيكل تشغيلي وسلم درجات وأجور وموارد بشرية خارج نطاق مجلدات المناهج التعليمية، لذا صُنّف في المجلد الجديد «الإدارة والحوكمة والتشغيل» وسُمّي باسم واضح بعد مراجعته بالكامل.',
    },
    {
      id: 'file-batch3-3',
      diskName: '___d33a9d07.pdf',
      originalName: '__.pdf',
      finalName: 'خطة الإطلاق التنفيذية لأسبوع التسجيل والتسكين - برنامج ناشئ.pdf',
      folderName: opsFolder,
      summary:
        'خطة إطلاق وتشغيل ميداني من 9 صفحات لبرنامج «ناشئ» في خمس مدارس بشرق وشمال الرياض (بطاقة 500 طالب) خلال الأسبوع الأول للتسجيل والتسكين: تغطي الهدف التنفيذي، مركز قيادة الإطلاق وإيقاع المتابعة، خارطة الأيام السبعة (الاستقبال والتسجيل، التشخيص والتسكين وفق معايير ناشئ تأسيسي/نامٍ/تميز، المعالجة واعتماد الجاهزية)، بوابة جاهزية كل مدرسة، حزمة المعلم في الشهر الأول، تفعيل الأسرة، خطة المخاطر، لوحة مؤشرات الإطلاق، قرار نهاية الأسبوع الأول، والمرجعية التشغيلية.',
      classificationReason:
        'خطة إطلاق تنفيذية وتسكين ميداني وإدارة مخاطر تشغيلية لخمس مدارس، مما يجعلها تابعة للمجلد الجديد «الإدارة والحوكمة والتشغيل»، وقد سُمّيت بدقة بعد مراجعة بنودها العشرة.',
    },
    {
      id: 'file-batch3-4',
      diskName: '_______1_83d5bbfc.pdf',
      originalName: '_______1.pdf',
      finalName: 'كتاب فتوحات الرحمن في تيسير تجويد القرآن (الجزء الأول).pdf',
      folderName: quranFolder,
      summary:
        'كتاب تعليمي ملون من 48 صفحة من «سلسلة الفتح الرباني: فتوحات الرحمن في تيسير تجويد القرآن — الجزء الأول» (جمع وترتيب عرب القرآن، نشر مكتبة الفتح): يشرح بأسلوب مبسط مع تدريبات تطبيقية وشواهد من تحفة الأطفال أحكام الميم والنون المشددتين (ص 4–5)، أحكام الميم الساكنة الثلاثة: الإخفاء الشفوي وإدغام المثلين والإظهار الشفوي (ص 6–16)، وأحكام النون الساكنة والتنوين الأربعة: الإظهار الحلقي والإدغام بغنة وبغير غنة والإقلاب والإخفاء الحقيقي مع علامات الضبط والتدريبات القرآنية الشاملة حتى الصفحة 48.',
      classificationReason:
        'كتاب متخصص بالكامل في تيسير أحكام تجويد القرآن الكريم وتطبيقاته للأطفال، لذا أُدرج في المجلد القائم «المنهج القرءاني» وسُمّي بعنوانه الأصلي الكامل ورقم الجزء بعد مراجعة صفحاته الـ 48.',
    },
  ];

  for (const spec of newFiles) {
    const srcPath = path.join(assetsDir, spec.diskName);
    if (!fs.existsSync(srcPath)) continue;

    const buf = fs.readFileSync(srcPath);
    const sha256 = computeSha256(buf);
    fs.writeFileSync(getBlobPath(sha256), buf);

    const existing = state.files.find((f) => f.sha256 === sha256 || f.id === spec.id);
    if (!existing) {
      const record: OrganizedFileRecord = {
        id: spec.id,
        originalName: spec.originalName,
        finalName: deduplicateTargetFileName(spec.finalName, spec.folderName, state.files),
        folderName: spec.folderName,
        sizeBytes: buf.length,
        mimeType: 'application/pdf',
        sha256,
        namingStatus: 'renamed_after_review',
        summary: spec.summary,
        classificationReason: spec.classificationReason,
        addedAt: now,
        batchId,
      };
      state.files.push(record);
      batch3Report.push({
        originalName: record.originalName,
        status: 'renamed_after_review',
        finalName: record.finalName,
        folderName: record.folderName,
        matchedDuplicateName: null,
        summary: record.summary,
        reason: record.classificationReason,
        fileId: record.id,
        sizeBytes: record.sizeBytes,
      });
    }
  }

  // Check _-_004_5a26a06f.pdf (" - 004.pdf") -> identical 18-page copy of file-init-2 (Jeel Al-Quran)
  const jeel18Hash = 'f31fa244e3b41067e85e8ec4ded2ab75361f064cf73c28bf1338e0adf41e3339';
  const jeel18Match =
    state.files.find((f) => f.id === 'file-init-2' || f.sha256 === jeel18Hash) ||
    state.files.find((f) => f.finalName.includes('جيل القرآن'));

  const dup004Disk = path.join(assetsDir, '_-_004_5a26a06f.pdf');
  if (fs.existsSync(dup004Disk) && jeel18Match) {
    const buf = fs.readFileSync(dup004Disk);
    const sha256 = computeSha256(buf);
    const duplicateType: 'exact_hash' | 'content_duplicate' =
      sha256 === jeel18Match.sha256 ? 'exact_hash' : 'content_duplicate';
    const reason = `نسخة مكررة من 18 صفحة لبرنامج «جيل القرآن» تطابق تماماً في جميع شرائحها ومحتواها العرض الموجود مسبقاً («${jeel18Match.finalName}») في مجلد «${jeel18Match.folderName}» دون أي إضافات جديدة، لذا تم حذفها تلقائياً منعاً للتكرار.`;

    if (!state.deletedDuplicates.some((d) => d.sha256 === sha256)) {
      state.deletedDuplicates.unshift({
        id: 'dup-batch3-1',
        originalName: ' - 004.pdf',
        sizeBytes: buf.length,
        sha256,
        matchedFileId: jeel18Match.id,
        matchedFileName: jeel18Match.finalName,
        matchedFolderName: jeel18Match.folderName,
        duplicateType,
        reason,
        detectedAt: now,
        batchId,
      });
    }

    batch3Report.push({
      originalName: ' - 004.pdf',
      status: 'deleted_duplicate',
      finalName: null,
      folderName: null,
      matchedDuplicateName: jeel18Match.finalName,
      summary: 'نسخة مكررة مطابقة في المحتوى لـ 18 صفحة من عرض برنامج جيل القرآن لتعليم القراءة والكتابة بالقرآن.',
      reason,
      fileId: null,
      sizeBytes: buf.length,
    });
  }

  if (batch3Report.length > 0) {
    state.lastBatchReport = batch3Report;
  }
  state.appliedBatches.push('batch-3');
  saveState(state);
  return applyBatch4Migration(state);
}

function applyBatch4Migration(state: WorkspaceState): WorkspaceState {
  if (!Array.isArray(state.appliedBatches)) {
    state.appliedBatches = [];
  }
  if (state.appliedBatches.includes('batch-4')) {
    return state;
  }

  const assetsDir = path.resolve(__dirname, 'public/assets/aistudio');
  const writeFolder = 'المنهج التعليمي (كتابة)';
  const readFolder = 'المنهج التعليمي (قراءة)';
  const faithFolder = 'المنهج الإيماني';
  const quranFolder = 'المنهج القرءاني';

  for (const requiredFolder of [writeFolder, readFolder, faithFolder, quranFolder]) {
    if (!state.folders.includes(requiredFolder)) {
      state.folders.push(requiredFolder);
    }
  }

  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });

  const now = new Date().toISOString();
  const batchId = 'batch-4';
  const batch4Report: BatchReportItem[] = [];

  interface Batch4FileSpec {
    id: string;
    diskName: string;
    originalName: string;
    finalName: string;
    folderName: string;
    namingStatus: 'renamed_after_review' | 'kept_original_name';
    summary: string;
    classificationReason: string;
  }

  const batch4Files: Batch4FileSpec[] = [
    {
      id: 'file-batch4-1',
      diskName: '3__1__09f15d02.pdf',
      originalName: '3 (1).pdf',
      finalName: 'التبيان في التمهيد لنور البيان (اقرأ واكتب) - الجزء الأول (أ) - رياض الأطفال.pdf',
      folderName: writeFolder,
      namingStatus: 'renamed_after_review',
      summary:
        'كتاب تأسيسي ملون من 72 صفحة بعنوان «التبيان في التمهيد لنور البيان — سلسلة اقرأ واكتب — الجزء الأول (أ) — مرحلة رياض الأطفال» (الطبعة الحادية عشرة 1446هـ، تأليف أبو عبد الرحمن عبد الرؤوف شاكر محمد الجنيدي، تصريح وزارة التعليم رقم 4401026361): يبدأ بتمهيد «مسك القلم» وتمرير الخطوط المستقيمة والمنكسرة والمقوسة والدائرية والحلزونية، ثم يتناول الوحدة الأولى «الحروف بأسمائها» من الألف إلى الياء عبر الكتابة المنقطة المتدرجة والتلوين والتوصيل وتحديد الحرف دون حركات.',
      classificationReason:
        'يركز هذا الجزء على التمهيد لمسك القلم وتخطيط الخطوط والكتابة المنقطة للحروف الهجائية بأسمائها وتلوينها قبل تعلم الحركات، لذا وُضع في مجلد «المنهج التعليمي (كتابة)» وسُمّي بعنوانه الكامل ورقم الجزء والمرحلة بعد مراجعة صفحاته الـ 72.',
    },
    {
      id: 'file-batch4-2',
      diskName: '4__1__459f8253.pdf',
      originalName: '4 (1).pdf',
      finalName: 'التبيان في التمهيد لنور البيان (اقرأ واكتب) - الجزء الأول (ب) - رياض الأطفال.pdf',
      folderName: readFolder,
      namingStatus: 'renamed_after_review',
      summary:
        'كتاب تأسيسي ملون من 76 صفحة بعنوان «التبيان في التمهيد لنور البيان — سلسلة اقرأ واكتب — الجزء الأول (ب) — مرحلة رياض الأطفال» (الطبعة الحادية عشرة 1446هـ، تأليف أبو عبد الرحمن عبد الرؤوف شاكر محمد الجنيدي، تصريح وزارة التعليم رقم 4401026361): يستكمل الجزء الأول (أ) في ثلاث وحدات: الوحدة الثانية (الحروف المفتوحة)، الوحدة الثالثة (الحروف المكسورة)، الوحدة الرابعة (الحروف المضمومة)، متدرجاً من قراءة الحرف بالحركة إلى قراءة الكلمات الثلاثية والجمل القصيرة مع تدريبات التحليل والتركيب والكتابة المنقطة.',
      classificationReason:
        'يمثل مرحلة التدرج في قراءة الحروف بالحركات الثلاث (الفتح والكسر والضم) وتهجئة الكلمات والجمل القصيرة وفق منهج التبيان لنور البيان مع تدريبات كتابية مصاحبة، لذا صُنّف في مجلد «المنهج التعليمي (قراءة)» وسُمّي بدقة بعد مراجعته بالكامل.',
    },
    {
      id: 'file-batch4-3',
      diskName: '2__1__e890e12e.pdf',
      originalName: '2 (1).pdf',
      finalName: 'التبيان في التمهيد لنور البيان (اقرأ واكتب) - الجزء الثاني - الصفوف الأولية.pdf',
      folderName: readFolder,
      namingStatus: 'renamed_after_review',
      summary:
        'كتاب تعليمي ملون من 93 صفحة بعنوان «التبيان في التمهيد لنور البيان — سلسلة اقرأ واكتب — الجزء الثاني — مرحلة الصفوف الأولية» (الطبعة الحادية عشرة 1446هـ، تأليف أبو عبد الرحمن عبد الرؤوف شاكر محمد الجنيدي، تصريح وزارة التعليم رقم 4501200339): يغطي 5 وحدات رئيسية في القراءة والإملاء هي: المدود الثلاثة، السكون وهمزة الوصل واللام القمرية، التنوين، الشدة، واللام الشمسية والتاء المربوطة والمفتوحة والهاء وواو الجماعة والإملاء، مع شواهد وتدريبات القراءة والنسخ.',
      classificationReason:
        'يتناول قواعد القراءة والتهجي التأسيسي للصفوف الأولية (المدود والسكون والتنوين والشدة واللام الشمسية والقمرية والتاءات والإملاء)، لذا وُضع في مجلد «المنهج التعليمي (قراءة)» وسُمّي باسم الكتاب ورقم الجزء والمرحلة بعد مراجعة صفحاته الـ 93.',
    },
    {
      id: 'file-batch4-4',
      diskName: '6______________________________baa76ebc.pdf',
      originalName: '6ما لا يسع أطفال المسلمين جهله.pdf',
      finalName: '6ما لا يسع أطفال المسلمين جهله.pdf',
      folderName: faithFolder,
      namingStatus: 'kept_original_name',
      summary:
        'كتاب تعليمي مصور من 211 صفحة بعنوان «ما لا يسع أطفال المسلمين جهله» (الطبعة المنقحة والمزيدة، تأليف يزن الغانم) بأسلوب السؤال والجواب والأنشطة التربوية للأطفال، يغطي العقيدة الإسلامية (الأصول الثلاثة والتوحيد والإيمان والشرك)، والفقه (الطهارة والوضوء والصلاة والصيام والزكاة والحج)، والسيرة النبوية، وتفسير قصار السور، والأحاديث النبوية، والآداب والأخلاق الإسلامية، والأدعية والأذكار اليومية، ومنوعات معرفية.',
      classificationReason:
        'اسم الملف الحالي واضح ومعبّر عن الكتاب لذا بقي كما هو تنفيذاً لقاعدة الإبقاء على الملفات المسماة، وقد صُنّف في مجلد «المنهج الإيماني» لشموله التأسيس في العقيدة والعبادات والسيرة والأذكار والآداب للطفل المسلم.',
    },
    {
      id: 'file-batch4-5',
      diskName: '7__1446__ca777541.pdf',
      originalName: '7  1446 .pdf',
      finalName: 'تقرير إنجازات حلقات براعم عزم لتعليم القراءة بالقرآن حتى 1446-1-7هـ.pdf',
      folderName: quranFolder,
      namingStatus: 'renamed_after_review',
      summary:
        'تقرير متابعة أسبوعي مجدول من صفحة واحدة لحلقات «براعم عزم» في تعليم القراءة بالقرآن حتى يوم السبت 1446/1/7هـ، يقارن بين 4 حلقات هي: الأبطال (أ/ توفيق: 12 طالباً)، الأذكياء (أ/ محمد: 6 طلاب)، الفرسان (أ/ إبراهيم: 7 طلاب)، والمبدعون (أ/ حسام: 9 طلاب) بإجمالي 34 طالباً عبر 20 بند تقييم تشمل الحضور والانقطاع وتحفة الأطفال ونور البيان والتبيان والتهجي والأذكار والعقيدة والفقه والحديث والقصص وولي الأمر والأنشطة (وهو إصدار أسبوعي أقدم ومستقل عن تقرير 1446/1/15هـ ذي الـ 3 صفحات).',
      classificationReason:
        'تقرير إنجازات قرآنية لحلقات براعم عزم حتى 1446/1/7هـ (مختلف في التاريخ والبيانات وعدد الصفحات عن تقرير 1446/1/15هـ)، لذا أُدرج في مجلد «المنهج القرءاني» وسُمّي باسم واضح بعد مراجعته.',
    },
  ];

  for (const spec of batch4Files) {
    const srcPath = path.join(assetsDir, spec.diskName);
    if (!fs.existsSync(srcPath)) continue;

    const buf = fs.readFileSync(srcPath);
    const sha256 = computeSha256(buf);
    fs.writeFileSync(getBlobPath(sha256), buf);

    const existing = state.files.find((f) => f.sha256 === sha256 || f.id === spec.id);
    if (!existing) {
      const targetFinalName =
        spec.namingStatus === 'kept_original_name'
          ? deduplicateTargetFileName(spec.originalName, spec.folderName, state.files)
          : deduplicateTargetFileName(spec.finalName, spec.folderName, state.files);

      const record: OrganizedFileRecord = {
        id: spec.id,
        originalName: spec.originalName,
        finalName: targetFinalName,
        folderName: spec.folderName,
        sizeBytes: buf.length,
        mimeType: 'application/pdf',
        sha256,
        namingStatus: spec.namingStatus,
        summary: spec.summary,
        classificationReason: spec.classificationReason,
        addedAt: now,
        batchId,
      };
      state.files.push(record);
      batch4Report.push({
        originalName: record.originalName,
        status: spec.namingStatus,
        finalName: record.finalName,
        folderName: record.folderName,
        matchedDuplicateName: null,
        summary: record.summary,
        reason: record.classificationReason,
        fileId: record.id,
        sizeBytes: record.sizeBytes,
      });
    }
  }

  if (batch4Report.length > 0) {
    state.lastBatchReport = batch4Report;
  }
  state.appliedBatches.push('batch-4');
  saveState(state);
  return state;
}

function migrateLegacyWorkspaceIfPresent(): boolean {
  const legacyStateFile = path.join(LEGACY_WORKSPACE_DIR, 'state.json');
  const legacyBlobsDir = path.join(LEGACY_WORKSPACE_DIR, 'blobs');
  if (!fs.existsSync(legacyStateFile)) {
    return false;
  }
  try {
    fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
    fs.mkdirSync(BLOBS_DIR, { recursive: true });
    if (fs.existsSync(legacyBlobsDir)) {
      for (const entry of fs.readdirSync(legacyBlobsDir)) {
        const src = path.join(legacyBlobsDir, entry);
        const dest = path.join(BLOBS_DIR, entry);
        if (fs.statSync(src).isFile() && !fs.existsSync(dest)) {
          fs.copyFileSync(src, dest);
        }
      }
    }
    fs.copyFileSync(legacyStateFile, STATE_FILE);
    return true;
  } catch {
    return false;
  }
}

function loadState(): WorkspaceState {
  if (!fs.existsSync(STATE_FILE)) {
    if (!migrateLegacyWorkspaceIfPresent()) {
      return seedInitialWorkspace();
    }
  }
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as WorkspaceState;
    if (!Array.isArray(parsed.folders) || parsed.folders.length === 0) {
      parsed.folders = [...DEFAULT_FOLDERS];
    }
    if (!Array.isArray(parsed.files)) parsed.files = [];
    if (!Array.isArray(parsed.deletedDuplicates)) parsed.deletedDuplicates = [];
    if (!Array.isArray(parsed.lastBatchReport)) parsed.lastBatchReport = [];
    if (!Array.isArray(parsed.appliedBatches)) parsed.appliedBatches = ['batch-initial-5'];
    return applyBatch4Migration(applyBatch3Migration(applyBatch2Migration(parsed)));
  } catch {
    return seedInitialWorkspace();
  }
}

function walkFilesRecursively(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (
      entry.name === '.DS_Store' ||
      entry.name.toLowerCase() === 'thumbs.db' ||
      entry.name.startsWith('._')
    ) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFilesRecursively(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function runSmartStorageAudit(state: WorkspaceState): {
  state: WorkspaceState;
  audit: SmartAuditReport;
} {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });

  const assetsRoot = path.resolve(__dirname, 'public/assets');
  const incomingRoot = path.resolve(__dirname, 'storage/incoming');
  const candidateDiskFiles = [
    ...walkFilesRecursively(assetsRoot),
    ...walkFilesRecursively(incomingRoot),
  ];

  const diskByHash = new Map<string, { fullPath: string; relToIncoming: string | null; sizeBytes: number }>();
  for (const fullPath of candidateDiskFiles) {
    try {
      const { sha256, sizeBytes } = computeFileSha256(fullPath);
      if (!diskByHash.has(sha256)) {
        const relToIncoming = fullPath.startsWith(incomingRoot + path.sep)
          ? path.relative(incomingRoot, fullPath)
          : null;
        diskByHash.set(sha256, { fullPath, relToIncoming, sizeBytes });
      }
    } catch {
      // Ignore unreadable files
    }
  }

  let verifiedCount = 0;
  let repairedCount = 0;
  let importedCount = 0;
  let cleanedOrphanBlobs = 0;
  let missingCount = 0;
  let stateChanged = false;

  // 1. Verify every organized file's blob exists inside storage/blobs/
  for (const file of state.files) {
    const blobPath = getBlobPath(file.sha256);
    if (fs.existsSync(blobPath)) {
      verifiedCount += 1;
      continue;
    }

    const diskMatch = diskByHash.get(file.sha256);
    const legacyBlobPath = path.join(LEGACY_WORKSPACE_DIR, 'blobs', file.sha256);
    if (diskMatch) {
      fs.copyFileSync(diskMatch.fullPath, blobPath);
      repairedCount += 1;
      verifiedCount += 1;
    } else if (fs.existsSync(legacyBlobPath)) {
      fs.copyFileSync(legacyBlobPath, blobPath);
      repairedCount += 1;
      verifiedCount += 1;
    } else {
      missingCount += 1;
    }
  }

  // 2. Import any untracked non-duplicate project asset files directly into storage
  const knownFileHashes = new Set(state.files.map((f) => f.sha256));
  const knownDupHashes = new Set(state.deletedDuplicates.map((d) => d.sha256));
  const now = new Date().toISOString();

  for (const [sha256, info] of diskByHash.entries()) {
    if (knownFileHashes.has(sha256) || knownDupHashes.has(sha256)) {
      continue;
    }

    const rawBaseName = path.basename(info.fullPath);
    const cleanName = sanitizeFileName(rawBaseName) || 'ملف_مشروع';
    const { ext } = splitExtension(cleanName);
    let targetFolder = state.folders[0] || 'المنهج التربوي';

    if (info.relToIncoming) {
      const firstSegment = info.relToIncoming.split(path.sep)[0];
      if (firstSegment && firstSegment !== rawBaseName) {
        targetFolder = sanitizeFileName(firstSegment) || targetFolder;
        if (!state.folders.includes(targetFolder)) {
          state.folders.push(targetFolder);
        }
      }
    }

    const finalName = deduplicateTargetFileName(
      ensureExtension(cleanName, ext),
      targetFolder,
      state.files
    );

    fs.copyFileSync(info.fullPath, getBlobPath(sha256));
    const record: OrganizedFileRecord = {
      id: `file-audit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      originalName: rawBaseName,
      finalName,
      folderName: targetFolder,
      sizeBytes: info.sizeBytes,
      mimeType: inferMimeType(finalName, 'application/octet-stream'),
      sha256,
      namingStatus: 'kept_original_name',
      summary: 'تم اكتشاف الملف أثناء الفحص الذكي لملفات المشروع وحفظه مباشرة داخل التطبيق.',
      classificationReason: `تم تضمين الملف تلقائياً عبر الفحص الذكي داخل مجلد «${targetFolder}».`,
      addedAt: now,
      batchId: 'smart-audit',
    };

    state.files.push(record);
    knownFileHashes.add(sha256);
    importedCount += 1;
    verifiedCount += 1;
    stateChanged = true;
  }

  // 3. Remove orphan blobs in storage/blobs/ not referenced by active files
  const activeHashes = new Set(state.files.map((f) => f.sha256));
  if (fs.existsSync(BLOBS_DIR)) {
    for (const entry of fs.readdirSync(BLOBS_DIR)) {
      const fullBlobPath = path.join(BLOBS_DIR, entry);
      if (fs.statSync(fullBlobPath).isFile() && !activeHashes.has(entry)) {
        fs.unlinkSync(fullBlobPath);
        cleanedOrphanBlobs += 1;
      }
    }
  }

  if (stateChanged || repairedCount > 0) {
    saveState(state);
  } else {
    syncLibraryDirectory(state);
  }

  return {
    state,
    audit: {
      verifiedCount,
      repairedCount,
      importedCount,
      cleanedOrphanBlobs,
      missingCount,
      totalFiles: state.files.length,
      scannedAt: now,
    },
  };
}

async function extractOfficeXmlText(buffer: Buffer): Promise<string | null> {
  try {
    const zip = await JSZip.loadAsync(buffer);
    const xmlTargets = Object.keys(zip.files)
      .filter(
        (name) =>
          !zip.files[name].dir &&
          (name === 'word/document.xml' ||
            name.startsWith('ppt/slides/slide') ||
            name === 'xl/sharedStrings.xml' ||
            name.endsWith('.txt') ||
            name.endsWith('.xml'))
      )
      .sort()
      .slice(0, 40);

    if (xmlTargets.length === 0) return null;

    const chunks: string[] = [];
    for (const target of xmlTargets) {
      const content = await zip.files[target].async('string');
      const stripped = content
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
      if (stripped) {
        chunks.push(stripped);
      }
    }
    const combined = chunks.join('\n').trim();
    return combined.length > 0 ? combined.slice(0, 120000) : null;
  } catch {
    return null;
  }
}

function inferMimeType(fileName: string, providedMime: string): string {
  const { ext } = splitExtension(fileName);
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'txt') return 'text/plain';
  if (ext === 'md') return 'text/markdown';
  if (ext === 'csv') return 'text/csv';
  if (ext === 'json') return 'application/json';
  if (ext === 'html' || ext === 'htm') return 'text/html';
  if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return providedMime || 'application/octet-stream';
}

function isTextReadableMime(mime: string, ext: string): boolean {
  return (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    ['txt', 'md', 'csv', 'json', 'html', 'htm', 'xml', 'yaml', 'yml'].includes(ext)
  );
}

function isGeminiMultimodalSupported(mime: string): boolean {
  return (
    mime === 'application/pdf' ||
    mime.startsWith('image/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/')
  );
}

async function analyzeSingleFileWithGemini(
  ai: GoogleGenAI,
  params: {
    originalName: string;
    mimeType: string;
    ext: string;
    buffer?: Buffer;
    filePath?: string;
    sizeBytes: number;
    meaninglessName: boolean;
    folders: string[];
    existingFiles: OrganizedFileRecord[];
    chosenFolder?: string;
  }
): Promise<AIFileAnalysis> {
  const {
    originalName,
    mimeType,
    ext,
    buffer,
    filePath,
    sizeBytes,
    meaninglessName,
    folders,
    existingFiles,
    chosenFolder,
  } = params;

  const getFileBuffer = (): Buffer => {
    if (buffer) return buffer;
    if (filePath && fs.existsSync(filePath)) return fs.readFileSync(filePath);
    throw new Error('تعذر قراءة محتوى الملف.');
  };

  const parts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
    | { fileData: { fileUri: string; mimeType: string } }
  > = [];

  let uploadedGeminiFileName: string | null = null;
  let tempFilePath: string | null = null;

  try {
    const existingCatalog = existingFiles.map((f) => ({
      id: f.id,
      name: f.finalName,
      folder: f.folderName,
      summary: f.summary,
    }));

    const folderInstruction = chosenFolder
      ? `3. اختار المستخدم رفع هذا الملف مباشرة داخل مجلد: ${JSON.stringify(chosenFolder)}. التزم بهذا المجلد في targetFolderName واجعل shouldCreateNewFolder=false.`
      : `3. المجلدات الحالية المتاحة: ${JSON.stringify(folders)}\n4. اختر المجلد الأنسب من المجلدات الحالية فقط متى ما كان مناسباً. إذا لم يناسب أي مجلد من القائمة الحالية مطلقاً، يمكنك اقتراح مجلد جديد عبر shouldCreateNewFolder=true.`;

    const promptText = [
      'أنت أمين مكتبة ومستشار مناهج تعليمية وتربوية متخصص.',
      'راجع كامل محتوى هذا الملف بدقة متناهية (لا تتجاهل أي جزء منه) ثم نفّذ التالي:',
      `1. الاسم الحالي للملف المرفوع: ${JSON.stringify(originalName)}`,
      `2. هل الاسم الحالي غير دال (أرقام/رموز/بدون اسم)؟ ${meaninglessName ? 'نعم، يجب اقتراح اسم عربي دقيق وشامل يعبر عن محتوى الملف الكامل.' : 'لا، اسمه الحالي واضح ومفهوم لذا أبقِ على نفس الاسم كما هو مع مراجعة المحتوى للتصنيف.'}`,
      folderInstruction,
      `5. تحقق من التكرار والمشابهة التامة في المحتوى: قارن محتوى هذا الملف مع قائمة الملفات الموجودة بالفعل أدناه. إذا كان هذا الملف هو نفس المستند أو نسخة مكررة مطابقة في المحتوى لملف موجود (حتى لو اختلف التنسيق أو العنوان)، ضع معرف الملف المطابق في duplicateOfExistingFileId واشرح السبب في duplicateReason، وإلا اجعل duplicateOfExistingFileId يساوي null.`,
      `الملفات الموجودة حالياً في الأرشيف:\n${JSON.stringify(existingCatalog, null, 2)}`,
    ].join('\n');

    parts.push({ text: promptText });

    if (isTextReadableMime(mimeType, ext)) {
      const textContent = getFileBuffer().toString('utf8').slice(0, 120000);
      parts.push({ text: `محتوى الملف النصي الكامل:\n${textContent}` });
    } else if (['docx', 'pptx', 'xlsx'].includes(ext)) {
      const extractedText = await extractOfficeXmlText(getFileBuffer());
      if (extractedText) {
        parts.push({ text: `النص المستخرج من مستند Office (${ext}):\n${extractedText}` });
      } else {
        parts.push({ text: `تعذر استخراج نص صريح من ملف ${ext}. اعتمد على البيانات المتاحة.` });
      }
    } else if (isGeminiMultimodalSupported(mimeType)) {
      if (sizeBytes <= 4 * 1024 * 1024) {
        parts.push({
          inlineData: {
            mimeType,
            data: getFileBuffer().toString('base64'),
          },
        });
      } else {
        // Large PDF/media (>4MB): upload via Gemini Files API directly from disk
        let uploadSourcePath = filePath;
        if (!uploadSourcePath || !fs.existsSync(uploadSourcePath)) {
          const safeExt = ext ? `.${ext}` : '.bin';
          tempFilePath = path.join(
            os.tmpdir(),
            `gemini-upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${safeExt}`
          );
          fs.writeFileSync(tempFilePath, getFileBuffer());
          uploadSourcePath = tempFilePath;
        }
        const uploaded = await ai.files.upload({
          file: uploadSourcePath,
          config: {
            mimeType,
            displayName: sanitizeFileName(originalName) || 'uploaded-document',
          },
        });
        uploadedGeminiFileName = uploaded.name ?? null;

        let fileUri = uploaded.uri;
        let fileState = uploaded.state;
        let attempts = 0;
        while (fileState === 'PROCESSING' && uploadedGeminiFileName && attempts < 40) {
          await new Promise((r) => setTimeout(r, 1500));
          const checked = await ai.files.get({ name: uploadedGeminiFileName });
          fileState = checked.state;
          fileUri = checked.uri;
          attempts += 1;
        }

        if (fileState === 'FAILED') {
          throw new Error('تعذر تحليل الملف الكبير في خدمة المراجعة. يمكنك اختيار مجلد محدد للرفع المباشر.');
        }

        if (fileUri) {
          parts.push({
            fileData: {
              fileUri,
              mimeType,
            },
          });
        }
      }
    } else {
      parts.push({
        text: `تنبيه: نوع الملف (${mimeType}) غير قابل للقراءة المباشرة، صنفه استناداً إلى اسمه وحجمه (${sizeBytes} بايت).`,
      });
    }

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: { parts },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            suggestedArabicName: {
              type: Type.STRING,
              description: 'Clean descriptive Arabic filename (without inventing fake details) with the original file extension.',
            },
            targetFolderName: {
              type: Type.STRING,
              description: 'Exact name of the best matching folder from the provided folders list, or the new folder name if shouldCreateNewFolder is true.',
            },
            shouldCreateNewFolder: {
              type: Type.BOOLEAN,
              description: 'True only if none of the existing folders fits this document.',
            },
            newFolderName: {
              type: Type.STRING,
              description: 'Name of the new folder if shouldCreateNewFolder is true, else empty string.',
            },
            summary: {
              type: Type.STRING,
              description: 'Accurate Arabic summary describing the full contents reviewed across the entire document.',
            },
            classificationReason: {
              type: Type.STRING,
              description: 'Brief Arabic explanation of why this folder and name were chosen.',
            },
            duplicateOfExistingFileId: {
              type: Type.STRING,
              nullable: true,
              description: 'Existing file ID if this file has essentially identical content to an already organized file; otherwise null.',
            },
            duplicateReason: {
              type: Type.STRING,
              description: 'Arabic explanation of the duplicate match if duplicateOfExistingFileId is not null, else empty string.',
            },
          },
          required: [
            'suggestedArabicName',
            'targetFolderName',
            'shouldCreateNewFolder',
            'newFolderName',
            'summary',
            'classificationReason',
            'duplicateReason',
          ],
        },
      },
    });

    const parsed = JSON.parse((response.text ?? '{}').trim()) as Partial<AIFileAnalysis>;
    return {
      suggestedArabicName: parsed.suggestedArabicName || originalName,
      targetFolderName: parsed.targetFolderName || folders[0] || 'المنهج التربوي',
      shouldCreateNewFolder: Boolean(parsed.shouldCreateNewFolder),
      newFolderName: parsed.newFolderName || '',
      summary: parsed.summary || 'تمت مراجعة محتوى الملف بالكامل وتحديد تصنيفه.',
      classificationReason: parsed.classificationReason || 'تم اختيار المجلد الأنسب بناءً على موضوع الملف.',
      duplicateOfExistingFileId:
        parsed.duplicateOfExistingFileId && parsed.duplicateOfExistingFileId !== 'null'
          ? parsed.duplicateOfExistingFileId
          : null,
      duplicateReason: parsed.duplicateReason || '',
    };
  } finally {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
    if (uploadedGeminiFileName) {
      ai.files.delete({ name: uploadedGeminiFileName }).catch(() => {});
    }
  }
}

function cleanStaleUploadDirs() {
  if (!fs.existsSync(TMP_UPLOADS_DIR)) return;
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(TMP_UPLOADS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(TMP_UPLOADS_DIR, entry.name);
    try {
      const stat = fs.statSync(dir);
      if (stat.mtimeMs < twoHoursAgo) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function processSingleUploadedFile(params: {
  state: WorkspaceState;
  sourceFilePath?: string;
  sourceBuffer?: Buffer;
  originalName: string;
  providedMimeType: string;
  sizeBytes: number;
  sha256: string;
  chosenFolder?: string;
  batchId: string;
  index: number;
  ai: GoogleGenAI | null;
}): Promise<BatchReportItem> {
  const {
    state,
    sourceFilePath,
    sourceBuffer,
    originalName,
    providedMimeType,
    sizeBytes,
    sha256,
    chosenFolder,
    batchId,
    index,
    ai,
  } = params;

  const { ext } = splitExtension(originalName);
  const mimeType = inferMimeType(originalName, providedMimeType);
  const now = new Date().toISOString();

  const persistBlob = () => {
    fs.mkdirSync(BLOBS_DIR, { recursive: true });
    const dest = getBlobPath(sha256);
    if (fs.existsSync(dest)) return;
    if (sourceFilePath && fs.existsSync(sourceFilePath)) {
      fs.copyFileSync(sourceFilePath, dest);
    } else if (sourceBuffer) {
      fs.writeFileSync(dest, sourceBuffer);
    } else {
      throw new Error('تعذر العثور على بيانات الملف لحفظها.');
    }
  };

  // Direct upload into a chosen folder (no AI review)
  if (chosenFolder) {
    const matchedExisting = state.folders.find(
      (f) => f.trim().toLowerCase() === chosenFolder.toLowerCase()
    );
    const targetFolder = matchedExisting || chosenFolder;
    if (!state.folders.includes(targetFolder)) {
      state.folders.push(targetFolder);
    }
    const baseName = ensureExtension(originalName, ext);
    const finalName = deduplicateTargetFileName(baseName, targetFolder, state.files);

    persistBlob();

    const directSummary = `تم رفع الملف مباشرة إلى مجلد «${targetFolder}» كما هو دون مراجعة آلية.`;
    const directReason = `اختار المستخدم مجلد «${targetFolder}» يدوياً وحفظ الملف باسمه كما رُفع.`;

    const newRecord: OrganizedFileRecord = {
      id: `file-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
      originalName,
      finalName,
      folderName: targetFolder,
      sizeBytes,
      mimeType,
      sha256,
      namingStatus: 'kept_original_name',
      summary: directSummary,
      classificationReason: directReason,
      addedAt: now,
      batchId,
    };

    state.files.push(newRecord);
    return {
      originalName,
      status: 'kept_original_name',
      finalName: newRecord.finalName,
      folderName: newRecord.folderName,
      matchedDuplicateName: null,
      summary: newRecord.summary,
      reason: newRecord.classificationReason,
      fileId: newRecord.id,
      sizeBytes: newRecord.sizeBytes,
    };
  }

  // 1. Exact SHA-256 duplicate check against existing organized files
  const exactMatch = state.files.find((f) => f.sha256 === sha256);
  if (exactMatch) {
    const reason = `تطابق كامل في البصمة الرقمية (SHA-256) والمحتوى مع الملف الموجود «${exactMatch.finalName}» في مجلد «${exactMatch.folderName}»، لذا تم حذفه تلقائياً منعاً للتكرار.`;
    state.deletedDuplicates.unshift({
      id: `dup-${Date.now()}-${index}`,
      originalName,
      sizeBytes,
      sha256,
      matchedFileId: exactMatch.id,
      matchedFileName: exactMatch.finalName,
      matchedFolderName: exactMatch.folderName,
      duplicateType: 'exact_hash',
      reason,
      detectedAt: now,
      batchId,
    });
    return {
      originalName,
      status: 'deleted_duplicate',
      finalName: null,
      folderName: null,
      matchedDuplicateName: exactMatch.finalName,
      summary: 'ملف مطابق تماماً لملف موجود مسبقاً.',
      reason,
      fileId: null,
      sizeBytes,
    };
  }

  // 2. Full content review with Gemini
  const meaningless = isMeaninglessFileName(originalName);
  const aiResult = await analyzeSingleFileWithGemini(ai!, {
    originalName,
    mimeType,
    ext,
    buffer: sourceBuffer,
    filePath: sourceFilePath,
    sizeBytes,
    meaninglessName: meaningless,
    folders: state.folders,
    existingFiles: state.files,
  });

  // 3. Content-based duplicate check flagged by Gemini
  if (aiResult.duplicateOfExistingFileId) {
    const semanticMatch = state.files.find((f) => f.id === aiResult.duplicateOfExistingFileId);
    if (semanticMatch) {
      const reason =
        aiResult.duplicateReason ||
        `تطابق محتوى الملف بعد المراجعة الكاملة مع الملف «${semanticMatch.finalName}» في مجلد «${semanticMatch.folderName}»، لذا تم حذفه منعاً للتكرار.`;
      state.deletedDuplicates.unshift({
        id: `dup-${Date.now()}-${index}`,
        originalName,
        sizeBytes,
        sha256,
        matchedFileId: semanticMatch.id,
        matchedFileName: semanticMatch.finalName,
        matchedFolderName: semanticMatch.folderName,
        duplicateType: 'content_duplicate',
        reason,
        detectedAt: now,
        batchId,
      });
      return {
        originalName,
        status: 'deleted_duplicate',
        finalName: null,
        folderName: null,
        matchedDuplicateName: semanticMatch.finalName,
        summary: aiResult.summary,
        reason,
        fileId: null,
        sizeBytes,
      };
    }
  }

  // 4. Determine folder (match existing folders or proposed new folder)
  let targetFolder = sanitizeFileName(aiResult.targetFolderName);
  const existingFolderMatch = state.folders.find(
    (f) => f.trim().toLowerCase() === targetFolder.toLowerCase()
  );
  if (existingFolderMatch) {
    targetFolder = existingFolderMatch;
  } else if (aiResult.shouldCreateNewFolder && aiResult.newFolderName.trim()) {
    targetFolder = sanitizeFileName(aiResult.newFolderName);
    if (!state.folders.includes(targetFolder)) {
      state.folders.push(targetFolder);
    }
  } else {
    targetFolder = state.folders[0] || 'المنهج التربوي';
  }

  // 5. Honor naming rule: keep meaningful names unchanged, rename unnamed/numeric/symbolic files
  const namingStatus: 'renamed_after_review' | 'kept_original_name' = meaningless
    ? 'renamed_after_review'
    : 'kept_original_name';

  const baseName = meaningless
    ? ensureExtension(aiResult.suggestedArabicName, ext)
    : ensureExtension(originalName, ext);

  const finalName = deduplicateTargetFileName(baseName, targetFolder, state.files);

  persistBlob();

  const newRecord: OrganizedFileRecord = {
    id: `file-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`,
    originalName,
    finalName,
    folderName: targetFolder,
    sizeBytes,
    mimeType,
    sha256,
    namingStatus,
    summary: aiResult.summary,
    classificationReason: aiResult.classificationReason,
    addedAt: now,
    batchId,
  };

  state.files.push(newRecord);
  return {
    originalName,
    status: namingStatus,
    finalName: newRecord.finalName,
    folderName: newRecord.folderName,
    matchedDuplicateName: null,
    summary: newRecord.summary,
    reason: newRecord.classificationReason,
    fileId: newRecord.id,
    sizeBytes: newRecord.sizeBytes,
  };
}

async function startServer() {
  // Ensure initial workspace is seeded and all project files are audited & saved inside storage/
  runSmartStorageAudit(loadState());
  cleanStaleUploadDirs();

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 500 * 1024 * 1024, // 500MB per file
      files: 30,
    },
  });

  const chunkUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 16 * 1024 * 1024, // 16MB per chunk (client uses 4MB chunks)
      files: 1,
    },
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/workspace', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const state = loadState();
    res.json(state);
  });

  app.post('/api/smart-audit', (_req, res) => {
    const { state, audit } = runSmartStorageAudit(loadState());
    res.json({ workspace: state, audit });
  });

  app.post('/api/folders', (req, res) => {
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const cleaned = sanitizeFileName(rawName);
    if (!cleaned) {
      res.status(400).json({ error: 'يرجى إدخال اسم صالح للمجلد.' });
      return;
    }

    const state = loadState();
    if (!state.folders.includes(cleaned)) {
      state.folders.push(cleaned);
      saveState(state);
    }
    res.json(state);
  });

  app.patch('/api/files/:id', (req, res) => {
    const state = loadState();
    const file = state.files.find((f) => f.id === req.params.id);
    if (!file) {
      res.status(404).json({ error: 'الملف غير موجود.' });
      return;
    }

    const nextFolder =
      typeof req.body?.folderName === 'string' && req.body.folderName.trim()
        ? sanitizeFileName(req.body.folderName)
        : file.folderName;

    if (!state.folders.includes(nextFolder)) {
      state.folders.push(nextFolder);
    }

    const { ext } = splitExtension(file.finalName);
    const requestedName =
      typeof req.body?.finalName === 'string' && req.body.finalName.trim()
        ? ensureExtension(req.body.finalName, ext)
        : file.finalName;

    file.folderName = nextFolder;
    file.finalName = deduplicateTargetFileName(requestedName, nextFolder, state.files, file.id);

    // Sync lastBatchReport entry if present
    for (const item of state.lastBatchReport) {
      if (item.fileId === file.id) {
        item.finalName = file.finalName;
        item.folderName = file.folderName;
      }
    }

    saveState(state);
    res.json(state);
  });

  app.delete('/api/files/:id', (req, res) => {
    const state = loadState();
    const index = state.files.findIndex((f) => f.id === req.params.id);
    if (index === -1) {
      res.status(404).json({ error: 'الملف غير موجود.' });
      return;
    }
    const [removed] = state.files.splice(index, 1);
    state.lastBatchReport = state.lastBatchReport.filter((item) => item.fileId !== req.params.id);
    if (removed && !state.files.some((f) => f.sha256 === removed.sha256)) {
      const blobPath = getBlobPath(removed.sha256);
      if (fs.existsSync(blobPath)) {
        fs.unlinkSync(blobPath);
      }
    }
    saveState(state);
    res.json(state);
  });

  app.post('/api/uploads/init', (req, res) => {
    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName : 'file';
    const totalSize = Number(req.body?.totalSize);
    const totalChunks = Number(req.body?.totalChunks);

    if (!Number.isFinite(totalChunks) || totalChunks < 1 || totalChunks > 2000) {
      res.status(400).json({ error: 'عدد أجزاء الملف غير صالح للرفع.' });
      return;
    }
    if (!Number.isFinite(totalSize) || totalSize < 0 || totalSize > 500 * 1024 * 1024) {
      res.status(400).json({ error: 'حجم الملف يتجاوز الحد المسموح به (500 MB).' });
      return;
    }

    const uploadId = crypto.randomUUID();
    const uploadDir = path.join(TMP_UPLOADS_DIR, uploadId);
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(
      path.join(uploadDir, 'meta.json'),
      JSON.stringify({ fileName, totalSize, totalChunks, createdAt: Date.now() }),
      'utf8'
    );

    res.json({ uploadId });
  });

  app.post('/api/uploads/chunk', chunkUpload.single('chunk'), (req, res) => {
    const uploadId = typeof req.body?.uploadId === 'string' ? req.body.uploadId : '';
    const chunkIndex = Number(req.body?.chunkIndex);

    if (!/^[a-zA-Z0-9_-]+$/.test(uploadId)) {
      res.status(400).json({ error: 'معرف جلسة الرفع غير صالح.' });
      return;
    }

    const uploadDir = path.join(TMP_UPLOADS_DIR, uploadId);
    const metaPath = path.join(uploadDir, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      res.status(404).json({ error: 'انتهت جلسة الرفع أو غير موجودة، يرجى إعادة المحاولة.' });
      return;
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { totalChunks: number };
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      res.status(400).json({ error: 'رقم جزء الملف غير صالح.' });
      return;
    }

    if (!req.file?.buffer) {
      res.status(400).json({ error: 'بيانات جزء الملف مفقودة.' });
      return;
    }

    const chunkPath = path.join(uploadDir, `chunk_${String(chunkIndex).padStart(6, '0')}`);
    fs.writeFileSync(chunkPath, req.file.buffer);
    res.json({ ok: true, chunkIndex });
  });

  app.post('/api/uploads/complete', async (req, res) => {
    const uploadId = typeof req.body?.uploadId === 'string' ? req.body.uploadId : '';
    if (!/^[a-zA-Z0-9_-]+$/.test(uploadId)) {
      res.status(400).json({ error: 'معرف جلسة الرفع غير صالح.' });
      return;
    }

    const uploadDir = path.join(TMP_UPLOADS_DIR, uploadId);
    const metaPath = path.join(uploadDir, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      res.status(404).json({ error: 'تعذر العثور على بيانات الملف المرفوع.' });
      return;
    }

    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        fileName: string;
        totalSize: number;
        totalChunks: number;
      };
      const originalName =
        typeof req.body?.originalName === 'string' && req.body.originalName.trim()
          ? req.body.originalName.trim()
          : meta.fileName;
      const providedMimeType =
        typeof req.body?.mimeType === 'string' ? req.body.mimeType : 'application/octet-stream';
      const rawChosenFolder =
        typeof req.body?.targetFolder === 'string' ? sanitizeFileName(req.body.targetFolder) : '';
      const chosenFolder = rawChosenFolder && rawChosenFolder !== 'AUTO' ? rawChosenFolder : undefined;
      const batchId =
        typeof req.body?.batchId === 'string' && req.body.batchId.trim()
          ? req.body.batchId.trim()
          : `batch-${Date.now()}`;
      const resetBatchReport = Boolean(req.body?.resetBatchReport);
      const fileIndex = Number.isFinite(Number(req.body?.fileIndex)) ? Number(req.body.fileIndex) : 0;

      const assembledPath = path.join(uploadDir, 'assembled.bin');
      const hasher = crypto.createHash('sha256');
      let assembledSize = 0;

      const outFd = fs.openSync(assembledPath, 'w');
      try {
        for (let idx = 0; idx < meta.totalChunks; idx++) {
          const chunkPath = path.join(uploadDir, `chunk_${String(idx).padStart(6, '0')}`);
          if (!fs.existsSync(chunkPath)) {
            res.status(400).json({ error: `الجزء رقم ${idx + 1} من الملف مفقود.` });
            return;
          }
          const chunkBuf = fs.readFileSync(chunkPath);
          fs.writeSync(outFd, chunkBuf);
          hasher.update(chunkBuf);
          assembledSize += chunkBuf.length;
          fs.unlinkSync(chunkPath);
        }
      } finally {
        fs.closeSync(outFd);
      }

      const sha256 = hasher.digest('hex');
      const state = loadState();
      const ai = chosenFolder ? null : getGenAIClient();

      const item = await processSingleUploadedFile({
        state,
        sourceFilePath: assembledPath,
        originalName,
        providedMimeType,
        sizeBytes: assembledSize,
        sha256,
        chosenFolder,
        batchId,
        index: fileIndex,
        ai,
      });

      if (resetBatchReport) {
        state.lastBatchReport = [item];
      } else {
        state.lastBatchReport.push(item);
      }
      saveState(state);
      res.json({ workspace: state, item });
    } catch (error: unknown) {
      console.error('Error in /api/uploads/complete:', error);
      const message = error instanceof Error ? error.message : 'حدث خطأ أثناء حفظ أو مراجعة الملف.';
      res.status(500).json({ error: message });
    } finally {
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  });

  app.post('/api/organize-files', upload.array('files', 30), async (req, res) => {
    try {
      const uploadedFiles = (req.files as Express.Multer.File[]) || [];
      if (uploadedFiles.length === 0) {
        res.status(400).json({ error: 'يرجى اختيار ملف واحد على الأقل للرفع والمراجعة.' });
        return;
      }

      let explicitNames: string[] = [];
      if (typeof req.body?.originalNames === 'string') {
        try {
          const parsedNames = JSON.parse(req.body.originalNames);
          if (Array.isArray(parsedNames)) {
            explicitNames = parsedNames.map((n) => String(n));
          }
        } catch {
          explicitNames = [];
        }
      }

      const rawChosenFolder =
        typeof req.body?.targetFolder === 'string' ? sanitizeFileName(req.body.targetFolder) : '';
      const chosenFolder = rawChosenFolder && rawChosenFolder !== 'AUTO' ? rawChosenFolder : undefined;

      const state = loadState();
      const ai = chosenFolder ? null : getGenAIClient();
      const batchId = `batch-${Date.now()}`;
      const batchReport: BatchReportItem[] = [];

      for (let i = 0; i < uploadedFiles.length; i++) {
        const mf = uploadedFiles[i];
        const originalName = decodeOriginalFilename(mf.originalname, explicitNames[i]);
        const sha256 = computeSha256(mf.buffer);
        const item = await processSingleUploadedFile({
          state,
          sourceBuffer: mf.buffer,
          originalName,
          providedMimeType: mf.mimetype,
          sizeBytes: mf.size,
          sha256,
          chosenFolder,
          batchId,
          index: i,
          ai,
        });
        batchReport.push(item);
      }

      state.lastBatchReport = batchReport;
      saveState(state);
      res.json(state);
    } catch (error: unknown) {
      console.error('Error in /api/organize-files:', error);
      const message = error instanceof Error ? error.message : 'حدث خطأ أثناء مراجعة الملفات وتصنيفها.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/reset-initial', (_req, res) => {
    const state = seedInitialWorkspace();
    res.json(state);
  });

  app.get('/api/download/file/:id', (req, res) => {
    const state = loadState();
    const file = state.files.find((f) => f.id === req.params.id);
    if (!file) {
      res.status(404).json({ error: 'الملف غير موجود.' });
      return;
    }

    const blobPath = getBlobPath(file.sha256);
    if (!fs.existsSync(blobPath)) {
      res.status(404).json({ error: 'تعذر العثور على محتوى الملف المحفوظ.' });
      return;
    }

    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', makeContentDisposition(file.finalName, 'attachment'));
    res.sendFile(blobPath);
  });

  app.get('/api/preview/file/:id', (req, res) => {
    const state = loadState();
    const file = state.files.find((f) => f.id === req.params.id);
    if (!file) {
      res.status(404).json({ error: 'الملف غير موجود.' });
      return;
    }

    const blobPath = getBlobPath(file.sha256);
    if (!fs.existsSync(blobPath)) {
      res.status(404).json({ error: 'تعذر العثور على محتوى الملف المحفوظ.' });
      return;
    }

    const contentType =
      file.mimeType && file.mimeType !== 'application/octet-stream'
        ? file.mimeType
        : inferMimeType(file.finalName, file.mimeType);

    res.setHeader(
      'Content-Type',
      contentType.startsWith('text/') ? `${contentType}; charset=utf-8` : contentType
    );
    res.setHeader('Content-Disposition', makeContentDisposition(file.finalName, 'inline'));
    res.sendFile(blobPath);
  });

  app.get('/api/preview/text/:id', async (req, res) => {
    try {
      const state = loadState();
      const file = state.files.find((f) => f.id === req.params.id);
      if (!file) {
        res.status(404).json({ error: 'الملف غير موجود.' });
        return;
      }

      const blobPath = getBlobPath(file.sha256);
      if (!fs.existsSync(blobPath)) {
        res.status(404).json({ error: 'تعذر العثور على محتوى الملف المحفوظ.' });
        return;
      }

      const buffer = fs.readFileSync(blobPath);
      const { ext } = splitExtension(file.finalName);

      if (isTextReadableMime(file.mimeType, ext)) {
        const rawText = buffer.toString('utf8');
        const truncated = rawText.length > 200000;
        res.json({ text: rawText.slice(0, 200000), truncated });
        return;
      }

      if (['docx', 'pptx', 'xlsx'].includes(ext)) {
        const extracted = await extractOfficeXmlText(buffer);
        if (extracted) {
          res.json({ text: extracted, truncated: false });
          return;
        }
      }

      res.status(415).json({ error: 'هذا النوع لا يدعم المعاينة النصية المباشرة.' });
    } catch (error) {
      console.error('Error previewing text:', error);
      res.status(500).json({ error: 'تعذر قراءة محتوى الملف للمعاينة.' });
    }
  });

  app.get('/api/download/folder/:folderName', async (req, res) => {
    try {
      const state = loadState();
      const folderName = req.params.folderName;
      if (!state.folders.includes(folderName)) {
        res.status(404).json({ error: 'المجلد غير موجود.' });
        return;
      }

      const folderFiles = state.files.filter((f) => f.folderName === folderName);
      const zip = new JSZip();

      for (const f of folderFiles) {
        const blobPath = getBlobPath(f.sha256);
        if (fs.existsSync(blobPath)) {
          zip.file(f.finalName, fs.readFileSync(blobPath));
        }
      }

      const zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', makeContentDisposition(`${folderName}.zip`));
      res.send(zipBuffer);
    } catch (error) {
      console.error('Error building folder ZIP:', error);
      res.status(500).json({ error: 'تعذر إنشاء الملف المضغوط للمجلد.' });
    }
  });

  app.get('/api/download/all', async (_req, res) => {
    try {
      const state = loadState();
      const zip = new JSZip();

      for (const folderName of state.folders) {
        zip.folder(folderName);
      }

      for (const f of state.files) {
        const blobPath = getBlobPath(f.sha256);
        if (fs.existsSync(blobPath)) {
          zip.file(`${f.folderName}/${f.finalName}`, fs.readFileSync(blobPath));
        }
      }

      const zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', makeContentDisposition('جميع_المجلدات_المنظمة.zip'));
      res.send(zipBuffer);
    } catch (error) {
      console.error('Error building full archive ZIP:', error);
      res.status(500).json({ error: 'تعذر إنشاء الأرشيف المضغوط الكامل.' });
    }
  });

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (!req.path.startsWith('/api/')) {
        next(err);
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'حجم الملف يتجاوز الحد المسموح به للطلب الواحد.' });
          return;
        }
        if (err.code === 'LIMIT_FILE_COUNT') {
          res.status(400).json({ error: 'تم تجاوز الحد الأقصى لعدد الملفات في الطلب الواحد.' });
          return;
        }
        res.status(400).json({ error: `تعذر استقبال الملف المرفوع (${err.message}).` });
        return;
      }
      const message = err instanceof Error ? err.message : 'حدث خطأ غير متوقع في الخادم.';
      res.status(500).json({ error: message });
    }
  );

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
