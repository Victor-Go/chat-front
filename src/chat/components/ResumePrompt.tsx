import { useState } from "react";
import { keepOverReload } from "../client";
import { patch, useChat } from "../store";
import { useLang } from "../useChat";
import { Modal } from "./ui";

/** Asked after every sign-in (after the one-time notice of a new account): should a reload keep this sign-in? */
export function ResumePrompt() {
  const { a } = useLang();
  const open = useChat((s) => s.askResume && !s.welcome);
  const minutes = useChat((s) => s.idleMinutes);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!open) return null;
  const close = () => {
    setFailed(false);
    patch({ askResume: false });
  };
  const keep = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await keepOverReload();
      close();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={a.resumeTitle} onClose={close} closeLabel={a.close}>
      <p>{a.resumeBody(minutes)}</p>
      <p className="ch-hint">{a.resumeShared}</p>
      {failed && (
        <div className="ch-notice" role="alert">
          {a.resumeFailed}
        </div>
      )}
      <button type="button" className="ch-primary ch-primary-red" disabled={busy} onClick={() => void keep()}>
        {a.resumeYes}
      </button>
      <button type="button" className="ch-primary" onClick={close}>
        {a.resumeNo}
      </button>
    </Modal>
  );
}
