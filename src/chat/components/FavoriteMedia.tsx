import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Download, FileText, Pause, Play } from "lucide-react";
import { ApiError, favoriteFileBytes, favoriteFullImageUrl, favoriteImageUrl, playFavoriteVoice } from "../client";
import { formatBytes } from "../format";
import { errorOf } from "../i18nApp";
import { saveFile } from "../saveFile";
import type { Favorite } from "../store";
import { useLang } from "../useChat";
import { ImageViewer, useImageViewer } from "./ImageViewer";
import { formatDuration } from "../voice";
import { stopVoice, usePlayingVoice } from "../voicePlayer";

/**
 * The voice message, picture or file saved with a favourite (protocol 10a). It is downloaded and opened with the favourite's own key when it is
 * shown (a picture), played (a recording) or saved (a file); when it is gone for good it says the same as a destroyed text. A picture is shown as its small preview when it
 * has one, and a tap opens it full screen (the whole picture is downloaded then), like a picture in a chat.
 */
export function FavoriteMedia({ f }: { f: Favorite }) {
  const { a } = useLang();
  const playing = usePlayingVoice();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const { viewer, open, close } = useImageViewer();

  useEffect(() => {
    if (f.kind !== "image") return;
    let live = true;
    favoriteImageUrl(f)
      .then((u) => {
        if (!live) return;
        if (u) setUrl(u);
        else setGone(true);
      })
      .catch((e) => live && setError(e instanceof ApiError ? errorOf(a, e) : a.imageFailed));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.id, f.gen, f.kind]);

  if (gone) return <div className="ios-text ios-gone">{a.undecryptable}</div>;
  if (f.kind === "image") {
    return url ? (
      <>
        <button type="button" className="ios-fav-image-open" aria-label={a.imageOpen} onClick={() => open(url, f.w ?? 1, f.h ?? 1, f.t ? () => favoriteFullImageUrl(f) : undefined)}>
          <img className="ios-fav-image" src={url} alt={a.imageMessage} width={f.w} height={f.h} draggable={false} />
        </button>
        {viewer && createPortal(<ImageViewer url={viewer.url} w={viewer.w} h={viewer.h} onClose={close} />, document.body)}
      </>
    ) : error ? (
      <div className="ch-bad ch-hint" role="alert">
        {error}
      </div>
    ) : (
      <span className="ch-spinner" aria-hidden="true" />
    );
  }

  if (f.kind === "file") {
    const save = async () => {
      setError(null);
      setBusy(true);
      try {
        const bytes = await favoriteFileBytes(f);
        if (bytes) await saveFile(f.text ?? "file", bytes);
        else setGone(true);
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
          <span className="ch-file-name" title={f.text ?? ""}>
            {f.text}
          </span>
          <span className="ch-file-size">{formatBytes(f.size ?? 0)}</span>
        </span>
        <button type="button" className="ch-voice-btn" aria-label={a.fileDownload} aria-busy={busy} disabled={busy} onClick={() => void save()}>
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

  const key = `fav:${f.id}`;
  const on = playing === key;
  const toggle = async () => {
    if (on) return stopVoice();
    setError(null);
    setBusy(true);
    try {
      if (!(await playFavoriteVoice(f))) setGone(true);
    } catch (e) {
      setError(e instanceof ApiError ? errorOf(a, e) : a.voicePlayFailed);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ch-voice">
      <button type="button" className="ch-voice-btn" aria-label={on ? a.voicePause : a.voicePlay} aria-pressed={on} disabled={busy} onClick={() => void toggle()}>
        {on ? <Pause size={18} /> : <Play size={18} />}
      </button>
      <span className="ch-voice-label">{a.voiceMessage}</span>
      <span className="ch-voice-time">{formatDuration(f.ms ?? 0)}</span>
      {error && (
        <span className="ch-bad ch-hint" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
