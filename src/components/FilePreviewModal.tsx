import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Folder,
  Loader2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  fetchFilePreviewText,
  getFileDownloadUrl,
  getFilePreviewUrl,
} from '../services/organizerApi';
import { OrganizedFile } from '../types/organizer';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface FilePreviewModalProps {
  file: OrganizedFile;
  filesInScope: OrganizedFile[];
  folders: string[];
  onClose: () => void;
  onSelectFile: (file: OrganizedFile) => void;
  onMoveFolder: (fileId: string, nextFolder: string) => void;
}

function getExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx === -1 ? '' : name.slice(idx + 1).toLowerCase();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

interface PdfCanvasViewerProps {
  previewUrl: string;
  downloadUrl: string;
  fileName: string;
}

const PdfCanvasViewer: React.FC<PdfCanvasViewerProps> = ({
  previewUrl,
  downloadUrl,
  fileName,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [loadingDoc, setLoadingDoc] = useState(true);
  const [renderingPage, setRenderingPage] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;
    const controller = new AbortController();

    setLoadingDoc(true);
    setPdfError(null);
    setPdfDoc(null);
    setNumPages(0);
    setCurrentPage(1);

    (async () => {
      try {
        const res = await fetch(previewUrl, { signal: controller.signal });
        if (!res.ok) {
          throw new Error('تعذر تحميل ملف PDF للمعاينة.');
        }
        const buffer = await res.arrayBuffer();
        if (cancelled) return;

        loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(buffer),
        });
        loadedDoc = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }
        setPdfDoc(loadedDoc);
        setNumPages(loadedDoc.numPages);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setPdfError(err instanceof Error ? err.message : 'تعذر عرض ملف PDF.');
      } finally {
        if (!cancelled) {
          setLoadingDoc(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (loadedDoc) {
        loadedDoc.cleanup().catch(() => {});
      }
      if (loadingTask) {
        loadingTask.destroy().catch(() => {});
      }
    };
  }, [previewUrl]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;

    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    setRenderingPage(true);

    (async () => {
      try {
        const page = await pdfDoc.getPage(currentPage);
        if (cancelled || !canvasRef.current) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        const context = canvas.getContext('2d');
        if (!context) return;

        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        context.setTransform(dpr, 0, 0, dpr, 0, 0);

        renderTask = page.render({
          canvasContext: context,
          canvas,
          viewport,
        });
        await renderTask.promise;

        if (!cancelled && containerRef.current) {
          containerRef.current.scrollTop = 0;
        }
      } catch (err) {
        if (
          !cancelled &&
          !(err instanceof Error && err.name === 'RenderingCancelledException')
        ) {
          setPdfError('تعذر رسم هذه الصفحة من ملف PDF.');
        }
      } finally {
        if (!cancelled) {
          setRenderingPage(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (renderTask) {
        renderTask.cancel();
      }
    };
  }, [pdfDoc, currentPage, scale]);

  if (loadingDoc) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-sm text-slate-600">
        <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
        <span>جاري تجهيز صفحات الملف للمعاينة...</span>
      </div>
    );
  }

  if (pdfError) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center gap-4 bg-white">
        <FileText className="w-10 h-10 text-slate-400" />
        <p className="text-sm text-red-700">{pdfError}</p>
        <div className="flex items-center gap-3">
          <a
            href={previewUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
          >
            <ExternalLink className="w-4 h-4" />
            <span>فتح في تبويب جديد</span>
          </a>
          <a
            href={downloadUrl}
            download={fileName}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
          >
            <Download className="w-4 h-4" />
            <span>تنزيل الملف</span>
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* PDF Controls Bar */}
      <div className="px-4 py-2 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0 text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <ChevronRight className="w-3.5 h-3.5" />
            <span>السابقة</span>
          </button>

          <div className="flex items-center gap-1.5 text-slate-700">
            <span>صفحة</span>
            <input
              type="number"
              min={1}
              max={numPages}
              value={currentPage}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val) && val >= 1 && val <= numPages) {
                  setCurrentPage(val);
                }
              }}
              aria-label="رقم الصفحة"
              className="w-14 px-2 py-1 text-center font-mono tabular-nums border border-slate-300 rounded-md bg-white focus:outline-none focus:border-blue-600"
            />
            <span className="font-mono tabular-nums text-slate-500">من {numPages}</span>
          </div>

          <button
            type="button"
            disabled={currentPage >= numPages}
            onClick={() => setCurrentPage((p) => Math.min(numPages, p + 1))}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <span>التالية</span>
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={scale <= 0.6}
            onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.2).toFixed(2))))}
            title="تصغير"
            className="p-1.5 rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="w-12 text-center font-mono tabular-nums text-slate-700">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            disabled={scale >= 2.6}
            onClick={() => setScale((s) => Math.min(2.6, Number((s + 0.2).toFixed(2))))}
            title="تكبير"
            className="p-1.5 rounded-md border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          {renderingPage && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 mr-1" />}
        </div>
      </div>

      {/* Scrollable Canvas Stage */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 overflow-auto p-4 sm:p-6 flex justify-center items-start bg-slate-200/70"
      >
        <canvas
          ref={canvasRef}
          className="bg-white shadow-md border border-slate-300 rounded-sm"
        />
      </div>
    </div>
  );
};

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  filesInScope,
  folders,
  onClose,
  onSelectFile,
  onMoveFolder,
}) => {
  const ext = getExtension(file.finalName);
  const isPdf = file.mimeType === 'application/pdf' || ext === 'pdf';
  const isImage =
    file.mimeType.startsWith('image/') ||
    ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext);
  const isVideo = file.mimeType.startsWith('video/') || ['mp4', 'webm', 'mov'].includes(ext);
  const isAudio = file.mimeType.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'm4a'].includes(ext);
  const isTextOrOffice =
    file.mimeType.startsWith('text/') ||
    ['txt', 'md', 'csv', 'json', 'html', 'htm', 'xml', 'yaml', 'yml', 'docx', 'pptx', 'xlsx'].includes(ext);

  const [textContent, setTextContent] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const currentIndex = filesInScope.findIndex((f) => f.id === file.id);
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex !== -1 && currentIndex < filesInScope.length - 1;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    setImageFailed(false);
    setTextContent(null);
    setTextError(null);
    setTextTruncated(false);

    if (!isTextOrOffice) return;

    let active = true;
    setTextLoading(true);
    fetchFilePreviewText(file.id)
      .then((res) => {
        if (active) {
          setTextContent(res.text);
          setTextTruncated(res.truncated);
        }
      })
      .catch((err) => {
        if (active) {
          setTextError(err instanceof Error ? err.message : 'تعذر تحميل نص الملف.');
        }
      })
      .finally(() => {
        if (active) setTextLoading(false);
      });

    return () => {
      active = false;
    };
  }, [file.id, isTextOrOffice]);

  const previewUrl = getFilePreviewUrl(file.id);
  const downloadUrl = getFileDownloadUrl(file.id);

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={`معاينة ${file.finalName}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white border border-slate-200 rounded-xl w-full max-w-6xl h-[90vh] flex flex-col overflow-hidden shadow-2xl">
        {/* Modal Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-4 shrink-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <FileText className="w-4 h-4 text-blue-600 shrink-0" />
              <h2 className="text-sm sm:text-base font-bold text-slate-900 truncate">
                {file.finalName}
              </h2>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span className="inline-flex items-center gap-1 text-slate-700 font-medium">
                <Folder className="w-3.5 h-3.5 text-slate-400" />
                {file.folderName}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">{formatBytes(file.sizeBytes)}</span>
              <span aria-hidden="true">·</span>
              <span>
                الأصلي:{' '}
                <span className="font-mono text-slate-700" dir="ltr">
                  {file.originalName}
                </span>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {filesInScope.length > 1 && (
              <div className="flex items-center gap-1 border border-slate-200 rounded-lg p-0.5 bg-slate-50">
                <button
                  type="button"
                  disabled={!hasPrev}
                  onClick={() => hasPrev && onSelectFile(filesInScope[currentIndex - 1])}
                  title="الملف السابق"
                  className="p-1.5 rounded-md text-slate-700 hover:bg-white disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <span className="px-2 text-xs font-mono tabular-nums text-slate-600">
                  {currentIndex + 1} / {filesInScope.length}
                </span>
                <button
                  type="button"
                  disabled={!hasNext}
                  onClick={() => hasNext && onSelectFile(filesInScope[currentIndex + 1])}
                  title="الملف التالي"
                  className="p-1.5 rounded-md text-slate-700 hover:bg-white disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
            >
              {showDetails ? 'إخفاء الملخص' : 'ملخص المراجعة'}
            </button>

            <a
              href={previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>فتح في تبويب</span>
            </a>

            <a
              href={downloadUrl}
              download={file.finalName}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>تنزيل الملف</span>
            </a>

            <button
              type="button"
              onClick={onClose}
              aria-label="إغلاق المعاينة"
              className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Collapsible Review Info Strip */}
        {showDetails && (
          <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 text-xs text-slate-700 flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
            <div className="space-y-1 flex-1 leading-relaxed">
              <div>
                <span className="font-semibold text-slate-900">ملخص المحتوى: </span>
                {file.summary}
              </div>
              <div>
                <span className="font-semibold text-slate-900">سبب التصنيف: </span>
                {file.classificationReason}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-slate-600 font-medium">تغيير المجلد:</span>
              <select
                value={file.folderName}
                onChange={(e) => onMoveFolder(file.id, e.target.value)}
                className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 cursor-pointer"
              >
                {folders.map((folder) => (
                  <option key={folder} value={folder}>
                    {folder}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        {/* Preview Body */}
        <div className="flex-1 min-h-0 bg-slate-100 flex flex-col">
          {isPdf ? (
            <PdfCanvasViewer
              key={file.id}
              previewUrl={previewUrl}
              downloadUrl={downloadUrl}
              fileName={file.finalName}
            />
          ) : isImage ? (
            <div className="flex-1 overflow-auto flex items-center justify-center p-6">
              {imageFailed ? (
                <div className="text-center text-sm text-slate-600 space-y-3">
                  <p>تعذر عرض الصورة مباشرة داخل المتصفح.</p>
                  <a
                    href={downloadUrl}
                    download={file.finalName}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
                  >
                    <Download className="w-4 h-4" />
                    <span>تنزيل الصورة</span>
                  </a>
                </div>
              ) : (
                <img
                  src={previewUrl}
                  alt={file.finalName}
                  referrerPolicy="no-referrer"
                  onError={() => setImageFailed(true)}
                  className="max-w-full max-h-full object-contain rounded-lg border border-slate-200 bg-white"
                />
              )}
            </div>
          ) : isVideo ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <video
                key={file.id}
                src={previewUrl}
                controls
                className="max-w-full max-h-full rounded-lg bg-black"
              />
            </div>
          ) : isAudio ? (
            <div className="flex-1 flex flex-col items-center justify-center p-6 gap-4">
              <div className="text-sm font-semibold text-slate-800">{file.finalName}</div>
              <audio key={file.id} src={previewUrl} controls className="w-full max-w-md" />
            </div>
          ) : isTextOrOffice ? (
            <div className="flex-1 overflow-auto p-6 bg-white">
              {textLoading ? (
                <div className="flex items-center justify-center gap-2 text-sm text-slate-500 py-16">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>جاري تحميل محتوى الملف...</span>
                </div>
              ) : textError ? (
                <div className="text-center text-sm text-red-700 py-12">{textError}</div>
              ) : (
                <div className="max-w-4xl mx-auto space-y-3">
                  {textTruncated && (
                    <div className="px-3 py-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg">
                      تم عرض أول 200,000 حرف للمعاينة السريعة. يمكنك تنزيل الملف لقراءته كاملاً.
                    </div>
                  )}
                  <pre
                    dir="auto"
                    className="whitespace-pre-wrap break-words text-sm text-slate-800 leading-relaxed font-sans bg-slate-50 border border-slate-200 rounded-lg p-5"
                  >
                    {textContent}
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center gap-4 bg-white">
              <FileText className="w-10 h-10 text-slate-400" />
              <div className="space-y-1 max-w-lg">
                <h3 className="text-base font-bold text-slate-900">
                  هذا التنسيق لا يدعم المعاينة التفاعلية المباشرة
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">{file.summary}</p>
              </div>
              <a
                href={downloadUrl}
                download={file.finalName}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
              >
                <Download className="w-4 h-4" />
                <span>تنزيل الملف لفتحه على جهازك</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
