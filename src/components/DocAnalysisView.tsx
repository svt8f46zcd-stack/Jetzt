import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  FileSpreadsheet,
  FileText,
  Loader2,
  Presentation,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { authFetch } from '../lib/firebase';
import { useAuth } from './AuthContext';

type DocAnalysisMode = 'summarize' | 'extract' | 'qa';

interface DocAnalysisRecord {
  id?: number;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  prompt: string;
  summary: string;
  structuredJson?: unknown;
  model: string;
  createdAt?: string;
}

const ACCEPTED_EXTENSIONS = ['.pdf', '.docx', '.xlsx', '.pptx'];
const MAX_FILE_BYTES = 25 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function FileIcon({ fileName }: { fileName: string }) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.xlsx')) {
    return <FileSpreadsheet className="w-4 h-4 text-emerald-400 shrink-0" />;
  }
  if (lower.endsWith('.pptx')) {
    return <Presentation className="w-4 h-4 text-amber-400 shrink-0" />;
  }
  return <FileText className="w-4 h-4 text-sky-400 shrink-0" />;
}

export const DocAnalysisView: React.FC = () => {
  const { user, authReady } = useAuth();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [mode, setMode] = useState<DocAnalysisMode>('summarize');
  const [question, setQuestion] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DocAnalysisRecord | null>(null);
  const [history, setHistory] = useState<DocAnalysisRecord[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  useEffect(() => {
    if (!authReady || !user) {
      setHistory([]);
      return;
    }
    let cancelled = false;
    const loadHistory = async () => {
      setLoadingHistory(true);
      try {
        const res = await authFetch('/api/docs/history');
        if (!res.ok) return;
        const data = (await res.json()) as { items?: DocAnalysisRecord[] };
        if (!cancelled && Array.isArray(data.items)) {
          setHistory(data.items);
        }
      } catch {
        // leave empty on transient read failure
      } finally {
        if (!cancelled) setLoadingHistory(false);
      }
    };
    void loadHistory();
    return () => {
      cancelled = true;
    };
  }, [authReady, user]);

  const validateAndSelectFile = (file: File) => {
    setError(null);
    const lower = file.name.toLowerCase();
    const okExt = ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!okExt) {
      setError('Unsupported file type. Please upload a PDF (.pdf), Word (.docx), Excel (.xlsx), or PowerPoint (.pptx) file.');
      return;
    }
    if (file.size === 0) {
      setError('The selected file appears to be empty.');
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setError('File exceeds the 25 MB upload limit.');
      return;
    }
    setSelectedFile(file);
  };

  const handleAnalyze = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) {
      setError('Please upload a document first.');
      return;
    }
    if (mode === 'qa' && !question.trim()) {
      setError('Enter a question to ask about the uploaded file.');
      return;
    }

    setError(null);
    setIsAnalyzing(true);
    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('mode', mode);
      if (question.trim()) {
        formData.append('question', question.trim());
      }

      const res = user
        ? await authFetch('/api/docs/analyze', { method: 'POST', body: formData })
        : await fetch('/api/docs/analyze', { method: 'POST', body: formData });

      const payload = (await res.json()) as {
        analysis?: DocAnalysisRecord;
        error?: string;
      };

      if (!res.ok || !payload.analysis) {
        setError(payload.error || 'Document analysis failed. Please try again.');
        return;
      }

      setResult(payload.analysis);
      if (user) {
        setHistory((prev) => [payload.analysis!, ...prev].slice(0, 50));
      }
    } catch {
      setError('Network error while analyzing the document. Please try again.');
    } finally {
      setIsAnalyzing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#2B2F38] pb-5">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[#F3F4F6]">
            Document &amp; File Analysis
          </h1>
          <p className="mt-1 text-sm text-[#9CA3B2] max-w-2xl">
            Upload PDF, Word, Excel, or PowerPoint files (mix notes, studio briefs, setlists, mastering sheets) to summarize key points, extract structured JSON, or ask grounded questions.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Upload & Query Panel */}
        <form
          onSubmit={handleAnalyze}
          className="xl:col-span-5 rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 space-y-5"
        >
          <div>
            <label className="block text-xs font-medium text-[#D1D5DB] mb-2">
              Source Document (.pdf, .docx, .xlsx, .pptx)
            </label>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) validateAndSelectFile(file);
              }}
              onClick={() => inputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  inputRef.current?.click();
                }
              }}
              className={`rounded-md border border-dashed p-5 text-center cursor-pointer transition-colors ${
                isDragging
                  ? 'border-amber-500 bg-amber-500/10'
                  : 'border-[#383E4A] bg-[#141518] hover:border-amber-500/60'
              }`}
            >
              <input
                ref={inputRef}
                type="file"
                accept=".pdf,.docx,.xlsx,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) validateAndSelectFile(file);
                  e.target.value = '';
                }}
              />
              <Upload className="w-5 h-5 text-amber-400 mx-auto mb-2" />
              <div className="text-sm font-medium text-[#F3F4F6]">
                Click to upload or drop a file
              </div>
              <div className="text-xs text-[#6B7280] mt-1">
                PDF, Word, Excel, or PowerPoint · up to 25 MB
              </div>
            </div>

            {selectedFile && (
              <div className="mt-3 flex items-center justify-between gap-2 rounded-md border border-[#2B2F38] bg-[#141518] px-3 py-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileIcon fileName={selectedFile.name} />
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[#F3F4F6] truncate">
                      {selectedFile.name}
                    </div>
                    <div className="text-[11px] font-mono text-[#6B7280]">
                      {formatBytes(selectedFile.size)}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedFile(null)}
                  aria-label="Remove selected file"
                  className="p-1 text-[#9CA3B2] hover:text-white"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          <div>
            <span className="block text-xs font-medium text-[#D1D5DB] mb-2">
              Analysis Mode
            </span>
            <div
              role="group"
              aria-label="Document analysis mode"
              className="grid grid-cols-3 gap-1.5 p-1 rounded-md bg-[#141518] border border-[#2B2F38]"
            >
              {(
                [
                  ['summarize', 'Summarize'],
                  ['extract', 'Extract JSON'],
                  ['qa', 'Ask Question'],
                ] as Array<[DocAnalysisMode, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setMode(id)}
                  aria-pressed={mode === id}
                  className={`py-1.5 px-2 rounded text-xs font-medium transition-colors ${
                    mode === id
                      ? 'bg-[#262A34] text-amber-400'
                      : 'text-[#9CA3B2] hover:text-[#F3F4F6]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label
              htmlFor="doc-question"
              className="block text-xs font-medium text-[#D1D5DB] mb-1.5"
            >
              {mode === 'qa'
                ? 'Question grounded in the document'
                : mode === 'extract'
                  ? 'Optional extraction focus (e.g., tracklist, frequencies, deadlines)'
                  : 'Optional summary focus'}
            </label>
            <textarea
              id="doc-question"
              rows={3}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={
                mode === 'qa'
                  ? 'e.g., Which LUFS targets and mastering deadlines are specified?'
                  : mode === 'extract'
                    ? 'e.g., Extract BPM, key, section timings, and action items.'
                    : 'e.g., Focus on mix revision notes and arrangement changes.'
              }
              className="w-full rounded-md border border-[#2B2F38] bg-[#141518] px-3 py-2 text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:ring-2 focus:ring-amber-500/70 resize-y"
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
            >
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={isAnalyzing || !selectedFile}
            className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-md bg-amber-500 text-[#141518] text-xs font-semibold hover:bg-amber-400 disabled:opacity-50 transition-colors"
          >
            {isAnalyzing ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Analyzing document…</span>
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                <span>Analyze Document</span>
              </>
            )}
          </button>

          {!user && (
            <p className="text-[11px] text-[#6B7280]">
              Sign in with Google from the sidebar to automatically save document analyses to your account.
            </p>
          )}
        </form>

        {/* Result & History Panel */}
        <div className="xl:col-span-7 space-y-6">
          <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5 min-h-[260px]">
            <div className="flex items-center justify-between border-b border-[#262932] pb-3 mb-4">
              <h2 className="text-base font-semibold text-[#F3F4F6]">Analysis Result</h2>
              {result && (
                <span className="inline-flex items-center gap-1.5 text-xs text-emerald-400">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>{result.fileName}</span>
                </span>
              )}
            </div>

            {!result ? (
              <div className="py-12 text-center text-sm text-[#6B7280]">
                Upload a PDF, Word, Excel, or PowerPoint file and click Analyze Document to view results here.
              </div>
            ) : (
              <div className="space-y-4">
                <div className="text-xs text-[#9CA3B2] whitespace-pre-wrap leading-relaxed">
                  {result.summary}
                </div>

                {result.structuredJson !== undefined && result.structuredJson !== null && (
                  <div>
                    <div className="text-xs font-medium text-[#D1D5DB] mb-1.5">
                      Extracted Structured Data (JSON)
                    </div>
                    <pre className="rounded-md border border-[#2B2F38] bg-[#141518] p-4 font-mono text-xs text-[#E5E7EB] overflow-x-auto max-h-96 overflow-y-auto">
                      {JSON.stringify(result.structuredJson, null, 2)}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </section>

          {user && (
            <section className="rounded-lg border border-[#2B2F38] bg-[#1B1D22] p-5">
              <div className="flex items-center justify-between border-b border-[#262932] pb-3 mb-3">
                <h2 className="text-sm font-semibold text-[#F3F4F6] inline-flex items-center gap-2">
                  <Clock className="w-4 h-4 text-[#9CA3B2]" />
                  <span>Saved Document Analyses</span>
                </h2>
                <span className="text-xs font-mono text-[#6B7280]">
                  {history.length}
                </span>
              </div>

              {loadingHistory ? (
                <div className="text-xs text-[#9CA3B2] py-4">Loading history…</div>
              ) : history.length === 0 ? (
                <div className="text-xs text-[#6B7280] py-4">
                  Your analyzed documents will appear here automatically.
                </div>
              ) : (
                <ul className="divide-y divide-[#262932]">
                  {history.map((item, idx) => (
                    <li key={item.id ?? `${item.fileName}-${idx}`}>
                      <button
                        type="button"
                        onClick={() => setResult(item)}
                        className="w-full py-2.5 px-2 -mx-2 rounded flex items-center justify-between gap-3 text-left hover:bg-[#22252C] transition-colors"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <FileIcon fileName={item.fileName} />
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-[#F3F4F6] truncate">
                              {item.fileName}
                            </div>
                            <div className="text-[11px] text-[#9CA3B2] truncate">
                              {item.prompt}
                            </div>
                          </div>
                        </div>
                        <span className="text-[11px] font-mono text-[#6B7280] shrink-0">
                          {formatBytes(item.fileSizeBytes)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
