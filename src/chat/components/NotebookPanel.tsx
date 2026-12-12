import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../net/api";
import { errorOf } from "../i18nApp";
import { NOTE_RENEW_MS, NOTE_TOAST_MS, loadNotebook, openStored, releaseNoteLock, saveNote, takeNoteLock, type NoteLock, type NoteView } from "../notebook";
import { NOTE_PLAIN_MAX, notePlainSize } from "../crypto/notebook";
import { useChat, type Contact } from "../store";
import { useLang } from "../useChat";
import { ConfirmModal } from "./ui";

/**
 * The shared notebook of a 1:1 chat, in the contact's info panel: one text, 200 px high. Both people read it at any time; one at a time edits (the
 * server's edit lock). While the other person edits, this person still reads the text as it was last saved; when the other saves, the text changes by
 * itself and "the other person updated it" shows beside the title for a few seconds. Only the clients know the key: the server holds ciphertext.
 */
export function NotebookPanel({ contact }: { contact: Contact }) {
  const { a } = useLang();
  const n = a.notebook;
  const me = useChat((st) => st.me?.userId ?? "");
  const pushedLock = useChat((st) => st.noteLocks[contact.convId]);
  const event = useChat((st) => st.noteEvent);
  const [page, setPage] = useState<NoteView | null | undefined>(undefined); // undefined: not read yet; null: no text yet
  const [lock, setLock] = useState<NoteLock | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState(false);
  const [editing, setEditing] = useState<{ version: number; text: string } | null>(null);
  const [conflict, setConflict] = useState<{ version: number; ct: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const key = contact.key;
  const conv = contact.convId;
  const holding = useRef(false);
  const seenEvent = useRef(useChat.getState().noteEvent?.n ?? 0);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const reload = useCallback(async () => {
    if (!key) return;
    try {
      const r = await loadNotebook(key, conv);
      setPage(r.note);
      setLock(r.lock);
      setError(null);
    } catch (e) {
      setError(errorOf(a, e));
    }
  }, [key, conv, a]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (pushedLock !== undefined) setLock(pushedLock);
  }, [pushedLock]);

  // The other person saved: read the text again by itself, and say so for a few seconds.
  useEffect(() => {
    if (!event || event.conv !== conv || event.n === seenEvent.current) return;
    seenEvent.current = event.n;
    setToast(true);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(false), NOTE_TOAST_MS);
    if (!holding.current) void reload();
  }, [event, conv, reload]);

  // A lock of the other person that lapses sends nothing: look at the clock while one is shown.
  const otherHolds = !!lock && lock.holder !== me && lock.expiresAt > now;
  useEffect(() => {
    if (!lock || lock.holder === me) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [lock, me]);

  // While editing, renew the lock; if that fails, the turn is over (the text stays on screen).
  useEffect(() => {
    if (!editing) return;
    const t = setInterval(() => {
      takeNoteLock(conv).catch(() => {
        holding.current = false;
        setError(n.lostLock);
      });
    }, NOTE_RENEW_MS);
    return () => clearInterval(t);
  }, [editing !== null, conv, n]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving the panel gives the lock up (a page that is closed or loses its connection is covered by the server).
  useEffect(
    () => () => {
      clearTimeout(toastTimer.current);
      if (holding.current) {
        holding.current = false;
        void releaseNoteLock(conv);
      }
    },
    [conv],
  );

  const stopEdit = async () => {
    setEditing(null);
    setConflict(null);
    holding.current = false;
    await releaseNoteLock(conv);
    await reload();
  };

  const startEdit = async () => {
    if (busy || !key || otherHolds) return;
    setBusy(true);
    setError(null);
    try {
      await takeNoteLock(conv);
      holding.current = true;
      setEditing({ version: page?.version ?? 0, text: page?.plain?.text ?? "" });
    } catch (e) {
      setError(errorOf(a, e));
      if (e instanceof ApiError && e.code === "conflict" && e.extra.reason === "locked" && typeof e.extra.expiresAt === "number") {
        setLock({ holder: "other", expiresAt: e.extra.expiresAt });
      }
    } finally {
      setBusy(false);
    }
  };

  const size = editing ? notePlainSize("", editing.text) : 0;
  const tooBig = size > NOTE_PLAIN_MAX;

  const save = async (base?: number) => {
    if (!editing || !key || busy || tooBig) return;
    setBusy(true);
    setError(null);
    try {
      await takeNoteLock(conv); // renews (or, after a lapse, takes it again) before the write
      holding.current = true;
      await saveNote(key, conv, base ?? editing.version, { title: "", text: editing.text, editedAt: Date.now() });
      await stopEdit();
    } catch (e) {
      if (e instanceof ApiError && e.code === "conflict" && typeof e.extra.version === "number" && typeof e.extra.ct === "string") {
        setConflict({ version: e.extra.version, ct: e.extra.ct });
      } else {
        setError(errorOf(a, e));
      }
    } finally {
      setBusy(false);
    }
  };

  const keepMine = () => {
    if (!conflict) return;
    const base = conflict.version;
    setConflict(null);
    void save(base);
  };

  const takeTheirs = async () => {
    if (!conflict || !key) return;
    try {
      const p = await openStored(key, conv, conflict.version, conflict.ct);
      setEditing({ version: conflict.version, text: p.text });
    } catch (e) {
      setError(errorOf(a, e));
    }
    setConflict(null);
  };

  return (
    <section className="ch-note" aria-label={n.title}>
      <div className="ch-note-head">
        <span className="ch-label">{n.title}</span>
        {toast && (
          <span className="ch-note-toast" role="status">
            {n.otherUpdated}
          </span>
        )}
        {otherHolds && !editing && <span className="ch-label ch-note-busy">{n.otherEditing}</span>}
      </div>
      {error && <div className="ch-notice">{error}</div>}
      {editing ? (
        <>
          <textarea className="ch-input ch-note-box" value={editing.text} disabled={busy} data-autofocus aria-label={n.title} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
          <div className="ch-note-foot">
            <span className="ch-label" style={tooBig ? { color: "#d33" } : undefined}>
              {n.size(size, NOTE_PLAIN_MAX)}
            </span>
            <button type="button" className="ch-secondary" disabled={busy} onClick={() => void stopEdit()}>
              {n.cancel}
            </button>
            <button type="button" className="ch-primary" disabled={busy || tooBig} onClick={() => void save()}>
              {n.save}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="ch-input ch-note-box ch-note-read" aria-label={n.title}>
            {page === undefined ? n.loading : page === null || !page.plain?.text ? <span className="ch-label">{page?.plain === null ? n.unreadable : n.empty}</span> : page.plain.text}
          </div>
          <div className="ch-note-foot">
            <button type="button" className="ch-secondary" disabled={busy || otherHolds || !key || page === undefined} onClick={() => void startEdit()}>
              {n.edit}
            </button>
          </div>
        </>
      )}
      {conflict && (
        <ConfirmModal title={n.conflictTitle} confirmLabel={n.keepMine} cancelLabel={n.useTheirs} closeLabel={a.close} onConfirm={keepMine} onCancel={() => void takeTheirs()}>
          <p>{n.conflictBody}</p>
        </ConfirmModal>
      )}
    </section>
  );
}
