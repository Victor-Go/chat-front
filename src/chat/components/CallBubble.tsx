import { Phone, PhoneMissed, PhoneOff } from "lucide-react";
import type { AppMessages } from "../i18nApp";
import type { Msg } from "../store";
import { useLang } from "../useChat";

/** mm:ss, or h:mm:ss from an hour on. */
export function talkTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/**
 * The record of a voice call in words. The caller's client wrote it, so the same record reads differently on the two sides: a call nobody took up is
 * a missed call for the person who was rung, and "no answer" or "cancelled" for the one who rang. Whether the other person was online never shows.
 */
export function callText(a: AppMessages, call: { outcome: string; sec: number }, mine: boolean): string {
  const { outcome, sec } = call;
  if (outcome === "answered") return a.callRecord.answered(talkTime(sec));
  if (outcome === "failed") return a.callRecord.failed;
  if (outcome === "declined") return mine ? a.callRecord.declinedByThem : a.callRecord.declinedByMe;
  if (!mine && (outcome === "noanswer" || outcome === "cancelled")) return a.callRecord.missed;
  return outcome === "cancelled" ? a.callRecord.cancelled : a.callRecord.noAnswer;
}

/** The record of a voice call in the chat. */
export function CallBubble({ m }: { m: Msg }) {
  const { a } = useLang();
  if (m.payload?.k !== "call") return null;
  const { outcome } = m.payload.call;
  const mine = m.mine;
  const missed = !mine && (outcome === "noanswer" || outcome === "cancelled");
  const text = callText(a, m.payload.call, mine);
  const Icon = outcome === "answered" ? Phone : missed ? PhoneMissed : PhoneOff;
  return (
    <div className={"ch-callrec" + (missed ? " ch-bad" : "")}>
      <Icon size={18} aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}
