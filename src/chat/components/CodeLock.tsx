import { useCallback, useEffect, useRef, useState } from "react";
import { Delete } from "lucide-react";
import { clientInfo } from "../clientInfo";
import { codeProblem, pairProblem } from "../codes";
import { DAYS, enroll, forget, prepare, unlock, type Days } from "../codeLock";
import { enrollTicket, type Progress } from "../client";
import { errorOf } from "../i18nApp";
import { ApiError } from "../net/api";
import { patch } from "../store";
import { useLang } from "../useChat";
import { Secret } from "./Secret";
import { NO_AUTOFILL } from "./noAutofill";
import { Steps } from "./ui";

/** Six dots and a keypad. Digits also come from a hardware keyboard. `onFull` gets the code once, and the field empties. */
function Keypad({ disabled, onFull, onTyping }: { disabled: boolean; onFull: (code: string) => void; onTyping?: () => void }) {
  const { a } = useLang();
  const [value, setValue] = useState("");
  const typed = useRef("");
  // What the keyboard types into. Keys that go to the page itself are taken by browser extensions (digits are commands in some) and by
  // input methods; in a password field neither happens. It shows nothing and opens no on-screen keyboard.
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const take = () => {
      const at = document.activeElement;
      if (!at || at === document.body) field.current?.focus({ preventScroll: true });
    };
    const later = () => window.setTimeout(take);
    take();
    window.addEventListener("focus", take);
    document.addEventListener("focusout", later);
    document.addEventListener("pointerup", later);
    return () => {
      window.removeEventListener("focus", take);
      document.removeEventListener("focusout", later);
      document.removeEventListener("pointerup", later);
    };
  }, []);
  const press = useCallback(
    (key: string) => {
      if (disabled) return;
      onTyping?.();
      typed.current = key === "Backspace" ? typed.current.slice(0, -1) : (typed.current + key).slice(0, 6);
      if (typed.current.length === 6) {
        const code = typed.current;
        typed.current = "";
        onFull(code);
      }
      setValue(typed.current);
    },
    [disabled, onFull, onTyping],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      // With an input method switched on the key may arrive as "Process"; which key it was is still in `code`.
      const key = e.key === "Process" || e.key === "Unidentified" ? (/^(?:Digit|Numpad)([0-9])$/.exec(e.code)?.[1] ?? (e.code === "Backspace" ? "Backspace" : "")) : e.key;
      if (!/^[0-9]$/.test(key) && key !== "Backspace") return;
      e.preventDefault();
      press(key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [press]);
  return (
    <div className="ch-keypad">
      <input
        ref={field}
        {...NO_AUTOFILL}
        className="ch-keypad-field"
        type="password"
        inputMode="none"
        aria-label={a.code.enter}
        value=""
        onChange={(e) => {
          // Digits that arrived with no key event of their own.
          for (const d of e.target.value.replace(/[^0-9]/g, "")) press(d);
        }}
      />
      <div className="ch-keypad-dots" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} className={i < value.length ? "on" : undefined} />
        ))}
      </div>
      <div className="ch-keypad-keys">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "Backspace"].map((k) =>
          k === "" ? (
            <span key="gap" />
          ) : (
            <button key={k} type="button" disabled={disabled} aria-label={k === "Backspace" ? a.code.erase : k} onMouseDown={(e) => e.preventDefault() /* a clicked key keeps no focus, or Enter and Space would press it again */} onClick={() => press(k)}>
              {k === "Backspace" ? <Delete size={24} aria-hidden="true" /> : k}
            </button>
          ),
        )}
      </div>
    </div>
  );
}

type Step = "password" | "code" | "again" | "duress" | "duressAgain" | "term";

/** Choosing the two codes and the term. Right after a password sign-in the sign-in's ticket is enough; later the password is asked for. */
export function CodeSetup({ onDone, embedded = false }: { onDone: () => void; embedded?: boolean }) {
  const { m, a } = useLang();
  const t = a.code;
  const [step, setStep] = useState<Step>(() => (enrollTicket() ? "code" : "password"));
  const [password, setPassword] = useState("");
  const [useTicket, setUseTicket] = useState(() => enrollTicket() !== null);
  const [code, setCode] = useState("");
  const [duress, setDuress] = useState<string | null>(null);
  const [days, setDays] = useState<Days>(7);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const first = useRef("");

  const onFull = useCallback(
    (entry: string) => {
      setError(null);
      if (step === "code") {
        const p = codeProblem(entry);
        if (p) return setError(t.problem[p]);
        first.current = entry;
        setStep("again");
      } else if (step === "again") {
        if (entry !== first.current) {
          setStep("code");
          return setError(t.mismatch);
        }
        setCode(entry);
        setStep("duress");
      } else if (step === "duress") {
        const p = codeProblem(entry) ?? pairProblem(code, entry);
        if (p) return setError(t.problem[p]);
        first.current = entry;
        setStep("duressAgain");
      } else if (step === "duressAgain") {
        if (entry !== first.current) {
          setStep("duress");
          return setError(t.mismatch);
        }
        setDuress(entry);
        setStep("term");
      }
    },
    [step, code, t],
  );

  const finish = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await enroll(code, duress, days, useTicket ? undefined : password, setProgress);
      onDone();
    } catch (e) {
      // A ticket that has run out is replaced by the password, without a word; a wrong password is asked for again, with the reason.
      const ranOut = useTicket && e instanceof ApiError && e.code === "pow_invalid";
      if (ranOut) setUseTicket(false);
      else setError(errorOf(a, e));
      if (ranOut || !useTicket) {
        setPassword("");
        setStep("password");
      }
      setBusy(false);
      setProgress(null);
    }
  };
  const next = () => {
    if (password === "") return;
    setError(null);
    // Back from the last step for the password: the codes are chosen already.
    setStep(code ? "term" : "code");
  };

  const title = { password: t.password, code: t.choose, again: t.again, duress: t.chooseDuress, duressAgain: t.again, term: t.term }[step];
  const body = (
    <section className="ch-card ch-keypad-card" aria-labelledby="ch-keypad-title">
      <h1 id="ch-keypad-title" className="ch-keypad-title">
        {title}
      </h1>
      {error && (
        <div className="ch-notice" role="alert">
          {error}
        </div>
      )}
      {step === "password" ? (
        <div className="ch-form">
          <Secret label={m.password} value={password} onChange={setPassword} showLabel={m.show} hideLabel={m.hide} countLabel={m.chars} onEnter={next} />
          <button type="button" className="ch-primary" onClick={next}>
            {t.next}
          </button>
        </div>
      ) : step === "term" ? (
        <div className="ch-form">
          <div className="ch-keypad-days" role="radiogroup" aria-label={t.term}>
            {DAYS.map((d) => (
              <button key={d} type="button" role="radio" aria-checked={days === d} className="ch-tab" disabled={busy} onClick={() => setDays(d)}>
                {t.days(d)}
              </button>
            ))}
          </div>
          <Steps progress={progress} m={m} />
          <button type="button" className="ch-primary" disabled={busy} onClick={() => void finish()}>
            {busy ? a.working : t.done}
          </button>
        </div>
      ) : (
        <Keypad key={step} disabled={false} onFull={onFull} />
      )}
      {step === "duress" && (
        <button
          type="button"
          className="ch-link ch-keypad-link"
          onClick={() => {
            setDuress(null);
            setError(null);
            setStep("term");
          }}
        >
          {t.noDuress}
        </button>
      )}
      {!busy && (
        <button type="button" className="ch-link ch-keypad-link" onClick={onDone}>
          {embedded ? t.back : t.skip}
        </button>
      )}
    </section>
  );
  return embedded ? body : <main className="ch-page">{body}</main>;
}

/** The locked page: the code opens it again, or the person signs in with the password. */
export function CodeUnlock() {
  const { a } = useLang();
  const t = a.code;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(false);

  const send = useCallback(
    async (code: string | null) => {
      setBusy(true);
      setError(null);
      setRetry(false);
      const r = await unlock(code, clientInfo());
      if (r.kind === "ok") return;
      if (r.kind === "gone") {
        // The duress code is answered like a forced sign-out.
        patch({ notice: { attempts: t.attempts, expired: t.expired, ended: t.ended, duress: a.lockedKicked }[r.reason] });
        return;
      }
      if (r.kind === "wrong") setError(t.wrong(r.attemptsLeft));
      else {
        setError(errorOf(a, r.error));
        setRetry(true);
      }
      setBusy(false);
    },
    [a, t],
  );
  const onFull = useCallback((code: string) => void send(code), [send]);

  return (
    <main className="ch-page">
      <section className="ch-card ch-keypad-card" aria-labelledby="ch-keypad-title">
        <h1 id="ch-keypad-title" className="ch-keypad-title">
          {busy ? t.checking : t.enter}
        </h1>
        {error && (
          <div className="ch-notice" role="alert">
            {error}
          </div>
        )}
        <Keypad disabled={busy} onFull={onFull} onTyping={prepare} />
        {retry && (
          <button type="button" className="ch-secondary" onClick={() => void send(null)}>
            {t.retry}
          </button>
        )}
        <button type="button" className="ch-link ch-keypad-link" disabled={busy} onClick={forget}>
          {t.usePassword}
        </button>
      </section>
    </main>
  );
}
