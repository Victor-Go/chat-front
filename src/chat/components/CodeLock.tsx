import { useCallback, useEffect, useRef, useState } from "react";
import { Delete } from "lucide-react";
import { clientInfo } from "../clientInfo";
import { codeProblem, pairProblem } from "../codes";
import { DAYS, enroll, forget, prepare, signOut, unlock, type Days } from "../codeLock";
import type { Progress } from "../client";
import { errorOf } from "../i18nApp";
import { ApiError } from "../net/api";
import { patch } from "../store";
import { useLang } from "../useChat";
import { Secret } from "./Secret";
import { NO_AUTOFILL } from "./noAutofill";
import { Steps } from "./ui";

/** The keys of a code: on screen, and from a hardware keyboard. */
function Pad({ disabled, onKey: press }: { disabled: boolean; onKey: (key: string) => void }) {
  const { a } = useLang();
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
    <>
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
    </>
  );
}

/** Six dots and a keypad. `onFull` gets the code once, and the dots empty. */
function Keypad({ disabled, onFull, onTyping }: { disabled: boolean; onFull: (code: string) => void; onTyping?: () => void }) {
  const [value, setValue] = useState("");
  const typed = useRef("");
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
  return (
    <div className="ch-keypad">
      <div className="ch-keypad-dots" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <span key={i} className={i < value.length ? "on" : undefined} />
        ))}
      </div>
      <Pad disabled={disabled} onKey={press} />
    </div>
  );
}

const SLOTS = ["code", "again", "duress", "duressAgain"] as const;
type Slot = (typeof SLOTS)[number];

/**
 * Choosing the two codes and the term, on one page like the phone app's. Right after a password sign-in the sign-in's ticket is enough;
 * later, or when the ticket has run out, the password is asked for before the codes are saved.
 */
export function CodeSetup({ onDone, embedded = false }: { onDone: () => void; embedded?: boolean }) {
  const { m, a } = useLang();
  const t = a.code;
  const f = t.form;
  const [values, setValues] = useState<Record<Slot, string>>({ code: "", again: "", duress: "", duressAgain: "" });
  const typed = useRef(values);
  const [active, setActive] = useState<Slot | null>("code");
  const [days, setDays] = useState<Days>(7);
  // Not null: the password is asked for; what was chosen on the page stays.
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);

  const press = useCallback(
    (key: string) => {
      if (!active || busy) return;
      const value = typed.current[active];
      if (key !== "Backspace" && value.length >= 6) return;
      const next = key === "Backspace" ? value.slice(0, -1) : value + key;
      typed.current = { ...typed.current, [active]: next };
      setValues(typed.current);
      // A full field hands over to the next one; after the last the keypad goes.
      if (key !== "Backspace" && next.length === 6) setActive(SLOTS[SLOTS.indexOf(active) + 1] ?? null);
    },
    [active, busy],
  );

  const save = async () => {
    if (busy || password === "") return;
    const { code, again, duress, duressAgain } = typed.current;
    const problem = codeProblem(code);
    if (problem) return setError(t.problem[problem]);
    if (code !== again) return setError(t.mismatch);
    if (duress) {
      const own = codeProblem(duress) ?? pairProblem(code, duress);
      if (own) return setError(t.problem[own]);
      if (duress !== duressAgain) return setError(t.mismatch);
    }
    setActive(null);
    setBusy(true);
    setError(null);
    try {
      await enroll(code, duress || null, days, password ?? undefined, setProgress);
      onDone();
    } catch (e) {
      // The ticket of the sign-in lasts ten minutes. Without one it is the password, with no word about it.
      if (password === null && e instanceof ApiError && e.code === "pow_invalid") setPassword("");
      else {
        setError(errorOf(a, e));
        if (password !== null) setPassword("");
      }
      setBusy(false);
      setProgress(null);
    }
  };

  const field = (slot: Slot, label: string) => (
    <div className="ch-code-field">
      <span>{label}</span>
      <button type="button" data-slot={slot} aria-label={label} aria-pressed={active === slot} disabled={busy} onMouseDown={(e) => e.preventDefault()} onClick={() => setActive(slot)}>
        {Array.from(values[slot], (_, i) => (
          <i key={i} aria-hidden="true" />
        ))}
      </button>
    </div>
  );

  const body = (
    <section className="ch-card ch-keypad-card ch-code-form" aria-labelledby="ch-keypad-title">
      <h1 id="ch-keypad-title" className="ch-keypad-title">
        {password !== null ? t.password : f.title}
      </h1>
      {error && (
        <div className="ch-notice" role="alert">
          {error}
        </div>
      )}
      {password !== null ? (
        <div className="ch-form">
          <Secret label={m.password} value={password} onChange={setPassword} showLabel={m.show} hideLabel={m.hide} countLabel={m.chars} onEnter={() => void save()} />
          <Steps progress={progress} m={m} />
          <button type="button" className="ch-primary" disabled={busy || !password} onClick={() => void save()}>
            {busy ? a.working : f.next}
          </button>
        </div>
      ) : (
        <div className="ch-form">
          <p className="ch-code-hint">{f.hint}</p>
          {field("code", f.code)}
          {field("again", f.again)}
          {field("duress", f.duress)}
          <p className="ch-code-hint">{f.duressHint}</p>
          {values.duress && field("duressAgain", f.duressAgain)}
          {/* The term is chosen once, after the password sign-in: setting the codes again does not renew it. */}
          {!embedded && <>
          <span className="ch-code-section">{f.days}</span>
          <div className="ch-keypad-days" role="radiogroup" aria-label={f.days}>
            {DAYS.map((d) => (
              <button key={d} type="button" role="radio" aria-checked={days === d} className="ch-tab" disabled={busy} onClick={() => setDays(d)}>
                {t.days(d)}
              </button>
            ))}
          </div>
          <p className="ch-code-hint">{f.daysHint}</p>
          </>}
          <Steps progress={progress} m={m} />
          <button type="button" className="ch-primary" disabled={busy} onClick={() => void save()}>
            {busy ? a.working : f.save}
          </button>
        </div>
      )}
      {!busy && (
        <button type="button" className="ch-link ch-keypad-link" onClick={embedded ? onDone : () => void signOut()}>
          {embedded ? t.back : a.logout}
        </button>
      )}
      {password === null && active && (
        <div className="ch-code-pad">
          <button type="button" className="ch-link" onClick={() => setActive(null)}>
            {f.hide}
          </button>
          <Pad disabled={busy} onKey={press} />
        </div>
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
