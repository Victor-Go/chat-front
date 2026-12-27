import { useState } from "react";
import { Download, FileText } from "lucide-react";
import { ApiError, fileBytes } from "../client";
import { formatBytes } from "../format";
import { errorOf } from "../i18nApp";
import { saveFile } from "../saveFile";
import type { Msg } from "../store";
import { useLang } from "../useChat";

/** A sent file: its name and size, and a button that downloads, opens the sealed bytes and saves them. Nothing is fetched before the tap. */
export function FileBubble({ conv, m, disabled }: { conv: string; m: Msg; disabled?: boolean }) {
  const { a } = useLang();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (m.payload?.k !== "file") return null;
  const { id, name, size } = m.payload.file;

  const save = async () => {
    if (disabled) return;
    setError(null);
    setBusy(true);
    try {
      const bytes = await fileBytes(conv, m);
      if (bytes) await saveFile(name, bytes);
    } catch (e) {
      setError(e instanceof ApiError ? errorOf(a, e) : a.fileFailed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ch-file">
      <FileText size={28} className="ch-file-icon" aria-hidden="true" />
      <span className="ch-file-text">
        <span className="ch-file-name" title={name}>
          {name}
        </span>
        <span className="ch-file-size">{formatBytes(size)}</span>
      </span>
      <button type="button" className="ch-voice-btn" aria-label={a.fileDownload} aria-busy={busy} disabled={busy || id === ""} onClick={() => void save()}>
        {busy ? <span className="ch-spinner ch-spinner-sm" aria-hidden="true" /> : <Download size={18} />}
      </button>
      {error && (
        <span className="ch-bad ch-hint" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
