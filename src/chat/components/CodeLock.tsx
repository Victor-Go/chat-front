import { useCallback, useState, type ReactNode } from "react";
import { clientInfo } from "../clientInfo";
import { codeProblem, pairProblem } from "../codes";
import { DAYS, enroll, prepare, signOut, unlock, giveUp, type Days } from "../codeLock";
import { proveForDevice, type Progress } from "../client";
import { onEnter } from "../keys";
import { errorOf } from "../i18nApp";
import { ApiError } from "../net/api";
import { IDLE_CHOICES, patch } from "../store";
import { useLang } from "../useChat";
import { Secret } from "./Secret";
import { NO_AUTOFILL } from "./noAutofill";
import { ConfirmModal, Steps } from "./ui";

/** One code: an ordinary password field that takes six digits, typed with the device's own keyboard. */
function CodeField({ label, value, onChange, disabled, autoFocus, enter }: { label: string; value: string; onChange: (v: string) => void; disabled: boolean; autoFocus?: boolean; enter?: () => void }) {
  return (
    <label className="ch-code-field">
      <span>{label}</span>
      <input {...NO_AUTOFILL} type="password" inputMode="numeric" value={value} disabled={disabled} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))} onKeyDown={onEnter(enter)} />
    </label>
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
        setError(errorOf(a, e));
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
 * Setting the codes again, from the settings. The server checks the account password first, always (the sign-in's ticket does not do here);
 * the fields come after that and are saved with the proof it gave. No term is chosen: this does not renew the sign-in. Nothing on the page
 * depends on whether there is a duress code now.
 */
export function CodeReset({ onDone }: { onDone: () => void }) {
  const { m, a } = useLang();
  const t = a.code;
  const f = t.form;
  const [values, setValues] = useState(NO_CODES);
  const [password, setPassword] = useState("");
  const [proof, setProof] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);

  const check = async () => {
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    try {
      setProof(await proveForDevice(password, setProgress));
      setPassword("");
    } catch (e) {
      setError(e instanceof ApiError && e.code === "unauthorized" ? a.wrongPassword : errorOf(a, e));
    }
    setBusy(false);
    setProgress(null);
  };

  const save = async () => {
    if (busy || proof === null) return;
    const wrong = problemOf(values, t);
    if (wrong) return setError(wrong);
    setBusy(true);
    setError(null);
    try {
      // The term in the request is not used: the server keeps the one the sign-in has.
      await enroll(values.code, values.duress || null, DAYS[0], { proof });
      onDone();
    } catch (e) {
      // Two minutes have passed, or a try that got no answer has spent the proof. What was typed stays.
      if (e instanceof ApiError && e.code === "pow_invalid") {
        setProof(null);
        setError(t.proofExpired);
      } else setError(errorOf(a, e));
      setBusy(false);
    }
  };

  return (
    <section className="ch-card ch-keypad-card ch-code-form" aria-label={t.change}>
      {error && (
        <div className="ch-notice" role="alert">
          {error}
        </div>
      )}
      {proof === null ? (
        <div className="ch-form">
          <Secret label={t.password} value={password} onChange={setPassword} showLabel={m.show} hideLabel={m.hide} countLabel={m.chars} onEnter={() => void check()} />
          <Steps progress={progress} m={m} />
          <button type="button" className="ch-primary" disabled={busy || !password} onClick={() => void check()}>
            {busy ? a.working : f.next}
          </button>
        </div>
      ) : (
        <div className="ch-form">
          <CodeFields values={values} set={setValues} disabled={busy} enter={() => void save()} note={<p className="ch-code-hint">{f.duressClears}</p>} />
          <button type="button" className="ch-primary" disabled={busy} onClick={() => void save()}>
            {busy ? a.working : f.save}
          </button>
        </div>
      )}
      {!busy && (
        <button type="button" className="ch-link ch-keypad-link" onClick={onDone}>
          {t.back}
        </button>
      )}
    </section>
  );
}

/** The locked page: the code opens it again, or the person signs in with the password. */
export function CodeUnlock() {
  const { a } = useLang();
  const [asking, setAsking] = useState(false);
  const t = a.code;
  const [value, setValue] = useState("");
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
  const type = (next: string) => {
    prepare();
    if (next.length < 6) return setValue(next);
    setValue("");
    void send(next);
  };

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
        {/* Drawn anew after a try, so the field has the focus again. */}
        {!busy && <CodeField label={a.code.title} value={value} disabled={false} autoFocus onChange={type} />}
        {retry && (
          <button type="button" className="ch-secondary" onClick={() => void send(null)}>
            {t.retry}
          </button>
        )}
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
