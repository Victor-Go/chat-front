import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Delete } from "lucide-react";
import { clientInfo } from "../clientInfo";
import { codeProblem, pairProblem } from "../codes";
import { DAYS, enroll, prepare, signOut, unlock, giveUp, useCodeLock, type Days } from "../codeLock";
import type { Progress } from "../client";
import { onEnter } from "../keys";
import { errorOf } from "../i18nApp";
import { ApiError } from "../net/api";
import { IDLE_CHOICES, patch } from "../store";
import { useLang } from "../useChat";
import { Secret } from "./Secret";
import { NO_AUTOFILL } from "./noAutofill";
import { ConfirmModal, Steps } from "./ui";

/** Six circles, filled from the left as digits are typed. */
function Dots({ count }: { count: number }) {
  return (
    <span className="ch-code-dots" aria-hidden="true">
      {Array.from({ length: 6 }, (_, i) => (
        <i key={i} className={i < count ? "on" : undefined} />
      ))}
    </span>
  );
}

/** One code: a password field that takes six digits from the device's own keyboard. The field itself is invisible, the six circles show it. */
function CodeField({ label, value, onChange, disabled, autoFocus, enter }: { label: string; value: string; onChange: (v: string) => void; disabled: boolean; autoFocus?: boolean; enter: () => void }) {
  return (
    <label className="ch-code-field">
      <span>{label}</span>
      <span className="ch-code-box">
        <input {...NO_AUTOFILL} type="password" inputMode="numeric" value={value} disabled={disabled} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))} onKeyDown={onEnter(enter)} />
        <Dots count={value.length} />
      </span>
    </label>
  );
}

/** The keypad of the locked page, as in the app. Digits also come from a hardware keyboard. `onFull` gets the code once, and the circles empty. */
function Keypad({ busy, paused, onFull, onTyping }: { busy: boolean; paused: boolean; onFull: (code: string) => void; onTyping: () => void }) {
  const { a } = useLang();
  const t = a.code;
  const [value, setValue] = useState("");
  const typed = useRef("");
  const off = busy || paused;
  // What the keyboard types into. Keys that go to the page itself are taken by browser extensions (digits are commands in some) and by
  // input methods; in a password field neither happens. It shows nothing and opens no on-screen keyboard.
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (paused) return;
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
  }, [paused]);
  const press = useCallback(
    (key: string) => {
      if (off) return;
      onTyping();
      typed.current = key === "Backspace" ? typed.current.slice(0, -1) : (typed.current + key).slice(0, 6);
      if (typed.current.length === 6) {
        const code = typed.current;
        typed.current = "";
        onFull(code);
      }
      setValue(typed.current);
    },
    [off, onFull, onTyping],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      // With an input method switched on the key may arrive as "Process"; which key it was is still in `code`.
      const key = e.key === "Process" || e.key === "Unidentified" ? (/^(?:Digit|Numpad)([0-9])$/.exec(e.code)?.[1] ?? (e.code === "Backspace" ? "Backspace" : "")) : e.key;
      if (off || (!/^[0-9]$/.test(key) && key !== "Backspace")) return;
      e.preventDefault();
      press(key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [off, press]);
  return (
    <div className="ch-keypad">
      <input
        ref={field}
        {...NO_AUTOFILL}
        className="ch-keypad-field"
        type="password"
        inputMode="none"
        aria-label={t.title}
        value=""
        onChange={(e) => {
          // Digits that arrived with no key event of their own.
          for (const d of e.target.value.replace(/[^0-9]/g, "")) press(d);
        }}
      />
      <Dots count={busy ? 6 : value.length} />
      <div className="ch-keypad-keys">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "Backspace"].map((k) =>
          k === "" ? (
            <span key="gap" />
          ) : (
            <button key={k} type="button" disabled={busy} aria-label={k === "Backspace" ? t.erase : k} onMouseDown={(e) => e.preventDefault() /* a clicked key keeps no focus, or Enter and Space would press it again */} onClick={() => press(k)}>
              {k === "Backspace" ? <Delete size={28} aria-hidden="true" /> : k}
            </button>
          ),
        )}
      </div>
    </div>
  );
}

type Slot = "code" | "again" | "duress" | "duressAgain";
type Codes = Record<Slot, string>;
const NO_CODES: Codes = { code: "", again: "", duress: "", duressAgain: "" };

type Texts = ReturnType<typeof useLang>["a"]["code"];
function problemOf({ code, again, duress, duressAgain }: Codes, t: Texts): string | null {
  const own = codeProblem(code);
  if (own) return t.problem[own];
  if (code !== again) return t.mismatch;
  if (!duress) return null;
  const second = codeProblem(duress) ?? pairProblem(code, duress);
  if (second) return t.problem[second];
  return duress !== duressAgain ? t.mismatch : null;
}

/** The fields of the two codes. `note` stands right under the duress code. */
function CodeFields({ values, set, disabled, enter, note }: { values: Codes; set: (v: Codes) => void; disabled: boolean; enter: () => void; note?: ReactNode }) {
  const f = useLang().a.code.form;
  const field = (slot: Slot, label: string) => <CodeField label={label} value={values[slot]} disabled={disabled} autoFocus={slot === "code"} onChange={(v) => set({ ...values, [slot]: v })} enter={enter} />;
  return (
    <>
      {field("code", f.code)}
      {field("again", f.again)}
      {field("duress", f.duress)}
      {note}
      <p className="ch-code-hint">{f.duressHint}</p>
      {values.duress && field("duressAgain", f.duressAgain)}
    </>
  );
}

/**
 * Right after a password sign-in, two pages: the codes, which can be skipped, then how long (the term of the kept sign-in, or the idle time of
 * a one-time one). The sign-in's ticket is enough; when it has run out, the password is asked for before the codes are saved.
 */
export function CodeSetup({ onDone }: { onDone: () => void }) {
  const { m, a } = useLang();
  const t = a.code;
  const f = t.form;
  const [values, setValues] = useState(NO_CODES);
  const [page, setPage] = useState<"codes" | "days" | "idle">("codes");
  const [days, setDays] = useState<Days>(7);
  const [minutes, setMinutes] = useState<number>(IDLE_CHOICES[0]);
  // Not null: the password is asked for; what was chosen on the pages stays.
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);

  const save = async () => {
    if (busy || password === "") return;
    const wrong = problemOf(values, t);
    if (wrong) return setError(wrong);
    setBusy(true);
    setError(null);
    try {
      await enroll(values.code, values.duress || null, days, password === null ? undefined : { password }, setProgress);
      onDone();
    } catch (e) {
      // The ticket of the sign-in lasts ten minutes. Without one it is the password, with no word about it.
      if (password === null && e instanceof ApiError && e.code === "pow_invalid") setPassword("");
      else {
        setError(password !== null && e instanceof ApiError && e.code === "unauthorized" ? a.wrongPassword : errorOf(a, e));
        if (password !== null) setPassword("");
      }
      setBusy(false);
      setProgress(null);
    }
  };

  const next = () => {
    const wrong = problemOf(values, t);
    setError(wrong);
    if (!wrong) setPage("days");
  };
  const skip = () => {
    setValues(NO_CODES);
    setError(null);
    setPage("idle");
  };
  const oneTime = () => {
    patch({ idleMinutes: minutes });
    onDone();
  };
  const back = () => {
    setError(null);
    setPassword(null);
    setPage("codes");
  };

  const choices = <T extends number>(label: string, all: readonly T[], value: number, set: (v: T) => void, text: (v: T) => string) => (
    <div className="ch-keypad-days" role="radiogroup" aria-label={label}>
      {all.map((d) => (
        <button key={d} type="button" role="radio" aria-checked={value === d} className="ch-tab" disabled={busy} onClick={() => set(d)}>
          {text(d)}
        </button>
      ))}
    </div>
  );
  const primary = (label: string, run: () => void, off = false) => (
    <button type="button" className="ch-primary" disabled={busy || off} onClick={run}>
      {busy ? a.working : label}
    </button>
  );

  return (
    <main className="ch-page">
      <section className="ch-card ch-keypad-card ch-code-form" aria-labelledby="ch-keypad-title">
        <h1 id="ch-keypad-title" className="ch-keypad-title">
          {password !== null ? t.password : page === "days" ? f.days : page === "idle" ? f.idle : f.title}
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
            {primary(f.next, () => void save(), !password)}
          </div>
        ) : page === "days" ? (
          <div className="ch-form">
            {choices(f.days, DAYS, days, setDays, t.days)}
            <p className="ch-code-hint">{f.daysHint}</p>
            <Steps progress={progress} m={m} />
            {primary(f.done, () => void save())}
          </div>
        ) : page === "idle" ? (
          <div className="ch-form">
            {choices(f.idle, IDLE_CHOICES, minutes, setMinutes, f.minutes)}
            <p className="ch-code-hint">{f.idleHint}</p>
            {primary(f.done, oneTime)}
          </div>
        ) : (
          <div className="ch-form">
            <p className="ch-code-hint">{f.hint}</p>
            <CodeFields values={values} set={setValues} disabled={busy} enter={next} />
            {primary(f.next, next)}
            <button type="button" className="ch-secondary" onClick={skip}>
              {f.skip}
            </button>
          </div>
        )}
        {!busy && page !== "codes" && (
          <button type="button" className="ch-link ch-keypad-link" onClick={back}>
            {t.back}
          </button>
        )}
        {!busy && (
          <button type="button" className="ch-link ch-keypad-link" onClick={() => void signOut()}>
            {a.logout}
          </button>
        )}
      </section>
    </main>
  );
}

/**
 * Setting the codes again, from the settings: one page, the account password above the two codes, and one save. The password is checked by
 * the request that stores the codes. The unlock code is not asked for and no term is chosen. Nothing on the page depends on whether there is
 * a duress code now.
 */
export function CodeReset({ onDone }: { onDone: () => void }) {
  const { m, a } = useLang();
  const t = a.code;
  const f = t.form;
  const [values, setValues] = useState(NO_CODES);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);

  const save = async () => {
    if (busy || !password) return;
    const wrong = problemOf(values, t);
    if (wrong) return setError(wrong);
    setBusy(true);
    setError(null);
    try {
      // The term in the request is not used: the server keeps the one the sign-in has.
      await enroll(values.code, values.duress || null, DAYS[0], { password }, setProgress);
      onDone();
    } catch (e) {
      setError(e instanceof ApiError && e.code === "unauthorized" ? a.wrongPassword : errorOf(a, e));
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <section className="ch-card ch-keypad-card ch-code-form" aria-label={t.change}>
      <div className="ch-form">
        <Secret label={a.accountPassword} value={password} onChange={setPassword} showLabel={m.show} hideLabel={m.hide} countLabel={m.chars} onEnter={() => void save()} />
        <CodeFields values={values} set={setValues} disabled={busy} enter={() => void save()} note={<p className="ch-code-hint">{f.duressClears}</p>} />
        {error && (
          <div className="ch-notice" role="alert">
            {error}
          </div>
        )}
        <Steps progress={progress} m={m} />
        <button type="button" className="ch-primary" disabled={busy || !password} onClick={() => void save()}>
          {busy ? a.working : f.save}
        </button>
      </div>
    </section>
  );
}

export function CodeUnlock() {
  const { a, lang } = useLang();
  const [asking, setAsking] = useState(false);
  const t = a.code;
  const expiresAt = useCodeLock((s) => s.expiresAt);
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
      <section className="ch-card ch-keypad-card ch-code-form" aria-labelledby="ch-keypad-title">
        <h1 id="ch-keypad-title" className="ch-keypad-title">
          {busy ? t.checking : t.enter}
        </h1>
        {error && (
          <div className="ch-notice" role="alert">
            {error}
          </div>
        )}
        <Keypad busy={busy} paused={asking} onFull={onFull} onTyping={prepare} />
        {retry && (
          <button type="button" className="ch-secondary" onClick={() => void send(null)}>
            {t.retry}
          </button>
        )}
        {expiresAt > 0 && <p className="ch-code-hint ch-keypad-term">{t.termUntil(new Date(expiresAt).toLocaleString(lang === "zh" ? "zh-CN" : "en", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }))}</p>}
        <button type="button" className="ch-link ch-keypad-link" disabled={busy} onClick={() => setAsking(true)}>
          {t.usePassword}
        </button>
        {asking && (
          <ConfirmModal title={t.usePassword} confirmLabel={t.usePassword} cancelLabel={a.cancel} closeLabel={a.close} danger onConfirm={() => void giveUp()} onCancel={() => setAsking(false)}>
            <p>{t.usePasswordConfirm}</p>
          </ConfirmModal>
        )}
      </section>
    </main>
  );
}
