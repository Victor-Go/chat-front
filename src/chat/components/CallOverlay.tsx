import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Lock, Mic, MicOff, Phone, PhoneOff, UserPlus, Volume2 } from "lucide-react";
import { LOUD_DEFAULT, LOUD_MAX, LOUD_MIN, PHONE_WIDTH, boostVoice, canBoost, canChooseOutput, keepScreenAwake, listOutputs, onOutputsChange, sendOutputTo, type Output } from "../callDevice";
import { addToCall, answerCall, declineCall, endCallForAll, hangUpCall, removeFromCall, setCallMuted } from "../client";
import { CALL_MAX_PEOPLE, contactLabel, nameText, useChat, type CallMember, type Contact } from "../store";
import { useLang } from "../useChat";
import { HoldToUnlock } from "./HoldToUnlock";
import { Avatar, Marquee, TitleBadge } from "./ui";

/** mm:ss since the audio came up. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const sec = Math.max(0, Math.floor((now - since) / 1000));
  return <>{`${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`}</>;
}

/** How somebody is named on the call screen: the private nickname alone when there is one, else the name (never both). */
const callName = (c: Contact): string => c.nick || contactLabel({ ...c, nick: undefined });

/** A phone or a tablet: a finger is its pointer. */
const onPhone = (): boolean => typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/** Is the page phone-sized right now? Follows the window as it is resized or turned. */
function usePhoneSize(): boolean {
  const query = () => typeof window.matchMedia === "function" && window.matchMedia(PHONE_WIDTH).matches;
  const [narrow, setNarrow] = useState(query);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(PHONE_WIDTH);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

/** The card keeps this much from the window's edges when it is moved (px), and an arrow key moves it this far. */
const EDGE = 8;
const STEP = 24;

/**
 * Lets the call card be moved out of the way by the bar at its top (a finger, the mouse, or the arrow keys). The offset from where it appears is
 * kept while the call lasts and never takes the card off the screen. `shift` goes into `left` / `right` / `top`, not into a transform: a transform
 * would make the lock cover (a fixed child) fill the card instead of the screen.
 */
function useMovable(active: boolean) {
  const [shift, setShift] = useState({ x: 0, y: 0 });
  const drag = useRef<{ px: number; py: number; x: number; y: number; box: DOMRect } | null>(null);
  useEffect(() => {
    const back = () => setShift({ x: 0, y: 0 });
    if (!active) back();
    window.addEventListener("resize", back); // a turned phone: the old place may be off the screen
    return () => window.removeEventListener("resize", back);
  }, [active]);
  const start = (grip: HTMLElement, px: number, py: number) => {
    const box = grip.parentElement!.getBoundingClientRect();
    drag.current = { px, py, ...shift, box };
  };
  const move = (px: number, py: number) => {
    const d = drag.current;
    if (!d) return;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));
    setShift({
      x: d.x + clamp(px - d.px, EDGE - d.box.left, window.innerWidth - EDGE - d.box.right),
      y: d.y + clamp(py - d.py, EDGE - d.box.top, window.innerHeight - EDGE - d.box.bottom),
    });
  };
  const stop = () => {
    drag.current = null;
  };
  const grip = {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      e.currentTarget.setPointerCapture?.(e.pointerId);
      start(e.currentTarget, e.clientX, e.clientY);
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => move(e.clientX, e.clientY),
    onPointerUp: stop,
    onPointerCancel: stop,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      const by = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] }[e.key];
      if (!by) return;
      e.preventDefault();
      start(e.currentTarget, 0, 0);
      move(by[0], by[1]);
      stop();
    },
  };
  const style: React.CSSProperties | undefined = shift.x || shift.y ? { left: shift.x, right: -shift.x, top: 16 + shift.y } : undefined;
  return { grip, style };
}

/** One person's voice, played from a hidden <audio> element (a call of several people has one each). */
function MemberAudio({ stream, outputId, loud }: { stream: MediaStream | null; outputId: string; loud: number }) {
  const { a } = useLang();
  const audio = useRef<HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);
  const play = () => {
    audio.current?.play()?.then(
      () => setBlocked(false),
      (e: unknown) => setBlocked((e as { name?: string })?.name === "NotAllowedError"),
    );
  };
  useEffect(() => {
    const el = audio.current;
    if (!el) return;
    el.srcObject = stream;
    if (stream) play();
  }, [stream]);
  useEffect(() => {
    if (outputId && audio.current) void sendOutputTo(audio.current, outputId);
  }, [outputId, stream]);
  // Hands-free: the element is muted and the same voice is played again through a gain stage; `loud` is 0 when it is off.
  const boost = useRef<ReturnType<typeof boostVoice> | null>(null);
  const on = loud > 0 && !!stream;
  useEffect(() => {
    const el = audio.current;
    if (!on || !el || !stream) return;
    el.muted = true;
    try {
      boost.current = boostVoice(stream, loud);
    } catch {
      el.muted = false; // no Web Audio here: the voice stays as it was
    }
    return () => {
      boost.current?.stop();
      boost.current = null;
      el.muted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `loud` only moves the gain (next effect); a new graph is for a new stream or on/off
  }, [on, stream]);
  useEffect(() => {
    if (loud > 0) boost.current?.setGain(loud);
  }, [loud]);
  return (
    <>
      <audio ref={audio} autoPlay playsInline />
      {blocked && (
        <button type="button" className="ch-call-hear" onClick={play}>
          {a.call.tapToHear}
        </button>
      )}
    </>
  );
}

/**
 * The voice call on screen: ringing (answer or decline), calling, connecting, in the call (mute, hang up, add a person) and, for a moment, how it ended. It is
 * drawn outside #root so that the privacy cover (which blurs #root and ignores taps there) can never hide or block the way to hang up.
 * A call of two shows the other person large; a call of up to four shows everybody in a row. Everybody's audio plays from hidden <audio> elements.
 */
export function CallOverlay() {
  const { a } = useLang();
  const call = useChat((s) => s.call);
  const contacts = useChat((s) => s.contacts);
  const canConference = useChat((s) => s.account.canConference);
  // From answering until the end: the screen stays awake, the sound output can be chosen, and the screen can be locked against stray touches.
  const live = call?.phase === "connecting" || call?.phase === "active";
  const [locked, setLocked] = useState(false);
  const [adding, setAdding] = useState(false);
  // Removing and ending for all take two taps: the first one asks. "*" is the whole call.
  const [asking, setAsking] = useState("");
  const [outputs, setOutputs] = useState<Output[]>([]);
  const [outputId, setOutputId] = useState("");
  // Hands-free (a louder voice): only on a phone-sized page, and it turns itself off when the page grows wider or the call ends.
  const narrow = usePhoneSize();
  const [handsFree, setHandsFree] = useState(false);
  const [level, setLevel] = useState(LOUD_DEFAULT);
  const canLoud = live && narrow && canBoost();
  const loud = handsFree && canLoud ? level : 0;
  const movable = useMovable(!!call);
  useEffect(() => {
    if (!live) {
      setLocked(false);
      return;
    }
    const release = keepScreenAwake();
    let gone = false;
    const refresh = () => void listOutputs().then((list) => !gone && setOutputs(list));
    refresh();
    const stop = onOutputsChange(refresh);
    return () => {
      gone = true;
      release();
      stop();
    };
  }, [live]);
  useEffect(() => {
    if (!canLoud) setHandsFree(false);
  }, [canLoud]);
  useEffect(() => {
    if (!call) {
      setAdding(false);
      setAsking("");
    }
  }, [call]);
  if (!call) return null;

  /** Everything known of the person, as in the contact list: name, code name (administrators only: the server says it only to them), nickname. */
  const fullLabelOf = (userId: string): string => {
    const c = contacts.find((x) => x.userId === userId);
    return c ? contactLabel(c) : labelOf(userId);
  };
  const roleOf = (userId: string): string | undefined => contacts.find((x) => x.userId === userId)?.role;
  const labelOf = (userId: string): string => {
    const c = contacts.find((x) => x.userId === userId);
    if (c) return callName(c);
    const s = call.seen?.find((x) => x.userId === userId);
    return s ? nameText(s.handle, s.aliased) : "";
  };
  // Before the first member is known (the microphone is being asked for) the screen already names the person.
  const members: CallMember[] = call.members.length ? call.members : [{ userId: call.userId, state: "ringing", stream: null }];
  const group = members.length > 1;
  const who = members.map((m) => labelOf(m.userId)).filter(Boolean).join(", ");
  const inCall = new Set(members.map((m) => m.userId));
  const candidates = contacts.filter((c) => !c.deleted && !inCall.has(c.userId));
  const canAdd = canConference && call.host === true && (call.phase === "calling" || live) && members.length < CALL_MAX_PEOPLE - 1;

  const hosting = call.host === true && group && (call.phase === "calling" || call.phase === "connecting" || call.phase === "active");
  const twice = (key: string, act: () => void) => () => {
    if (asking !== key) return setAsking(key);
    setAsking("");
    act();
  };
  const status =
    call.phase === "ringing"
      ? a.call.incoming
      : call.phase === "calling"
        ? a.call.calling
        : call.phase === "connecting"
          ? a.call.connecting
          : call.phase === "active" && call.startedAt !== null
            ? <Elapsed since={call.startedAt} />
            : call.phase === "ended" && call.reason
              ? a.call.reasons[call.reason]
              : "";
  const memberState = (m: CallMember): string => (m.state === "ringing" ? a.call.calling : m.state === "connecting" ? a.call.connecting : m.state === "failed" ? a.call.memberFailed : "");
  const netText = (n: NonNullable<CallMember["net"]>): string => `${pathText(n)}${n.delayMs === undefined ? "" : ` · ${a.call.delay(n.delayMs)}`}`;
  const pathText = (n: NonNullable<CallMember["net"]>): string =>
    n.waiting ? a.call.relayWaiting : n.path === "none" ? `${a.call.pathNone} (${n.ice})` : `${n.path === "relay" ? a.call.pathRelay : a.call.pathDirect} · ${n.flowing ? a.call.hearing : a.call.silent}`;

  return createPortal(
    <div className="ch-call" role="dialog" aria-modal="false" aria-label={a.call.title} data-phase={call.phase} style={movable.style}>
      <button type="button" className="ch-call-grip" aria-label={a.call.move} {...movable.grip} />
      {members.map((m) => (
        <MemberAudio key={m.userId} stream={m.stream} outputId={outputId} loud={loud} />
      ))}
      {locked && live && (
        <div className="ch-call-lock">
          <HoldToUnlock label={a.call.unlockHint} onUnlock={() => setLocked(false)} />
          <span>{a.call.lockedHint}</span>
        </div>
      )}
      {group ? (
        <div className="ch-call-people">
          {members.map((m) => (
            <div key={m.userId} className="ch-call-person" data-state={m.state}>
              <Avatar userId={m.userId} size={44} />
              <span className="ch-call-person-name">
                <Marquee>{labelOf(m.userId)}</Marquee>
              </span>
              <span className="ch-call-person-badge">
                <TitleBadge userId={m.userId} role={roleOf(m.userId)} />
              </span>
              <span className="ch-call-person-state">{memberState(m)}</span>
              {hosting && (
                <button type="button" className="ch-call-person-remove" aria-label={`${a.call.remove} ${labelOf(m.userId)}`} onClick={twice(m.userId, () => removeFromCall(m.userId))}>
                  {asking === m.userId ? a.call.confirm : a.call.remove}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <>
          <Avatar userId={call.userId} size={64} />
          <div className="ch-call-who">
            <Marquee>{who}</Marquee>
            <TitleBadge userId={call.userId} role={roleOf(call.userId)} className="ch-title-badge" />
          </div>
        </>
      )}
      {group && call.phase === "ringing" && <div className="ch-call-who">{who}</div>}
      <div className="ch-call-status" role="status" aria-live="assertive">
        {status}
      </div>
      {call.phase !== "ended" && onPhone() && <div className="ch-call-warn">{a.call.keepAwake}</div>}
      {live &&
        members
          .filter((m) => m.net)
          .map((m) => (
            <div key={m.userId} className="ch-call-net" data-flowing={m.net!.flowing}>
              {group ? `${fullLabelOf(m.userId)}: ` : ""}
              {netText(m.net!)}
            </div>
          ))}
      {live && canChooseOutput() && outputs.length >= 2 && (
        <select className="ch-call-select" aria-label={a.call.output} value={outputId} onChange={(e) => setOutputId(e.target.value)}>
          <option value="">{a.call.output}</option>
          {outputs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      )}
      {handsFree && canLoud && (
        <label className="ch-call-loud">
          <span>{a.call.handsFreeLevel}</span>
          <input type="range" min={LOUD_MIN} max={LOUD_MAX} step={0.1} value={level} aria-label={a.call.handsFreeLevel} onChange={(e) => setLevel(Number(e.target.value))} />
        </label>
      )}
      {adding && canAdd && (
        <div className="ch-call-picker" role="menu" aria-label={a.call.addTitle}>
          {candidates.length === 0 && <span className="ch-call-picker-empty">{a.call.noCandidates}</span>}
          {candidates.map((c) => (
            <button
              key={c.userId}
              type="button"
              role="menuitem"
              onClick={() => {
                setAdding(false);
                void addToCall(c.userId);
              }}
            >
              <Avatar userId={c.userId} size={28} />
              <Marquee>{contactLabel(c)}</Marquee>
            </button>
          ))}
        </div>
      )}
      {hosting && (
        <button type="button" className="ch-call-endall" onClick={twice("*", endCallForAll)}>
          {asking === "*" ? a.call.confirmEndAll : a.call.endAll}
        </button>
      )}
      <div className="ch-call-actions">
        {call.phase === "ringing" && (
          <>
            <button type="button" className="ch-call-btn ch-call-decline" aria-label={a.call.decline} onClick={declineCall}>
              <PhoneOff size={24} />
            </button>
            <button type="button" className="ch-call-btn ch-call-accept" aria-label={a.call.accept} onClick={() => void answerCall()}>
              <Phone size={24} />
            </button>
          </>
        )}
        {(call.phase === "connecting" || call.phase === "active") && (
          <button type="button" className="ch-call-btn" aria-label={call.muted ? a.call.unmute : a.call.mute} aria-pressed={call.muted} onClick={() => setCallMuted(!call.muted)}>
            {call.muted ? <MicOff size={24} /> : <Mic size={24} />}
          </button>
        )}
        {canLoud && (
          <button type="button" className="ch-call-btn" aria-label={a.call.handsFree} aria-pressed={handsFree} onClick={() => setHandsFree((v) => !v)}>
            <Volume2 size={24} />
          </button>
        )}
        {canAdd && (
          <button type="button" className="ch-call-btn" aria-label={a.call.add} aria-expanded={adding} aria-pressed={adding} onClick={() => setAdding((v) => !v)}>
            <UserPlus size={24} />
          </button>
        )}
        {live && (
          <button type="button" className="ch-call-btn" aria-label={a.call.lock} onClick={() => setLocked(true)}>
            <Lock size={24} />
          </button>
        )}
        {(call.phase === "calling" || call.phase === "connecting" || call.phase === "active") && (
          <button type="button" className="ch-call-btn ch-call-decline" aria-label={a.call.hangUp} onClick={hangUpCall}>
            <PhoneOff size={24} />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
