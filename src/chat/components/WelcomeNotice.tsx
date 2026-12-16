import { useCodeLock } from "../codeLock";
import { LOCK_MINUTES, useChat } from "../store";
import { useLang } from "../useChat";
import { Modal } from "./ui";

/** Shown once, right after an account is created (not at every sign-in): how this page treats what the person types and reads. */
export function WelcomeNotice() {
  const { a } = useLang();
  const open = useChat((s) => s.welcome);
  const chosen = useChat((s) => s.idleMinutes);
  const kept = useCodeLock((s) => s.registered);
  if (!open) return null;
  const close = () => useChat.setState({ welcome: false });
  return (
    <Modal title={a.welcomeTitle} onClose={close} closeLabel={a.close}>
      <ul className="ch-notes">
        <li>{kept ? a.welcomeKept : a.welcomeOnce}</li>
        <li>{kept ? a.welcomeLock(LOCK_MINUTES) : a.welcomeIdle(chosen)}</li>
        <li>{a.welcomeIme}</li>
      </ul>
      <button type="button" className="ch-primary" onClick={close}>
        {a.welcomeOk}
      </button>
    </Modal>
  );
}
