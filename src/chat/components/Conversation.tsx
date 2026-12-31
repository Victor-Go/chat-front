import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Eye, FileText, Image as ImageIcon, Info, Mic, Paperclip, Phone, Plus, Send, ShieldAlert, ShieldOff, Smile, Star, Trash2 } from "lucide-react";
import { PATH, go } from "../route";
import { ApiError, addFavorite, deleteMessages, loadOlder, removeFavorite, resendMessage, sendFile, sendImage, sendText, startCall } from "../client";
import { ImageError, isPicture } from "../image";
import { fitsFile } from "../attach";
import { formatBytes } from "../format";
import { FileBubble } from "./FileBubble";
import { voiceSupported } from "../voice";
import { errorOf } from "../i18nApp";
import { deliveryOf } from "../delivery";
import { isAltS, keepMenuClosed } from "../keys";
import { dayKey, formatClock, formatDay, isExpired } from "../format";
import { applyMention, mentionQuery, splitMentions, suggest } from "../mentions";
import { contactLabel, nameText, useChat, type Msg } from "../store";
import { useLang } from "../useChat";
import { callsSupported } from "../net/call";
import { CallBubble } from "./CallBubble";
import { ContactInfo } from "./ContactInfo";
import { GroupInfo } from "./GroupInfo";
import { isOwnSite, splitLinks } from "../links";
import { bigEmojiCount } from "../bigEmoji";
import { quoteInto, splitBlocks, splitBold } from "../richText";
import { DELETE_MAX, canDelete, deletionOff, moderatesGroup } from "../selection";
import { Avatar, Marquee, Modal, TitleBadge } from "./ui";
import { MessagePopup } from "./MessagePopup";
import { OfficialMessage } from "./OfficialMessage";
import { ImageBubble } from "./ImageBubble";
import { ImageViewer, useImageViewer } from "./ImageViewer";
import { VoiceBubble } from "./VoiceBubble";
import { VoiceComposer } from "./VoiceComposer";
import { EMOJIS } from "../emoji";


/** Links and @mentions of group members in one piece of text (as buttons and spans, never as markup). */
function Inline({ text, handles, me, onLink }: { text: string; handles: string[]; me: string; onLink: (href: string) => void }) {
  return (
    <>
      {splitLinks(text).map((piece, i) => {
        // A link is a button without an address, so it can only be opened through the confirmation.
        if (piece.href) {
          const href = piece.href;
          return (
            <button key={i} type="button" className="ch-url" onClick={() => onLink(href)}>
              {piece.text}
            </button>
          );
        }
        if (handles.length === 0) return <Fragment key={i}>{piece.text}</Fragment>;
        return (
          <Fragment key={i}>
            {splitMentions(piece.text, handles).map((seg, j) =>
              seg.mention ? (
                <span key={j} className={seg.mention.toLowerCase() === me.toLowerCase() ? "ch-at-me" : "ch-at-other"}>
                  {seg.text}
                </span>
              ) : (
                <Fragment key={j}>{seg.text}</Fragment>
              ),
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/** A message's text: "> " lines in a grey box, **bold**, links and @mentions (see richText.ts). Everything is built as elements, never as markup. */
function MessageText(props: { text: string; handles: string[]; me: string; onLink: (href: string) => void }) {
  const line = (text: string) =>
    splitBold(text).map((p, i) =>
      p.bold ? (
        <strong key={i}>
          <Inline {...props} text={p.text} />
        </strong>
      ) : (
        <Inline key={i} {...props} text={p.text} />
      ),
    );
  return (
    <>
      {splitBlocks(props.text).map((b, i) =>
        b.quote ? (
          <div key={i} className="ch-quote">
            {line(b.text)}
          </div>
        ) : (
          <Fragment key={i}>{line(b.text)}</Fragment>
        ),
      )}
    </>
  );
}

/** Holding a message this long on a phone starts selecting. */
const HOLD_MS = 1000;
/** The side-by-side layout (a mouse is the main pointer there); below it is the phone layout. */
const isWide = (): boolean => typeof window.matchMedia === "function" && window.matchMedia("(min-width: 900px)").matches;

export function Conversation() {
  const { lang, a } = useLang();
  const { activeConv, contacts, groups, messages, me, retentionDays, favorites, reads, olderMore, official, msgNumbers } = useChat();
  // Drafts live in memory only, one per conversation, so switching chats keeps what was typed.
  const draft = useChat((s) => (s.activeConv ? (s.drafts[s.activeConv] ?? "") : ""));
  const setDraft = (text: string) => {
    const conv = useChat.getState().activeConv;
    if (!conv) return;
    const drafts = { ...useChat.getState().drafts };
    if (text) drafts[conv] = text;
    else delete drafts[conv];
    useChat.setState({ drafts });
  };
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [info, setInfo] = useState(false);
  // The call button shows only for a person an administrator has allowed to call, and not while a call is on.
  // (and only in a browser that can make a call: where it cannot, the button would only lead to an error)
  const canCall = useChat((s) => s.account.canCall) && callsSupported();
  const inCall = useChat((s) => s.call !== null);
  const [link, setLink] = useState<string | null>(null);
  // Our own sites open at once; any other address waits for the confirmation.
  const openLink = (href: string) => (isOwnSite(href) ? void window.open(href, "_blank", "noopener,noreferrer") : setLink(href));
  const [favError, setFavError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  // Messages whose favourite star is being saved or removed; the star ignores taps until that finishes.
  const [favBusy, setFavBusy] = useState<ReadonlySet<string>>(new Set());
  const [loadingOlder, setLoadingOlder] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | null>(null);
  // The floating panel above the composer: the "+" menu (picture, file, voice) or the emoji grid, each behind its own button.
  const [panel, setPanel] = useState<"menu" | "emoji" | null>(null);
  const emojiRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const anyFileRef = useRef<HTMLInputElement>(null);
  const micRef = useRef<{ start: () => void } | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  // One picture or file is on its way at a time.
  const attaching = imageBusy || fileBusy;
  const { viewer, open: openViewer, close: closeViewer } = useImageViewer();
  // A picture or a file pasted or dropped waits here for the user's yes before it is sent.
  const [pending, setPending] = useState<File | null>(null);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  useEffect(() => {
    if (!pending || !isPicture(pending)) return setPendingUrl(null);
    const url = URL.createObjectURL(pending);
    setPendingUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pending]);
  useEffect(() => {
    setPending(null);
    setDragging(false);
    dragDepth.current = 0;
  }, [activeConv]);
  const filesOff = useChat((s) => s.filesOff);
  const maxChars = useChat((s) => s.messageMaxChars);
  // The panel closes on a tap elsewhere, on Escape, and when the chat changes. While a picture or a file is on its way it stays, and closes when that is over.
  useEffect(() => setPanel(null), [activeConv]);
  useEffect(() => {
    if (!panel) return;
    const away = (e: PointerEvent) => {
      if (!attaching && !emojiRef.current?.contains(e.target as Node)) setPanel(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && !attaching && setPanel(null);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [panel, attaching]);
  const contact = contacts.find((c) => c.convId === activeConv);
  const group = groups.find((g) => g.id === activeConv);
  // The official conversation: the system's messages to me, plain and read-only. No composer, no key, nothing is ever opened.
  const isOfficial = activeConv !== null && activeConv === official;
  const list = (activeConv ? messages[activeConv] : undefined) ?? [];
  const now = Date.now();
  const visible = list.filter((msg) => !isExpired(msg.time, now, retentionDays));

  // Selecting messages to delete. Only my own sent messages can be picked; the picked set holds sequence numbers.
  const [selecting, setSelecting] = useState(false);
  // A muted member's composer is replaced by a line saying so. The server refuses the message anyway (403 "muted"); this only saves the try.
  const ownMute = !!me && !!group && me.role !== "admin" && group.ownerId !== me.userId && (group.mutedUsers ?? []).includes(me.userId);
  const allMute = !!me && !!group && me.role !== "admin" && group.ownerId !== me.userId && !!group.muted;
  // The whole-group mute is named first: it is the reason even for somebody who is also muted on their own.
  const mutedNote = allMute ? a.mutedAllNote : ownMute ? a.mutedNote : null;
  // The composer stays, but empty and disabled, with the reason in the box itself. Whatever was typed before the mute is dropped.
  useEffect(() => {
    if (mutedNote && activeConv) setDraft("");
  }, [mutedNote, activeConv]);
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [box, setBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const swallowClick = useRef(false);
  // The last tap on a text message, to recognise a double tap (own detection: a double-click event is not reliable on phones).
  const lastTap = useRef<{ seq: number; t: number; x: number; y: number } | null>(null);
  const drag =useRef<{ x: number; y: number; active: boolean } | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const raf = useRef(0);
  const permissions = useChat((st) => st.permissions);
  const moderator = moderatesGroup(group, me?.userId ?? "", permissions);
  const noDelete = deletionOff(group, me);
  const deletable = new Set(visible.filter((m) => canDelete(m, moderator, noDelete)).map((m) => m.seq));
  // A message that was deleted meanwhile (by the push, by a reload) drops out of the selection by itself.
  const chosen = visible.filter((m) => picked.has(m.seq) && canDelete(m, moderator, noDelete));
  const stopSelecting = () => {
    setSelecting(false);
    setPicked(new Set());
    setConfirming(false);
    setBox(null);
    drag.current = null;
    pointer.current = null;
  };
  useEffect(stopSelecting, [activeConv]);
  useEffect(() => {
    if (!selecting) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && !confirming && stopSelecting();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [selecting, confirming]);
  const toggle = (seq: number) => {
    if (!deletable.has(seq)) return;
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(seq)) next.delete(seq);
      else if (next.size < DELETE_MAX) next.add(seq);
      return next;
    });
  };
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
    // The click that ends a long press is swallowed; if the browser sends none (a cancelled touch), do not keep swallowing the next real one.
    if (swallowClick.current) setTimeout(() => (swallowClick.current = false), 50);
  };
  // Phone layout: holding one of my messages for a second starts selecting, with that message picked.
  const beginPress = (e: React.PointerEvent, seq: number) => {
    if (selecting || isWide() || !deletable.has(seq) || (e.target as HTMLElement).closest("a, button")) return;
    cancelPress();
    const timer = setTimeout(() => {
      press.current = null;
      swallowClick.current = true;
      window.getSelection()?.removeAllRanges();
      setSelecting(true);
      setPicked(new Set([seq]));
      try {
        navigator.vibrate?.(15);
      } catch {
        /* not every browser has it */
      }
    }, HOLD_MS);
    press.current = { timer, x: e.clientX, y: e.clientY };
  };
  const movePress = (e: React.PointerEvent) => {
    const p = press.current;
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancelPress();
  };
  // Wide layout: dragging from the empty background draws a box; the messages of mine it touches are picked.
  const contentPoint = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left + el.scrollLeft, y: e.clientY - r.top + el.scrollTop };
  };
  const dragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    // Only bare background: the list itself, or the empty part of a message row (a long message makes its row as wide as the list), never a
    // bubble, an avatar or the scrollbar; with the primary button.
    const bare = e.target === el || (e.target as HTMLElement).classList.contains("ch-msgrow");
    if (!bare || e.button !== 0 || !isWide() || e.clientX >= el.getBoundingClientRect().left + el.clientWidth) return;
    drag.current = { ...contentPoint(e), active: false };
    pointer.current = { x: e.clientX, y: e.clientY };
    el.setPointerCapture(e.pointerId);
  };
  // Recomputes the box and the picked messages from the pointer's last position and the list's current scroll.
  const updateDrag = () => {
    const d = drag.current;
    const el = listRef.current;
    const ptr = pointer.current;
    if (!d || !el || !ptr) return;
    const base = el.getBoundingClientRect();
    // The box stays inside the list: dragging past its edge never widens it (no horizontal scrolling).
    const p = {
      x: Math.min(Math.max(ptr.x - base.left + el.scrollLeft, 0), el.clientWidth),
      y: Math.min(Math.max(ptr.y - base.top + el.scrollTop, 0), el.scrollHeight),
    };
    if (!d.active && Math.hypot(p.x - d.x, p.y - d.y) < 6) return;
    d.active = true;
    const rect = { x: Math.min(d.x, p.x), y: Math.min(d.y, p.y), w: Math.abs(p.x - d.x), h: Math.abs(p.y - d.y) };
    setBox(rect);
    setSelecting(true);
    const hit = new Set<number>();
    for (const row of el.querySelectorAll<HTMLElement>("[data-seq]")) {
      const seq = Number(row.dataset.seq);
      if (!deletable.has(seq) || hit.size >= DELETE_MAX) continue;
      const r = row.getBoundingClientRect();
      const left = r.left - base.left + el.scrollLeft;
      const top = r.top - base.top + el.scrollTop;
      if (left < rect.x + rect.w && left + r.width > rect.x && top < rect.y + rect.h && top + r.height > rect.y) hit.add(seq);
    }
    setPicked(hit);
  };
  const updateRef = useRef(updateDrag);
  updateRef.current = updateDrag;
  // While the pointer is held near the top or bottom edge the list keeps scrolling, faster the closer to (or past) the edge.
  const autoScroll = () => {
    raf.current = 0;
    const el = listRef.current;
    const ptr = pointer.current;
    if (!drag.current?.active || !el || !ptr) return;
    const r = el.getBoundingClientRect();
    const zone = 56;
    const dy = ptr.y < r.top + zone ? -Math.min(24, 2 + (r.top + zone - ptr.y) / 3) : ptr.y > r.bottom - zone ? Math.min(24, 2 + (ptr.y - (r.bottom - zone)) / 3) : 0;
    if (dy !== 0) {
      el.scrollTop += dy;
      updateRef.current();
    }
    raf.current = requestAnimationFrame(autoScroll);
  };
  const dragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    pointer.current = { x: e.clientX, y: e.clientY };
    updateDrag();
    if (drag.current.active && !raf.current) raf.current = requestAnimationFrame(autoScroll);
  };
  const dragEnd = () => {
    drag.current = null;
    pointer.current = null;
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
    setBox(null);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  const confirmDelete = () => {
    if (!activeConv || deleting || chosen.length === 0) return;
    setDeleting(true);
    void deleteMessages(activeConv, chosen.map((m) => m.seq))
      .then((r) => {
        setFavError(r.error ? errorOf(a, r.error) : null);
        stopSelecting();
      })
      .finally(() => setDeleting(false));
  };

  // Where the list was after the last change: which messages were first and last, and how tall it was.
  const drawn = useRef<{ conv: string | null; first: string; last: string; height: number } | null>(null);
  const firstKey = visible.length > 0 ? String(visible[0].seq || visible[0].id) : "";
  const lastKey = visible.length > 0 ? String(visible[visible.length - 1].seq || visible[visible.length - 1].id) : "";
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) {
      // No list on screen (no chat open): the next one drawn is a fresh start, never a continuation of what was drawn before.
      drawn.current = null;
      return;
    }
    const was = drawn.current;
    if (was && was.conv === activeConv && was.first !== "" && was.first !== firstKey && was.last === lastKey) {
      // Older messages were put above: the reader stays on the message they were reading, whatever scrolling or loading happened meanwhile.
      el.scrollTop += el.scrollHeight - was.height;
    } else if (!was || was.conv !== activeConv || was.last !== lastKey) {
      // A new chat, or a new message at the bottom: go to the bottom.
      el.scrollTop = el.scrollHeight;
    }
    drawn.current = { conv: activeConv, first: firstKey, last: lastKey, height: el.scrollHeight };
  }, [visible.length, activeConv, firstKey, lastKey]);

  // The pinned date: when the day the top of the screen belongs to has its own separator scrolled off above, and that day is not today, its date
  // stays at the top of the list. The next day's separator pushes it out as it arrives, so two dates never overlap.
  const [pinLabel, setPinLabel] = useState<string | null>(null);
  const pinRef = useRef<HTMLDivElement>(null);
  const updatePin = () => {
    const el = listRef.current;
    if (!el) {
      setPinLabel(null);
      return;
    }
    const top = el.getBoundingClientRect().top;
    let cur: HTMLElement | null = null;
    let next: HTMLElement | null = null;
    for (const d of el.querySelectorAll<HTMLElement>("[data-day-t]")) {
      if (d.getBoundingClientRect().top < top) cur = d;
      else {
        next = d;
        break;
      }
    }
    let label: string | null = null;
    let shift = 0;
    if (cur && cur.getBoundingClientRect().bottom <= top) {
      const t = Number(cur.dataset.dayT);
      const nowMs = Date.now();
      if (dayKey(t) !== dayKey(nowMs)) {
        label = formatDay(t, nowMs, lang, { today: a.today, yesterday: a.yesterday });
        // The pill sits 6px from the top and is about 22px tall; once the next separator is closer than that plus a gap, it starts moving up.
        if (next) shift = Math.min(0, next.getBoundingClientRect().top - top - 40);
      }
    }
    setPinLabel(label);
    if (pinRef.current) pinRef.current.style.transform = `translateY(${shift}px)`;
  };
  const pinUpdateRef = useRef(updatePin);
  pinUpdateRef.current = updatePin;
  useLayoutEffect(() => {
    pinUpdateRef.current();
  }, [visible.length, activeConv, firstKey, lastKey, lang, olderMore]);
  useEffect(() => {
    const onResize = () => pinUpdateRef.current();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // Scrolling to the top loads the next 20 older messages. A chat too short to scroll loads on its own until it fills the screen or runs out.
  const more = activeConv ? !!olderMore[activeConv] : false;
  const paging = useRef(false);
  const pageOlder = () => {
    const el = listRef.current;
    if (!activeConv || !more || loadingOlder || paging.current || !el) return;
    paging.current = true;
    setLoadingOlder(true);
    void loadOlder(activeConv)
      .catch(() => {})
      .finally(() => {
        paging.current = false;
        setLoadingOlder(false);
      });
  };
  useEffect(() => {
    const el = listRef.current;
    if (el && more && !loadingOlder && el.scrollHeight <= el.clientHeight + 40) pageOlder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [more, loadingOlder, visible.length, activeConv]);
  useEffect(() => {
    setCaret(inputRef.current?.value.length ?? 0);
    setDismissed(false);
  }, [activeConv]);
  // A text selection stays inside the one message it began in (the browser would let the handles run on over the next bubbles, avatars and times).
  useEffect(() => {
    const keepInOne = () => {
      const sel = window.getSelection();
      const list = listRef.current;
      if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode || !list) return;
      const host = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest(".ch-text") ?? null;
      const from = host(sel.anchorNode);
      if (!from || !list.contains(from) || host(sel.focusNode) === from) return;
      const forward = !!(sel.anchorNode.compareDocumentPosition(sel.focusNode) & Node.DOCUMENT_POSITION_FOLLOWING);
      sel.setBaseAndExtent(sel.anchorNode, sel.anchorOffset, from, forward ? from.childNodes.length : 0);
    };
    document.addEventListener("selectionchange", keepInOne);
    return () => document.removeEventListener("selectionchange", keepInOne);
  }, []);
  // After picking a suggestion the caret goes right behind the inserted "@name ".
  useLayoutEffect(() => {
    if (nextCaret.current !== null && inputRef.current) {
      inputRef.current.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = null;
    }
  });

  // A browser without "field-sizing" does not grow the box by itself: its height follows the text here (the style sheet caps it).
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || typeof CSS === "undefined" || !CSS.supports || CSS.supports("field-sizing", "content")) return;
    el.style.height = "auto";
    if (draft) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`; // the last part: the border
  }, [draft, activeConv, recording]);

  // Alt+S sends the picture from anywhere in its dialog (Enter presses whichever button has the focus).
  const confirmRef = useRef(() => {});
  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isAltS(e)) return;
      e.preventDefault();
      keepMenuClosed();
      confirmRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending]);

  if (!activeConv || (!contact && !group && !isOfficial) || !me) {
    return (
      <div className="ch-empty">
        <p>{a.pickChat}</p>
      </div>
    );
  }
  const title = isOfficial ? a.officialTitle : contact ? contactLabel(contact) : group!.name;
  const keyOk = isOfficial ? false : contact ? contact.key !== null && !contact.deleted : (group?.keys.get(group!.gen) ?? null) !== null;
  const canSend = keyOk && !mutedNote;
  // How a group member is shown: the nickname I gave them, when they are one of my contacts (the nickname is mine alone and never leaves this browser).
  const labelOf = (userId: string, who: { handle: string; aliased?: boolean; alias?: string }): string => contactLabel(contacts.find((x) => x.userId === userId) ?? who);
  // Who wrote a message: the name the server shows me (a code name when the person has one, then without "@"), or my own handle.
  const whoOf = (m: Msg): { handle: string; aliased?: boolean; alias?: string } =>
    m.mine ? { handle: me.handle } : group ? (group.members.find((x) => x.userId === m.senderId) ?? { handle: "?" }) : (contact ?? { handle: "?" });
  const nameOf = (m: Msg): string => whoOf(m).handle;
  const shownOf = (m: Msg): string => nameText(whoOf(m).handle, whoOf(m).aliased);
  const length = Array.from(draft).length;
  // An administrator sees the real handle of a person who has a code name, but the people in the group write the code name: both can be mentioned.
  const memberHandles = group ? group.members.flatMap((x) => (x.alias ? [x.handle, x.alias] : [x.handle])) : [];

  // Typing "@" in a group offers the members; Enter, Tab or a tap inserts "@name " (name plus the one space the rule needs).
  const query = group && !dismissed ? mentionQuery(draft, caret) : null;
  // What the list offers and what a tap writes is the name the people in the group see: the code name when there is one, else the handle.
  const mentionNames = group ? group.members.map((x) => x.alias ?? x.handle) : [];
  const mentionNameOf = (userId: string): string | undefined => group?.members.map((x) => ({ id: x.userId, name: x.alias ?? x.handle })).find((x) => x.id === userId)?.name;
  const options = query ? suggest(mentionNames.filter((h) => h.toLowerCase() !== me.handle.toLowerCase() && h.toLowerCase() !== (me.alias ?? "").toLowerCase()), query.query) : [];
  const open = options.length > 0;
  const choose = (handle: string) => {
    if (!query) return;
    const r = applyMention(draft, caret, query.start, handle);
    setDraft(r.text);
    setCaret(r.caret);
    nextCaret.current = r.caret;
    setPick(0);
    inputRef.current?.focus();
  };

  // Double click / double tap on a text message: its text goes into the composer as a quote (see quoteInto), on lines of its own.
  const tapMessage = (e: React.MouseEvent, m: Msg) => {
    if (m.payload?.k !== "text" || !canSend || recording || !(e.target instanceof Element) || e.target.closest("a, button") || !e.target.closest(".ch-text")) return;
    const last = lastTap.current;
    const now = Date.now();
    if (!last || last.seq !== m.seq || now - last.t > 350 || Math.hypot(e.clientX - last.x, e.clientY - last.y) > 30) {
      lastTap.current = { seq: m.seq, t: now, x: e.clientX, y: e.clientY };
      return;
    }
    lastTap.current = null;
    const next = quoteInto(draft, m.payload.text);
    if (next === null) return;
    window.getSelection()?.removeAllRanges(); // the double tap also selected a word
    setDraft(next);
    nextCaret.current = next.length;
    setCaret(next.length);
    setPick(0);
    inputRef.current?.focus();
  };

  // Clicking someone's avatar in a group puts "@name " into the composer at the caret.
  const mentionSender = (handle: string) => {
    if (!group || !canSend || handle.toLowerCase() === me.handle.toLowerCase()) return;
    const at = Math.min(inputRef.current?.selectionStart ?? draft.length, draft.length);
    const before = draft.slice(0, at);
    const lead = before && !/\s$/.test(before) ? " " : "";
    const insert = `${lead}@${handle} `;
    const after = draft.slice(at).replace(/^ /, "");
    setDraft(before + insert + after);
    nextCaret.current = at + insert.length;
    setCaret(at + insert.length);
    setPick(0);
    inputRef.current?.focus();
  };

  // Inserts at the caret (replacing a selection). The textarea keeps or lacks focus as it was, so the phone keyboard neither opens nor closes.
  const insertEmoji = (emoji: string) => {
    const el = inputRef.current;
    if (!el) return;
    const start = Math.min(el.selectionStart, draft.length);
    const end = Math.min(el.selectionEnd, draft.length);
    const text = draft.slice(0, start) + emoji + draft.slice(end);
    if (Array.from(text).length > maxChars) return;
    setDraft(text);
    nextCaret.current = start + emoji.length;
    setCaret(start + emoji.length);
  };

  // The picture goes out as soon as it is chosen. The panel stays open until it is compressed, uploaded and sent, then closes.
  const onPickImage = async (file: File | undefined) => {
    if (!file || !activeConv || attaching) return;
    setFavError(null);
    setImageBusy(true);
    try {
      await sendImage(activeConv, file);
    } catch (e) {
      setFavError(e instanceof ImageError ? (e.message === "unreadable" ? a.imageUnreadable : a.imageFailed) : e instanceof ApiError ? errorOf(a, e) : a.imageFailed);
    } finally {
      setImageBusy(false);
      setPanel(null);
    }
  };
  // A file goes out as soon as it is chosen. A picture goes as a picture message, as from the picture button; one this browser cannot
  // draw, and every other file, goes as it is, and one that is too big for that is refused before it is read.
  const onPickFile = async (file: File | undefined) => {
    if (!file || !activeConv || attaching) return;
    setFavError(null);
    setFileBusy(true);
    try {
      if (isPicture(file)) {
        try {
          await sendImage(activeConv, file);
          return;
        } catch (e) {
          if (!(e instanceof ImageError && e.message === "unreadable")) throw e;
          if (!fitsFile(file.size)) {
            setFavError(a.imageUnreadable);
            return;
          }
        }
      }
      if (!fitsFile(file.size)) {
        setFavError(file.size > 0 ? a.fileTooBig : a.fileEmpty);
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await file.arrayBuffer());
      } catch {
        setFavError(a.fileUnreadable); // a folder, or a file that is gone
        return;
      }
      await sendFile(activeConv, file.name, bytes);
    } catch (e) {
      setFavError(e instanceof ImageError ? a.imageFailed : e instanceof ApiError ? errorOf(a, e) : a.fileFailed);
    } finally {
      setFileBusy(false);
      setPanel(null);
    }
  };
  const mediaOn = !filesOff;
  const micOn = mediaOn && voiceSupported();
  const canDrop = mediaOn && canSend && !selecting && !isOfficial && !attaching;
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const firstImage = (files: ArrayLike<File> | undefined): File | undefined => Array.from(files ?? []).find(isPicture);
  const offer = (file: File) => {
    setFavError(null);
    if (isPicture(file) || fitsFile(file.size)) setPending(file);
    else setFavError(file.size > 0 ? a.fileTooBig : a.fileEmpty);
  };
  // Any file dragged over the chat is taken over by the page (never opened by the browser, which would leave the chat); whether it is accepted is decided here.
  const dropHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setDragging(canDrop);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = canDrop ? "copy" : "none";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (!canDrop) return;
      // A picture is taken as a picture (and shrunk); anything else is sent as it is.
      const file = firstImage(e.dataTransfer.files) ?? e.dataTransfer.files[0];
      if (file) offer(file);
    },
  };
  const confirmImage = () => {
    const file = pending;
    setPending(null);
    if (!file) return;
    void onPickFile(file);
  };
  confirmRef.current = confirmImage;

  const submit = () => {
    if (!draft.trim() || length > maxChars || !canSend) return;
    void sendText(activeConv, draft);
    setDraft("");
    setCaret(0);
  };
  // The number a message is stored under, for the test switch; a message still on its way has none yet.
  const numberOf = (m: Msg) => msgNumbers && m.seq > 0 && <b className="ch-seq">#{m.seq}</b>;
  const favId = (m: Msg) => `${activeConv}.${m.id}`.slice(0, 70);

  return (
    <section className="ch-conv" aria-label={title} {...dropHandlers}>
      <MessagePopup />
      {dragging && (
        <div className="ch-dropzone" aria-hidden="true">
          {a.dropHere}
        </div>
      )}
      <header className="ch-conv-head">
        <button type="button" className="ch-icon ch-only-mobile" aria-label={a.back} onClick={() => go(PATH.home)}>
          <ArrowLeft size={22} />
        </button>
        {!isOfficial && (group || (contact && !contact.deleted)) ? (
          <button type="button" className="ch-avatar-btn" aria-label={title} onClick={() => setInfo(true)}>
            <Avatar userId={contact?.userId ?? group!.id} size={36} admin={contact?.role === "admin"} />
          </button>
        ) : (
          <Avatar userId={isOfficial ? "official" : (contact?.userId ?? group!.id)} size={36} admin={contact?.role === "admin"} />
        )}
        <div className="ch-row-text">
          <div className="ch-row-title ch-name-line">
            <Marquee>{title}</Marquee>
            {contact && <TitleBadge userId={contact.userId} role={contact.role} />}
          </div>
          <div className="ch-hint">{isOfficial ? a.officialNote : group ? a.memberCount(group.members.length) : a.encryptedNote}</div>
          {msgNumbers && <div className="ch-hint ch-convid">ID {activeConv}</div>}
        </div>
        {canCall && contact && !contact.deleted && !isOfficial && (
          <button type="button" className="ch-icon" aria-label={a.call.start} disabled={inCall} onClick={() => void startCall(contact.userId)}>
            <Phone size={20} />
          </button>
        )}
        {!isOfficial && (group || (contact && !contact.deleted)) && (
          <button type="button" className="ch-icon" aria-label={group ? a.groupInfo : a.contactInfo} onClick={() => setInfo(true)}>
            <Info size={20} />
          </button>
        )}
      </header>

      <div
        className={"ch-messages" + (selecting ? " ch-selecting" : "") + (box ? " ch-dragging" : "") + (msgNumbers ? " ch-numbered" : "")}
        ref={listRef}
        onScroll={(e) => {
          pinUpdateRef.current();
          if (e.currentTarget.scrollTop < 60) pageOlder();
        }}
        onPointerDown={dragStart}
        onPointerMove={dragMove}
        onPointerUp={dragEnd}
        onPointerCancel={dragEnd}
      >
        <div className="ch-pin" ref={pinRef} aria-hidden="true">
          {pinLabel && <div className="ch-day ch-pin-pill">{pinLabel}</div>}
        </div>
        {box && <div className="ch-marquee" style={{ left: box.x, top: box.y, width: box.w, height: box.h }} aria-hidden="true" />}
        <div className="ch-retention">{a.retentionTop(retentionDays)}</div>
        {more && (
          <div className="ch-more-spin" role="status" aria-label={a.working}>
            {loadingOlder ? <span className="ch-spinner" /> : <button type="button" className="ch-more" onClick={pageOlder}>{a.loadOlder}</button>}
          </div>
        )}
        {favError && <div className="ch-notice">{favError}</div>}
        {contact?.deleted && <div className="ch-notice">{a.contactDeleted}</div>}
        {!keyOk && !isOfficial && !contact?.deleted && <div className="ch-notice">{contact ? a.keyMissingHint : a.keyMissing}</div>}
        {visible.map((m, i) => {
          const prev = visible[i - 1];
          const newDay = !prev || dayKey(prev.time) !== dayKey(m.time);
          const fav = favorites.some((f) => f.id === favId(m));
          return (
            <Fragment key={`${m.senderId}.${m.id}`}>
              {newDay && <div className="ch-day" data-day-t={m.time}>{formatDay(m.time, now, lang, { today: a.today, yesterday: a.yesterday })}</div>}
              {m.deleted ? (
                <div className="ch-system" role="note" data-lost="deleted">
                  {numberOf(m)}
                  <Trash2 size={16} aria-hidden="true" />
                  <strong>{a.messageDeleted}</strong>
                  <span>
                    {shownOf(m)} · {formatClock(m.time, lang)}
                  </span>
                </div>
              ) : m.kind !== undefined ? (
                // An official message is never decrypted. It can be selected and deleted like any other, and a card can be tapped.
                <div
                  className={"ch-msgrow ch-official" + (selecting && deletable.has(m.seq) ? " ch-pickable" : "") + (picked.has(m.seq) && deletable.has(m.seq) ? " ch-picked" : "")}
                  data-seq={m.seq > 0 ? m.seq : undefined}
                  onPointerDown={(e) => beginPress(e, m.seq)}
                  onPointerMove={movePress}
                  onPointerUp={cancelPress}
                  onPointerCancel={cancelPress}
                  onPointerLeave={cancelPress}
                  onContextMenu={(e) => {
                    if (!isWide() && deletable.has(m.seq)) e.preventDefault();
                  }}
                  onClick={() => {
                    if (swallowClick.current) swallowClick.current = false;
                    else if (selecting) toggle(m.seq);
                  }}
                >
                  {selecting && deletable.has(m.seq) && (
                    <button type="button" role="checkbox" aria-checked={picked.has(m.seq)} aria-label={`${formatClock(m.time, lang)}`} className="ch-check">
                      {picked.has(m.seq) && <Check size={16} aria-hidden="true" />}
                    </button>
                  )}
                  {numberOf(m)}
                  <OfficialMessage m={m} selecting={selecting} />
                </div>
              ) : !m.payload ? (
                // A destroyed or unverifiable message is a full-width system card with an icon, which no message text can imitate (text only ever appears in a bubble).
                <div className="ch-system" role="note" data-lost={m.lost ?? "unverified"}>
                  {numberOf(m)}
                  {m.lost === "destroyed" ? <ShieldOff size={16} aria-hidden="true" /> : <ShieldAlert size={16} aria-hidden="true" />}
                  <strong>{m.lost === "destroyed" ? a.undecryptable : a.unverified}</strong>
                  <span>
                    {shownOf(m)} · {formatClock(m.time, lang)}
                  </span>
                </div>
              ) : (
              <div
                className={"ch-msgrow" + (m.mine ? " ch-mine" : "") + (selecting && deletable.has(m.seq) ? " ch-pickable" : "") + (picked.has(m.seq) && deletable.has(m.seq) ? " ch-picked" : "")}
                data-seq={m.seq > 0 ? m.seq : undefined}
                onPointerDown={(e) => beginPress(e, m.seq)}
                onPointerMove={movePress}
                onPointerUp={cancelPress}
                onPointerCancel={cancelPress}
                onPointerLeave={cancelPress}
                onContextMenu={(e) => {
                  if (!isWide() && deletable.has(m.seq)) e.preventDefault();
                }}
                onClick={(e) => {
                  if (swallowClick.current) swallowClick.current = false;
                  else if (selecting) toggle(m.seq);
                  else tapMessage(e, m);
                }}
              >
                {selecting && deletable.has(m.seq) ? (
                  <button type="button" role="checkbox" aria-checked={picked.has(m.seq)} aria-label={`${formatClock(m.time, lang)}`} className="ch-check">
                    {picked.has(m.seq) && <Check size={16} aria-hidden="true" />}
                  </button>
                ) : group && !m.mine ? (
                  <button type="button" className="ch-avatar-btn" aria-label={shownOf(m)} onClick={() => mentionSender(mentionNameOf(m.senderId) ?? nameOf(m))}>
                    <Avatar userId={m.senderId} size={32} admin={m.role === "admin"} />
                  </button>
                ) : contact && !contact.deleted && !m.mine ? (
                  <button type="button" className="ch-avatar-btn" aria-label={contactLabel(contact)} onClick={() => setInfo(true)}>
                    <Avatar userId={m.senderId} size={32} admin={m.role === "admin"} />
                  </button>
                ) : (
                  <Avatar userId={m.senderId} size={32} admin={m.role === "admin"} />
                )}
                <div className={"ch-msg" + (m.mine ? " ch-mine" : "") + (m.payload ? "" : " ch-gone") + (m.payload?.k === "image" ? " ch-has-image" : "")}>
                  {numberOf(m)}
                  {!m.mine && group && (
                    <div className="ch-sender ch-name-line">
                      <Marquee>{labelOf(m.senderId, whoOf(m))}</Marquee>
                      <TitleBadge userId={m.senderId} role={m.role} />
                    </div>
                  )}
                  {m.payload?.k === "text" ? (
                    <div className={"ch-text" + (bigEmojiCount(m.payload.text) ? ` ch-emoji-${bigEmojiCount(m.payload.text)}` : "")}>
                      <MessageText text={m.payload.text} handles={memberHandles} me={me.handle} onLink={openLink} />
                    </div>
                  ) : m.payload?.k === "voice" ? (
                    <VoiceBubble conv={activeConv} m={m} />
                  ) : m.payload?.k === "call" ? (
                    <CallBubble m={m} />
                  ) : m.payload?.k === "file" ? (
                    <FileBubble conv={activeConv} m={m} disabled={selecting} />
                  ) : m.payload?.k === "image" ? (
                    <ImageBubble conv={activeConv} m={m} onOpen={(url, w, h, upgrade) => !selecting && openViewer(url, w, h, upgrade)} />
                  ) : (
                    <div className="ch-text ch-gone-text">{a.undecryptable}</div>
                  )}
                  <div className="ch-meta">
                    {m.status === "sending" && <span>{a.sending}</span>}
                    {m.status === "failed" && (
                      <button type="button" className="ch-bad ch-resend" onClick={() => void resendMessage(activeConv, m.id)}>
                        {a.failed} · {a.resend}
                      </button>
                    )}
                    <span>{formatClock(m.time, lang)}</span>
                    {m.mine && deliveryOf(m, reads[activeConv] ?? 0) === "sent" && <Check size={14} aria-label={a.sentLabel} />}
                    {m.mine && deliveryOf(m, reads[activeConv] ?? 0) === "read" && <Eye size={14} aria-label={a.readLabel} />}
                    {(m.payload?.k === "text" || (m.payload?.k === "voice" && m.payload.voice.id !== "") || (m.payload?.k === "image" && m.payload.image.id !== "") || (m.payload?.k === "file" && m.payload.file.id !== "")) && (
                      <button
                        type="button"
                        className={"ch-star" + (fav ? " ch-on" : "")}
                        aria-pressed={fav}
                        aria-busy={favBusy.has(favId(m))}
                        disabled={favBusy.has(favId(m))}
                        aria-label={fav ? a.unfavorite : a.favorite}
                        onClick={() => {
                          const id = favId(m);
                          if (favBusy.has(id)) return;
                          setFavError(null);
                          setFavBusy((b) => new Set(b).add(id));
                          void (fav ? removeFavorite(id) : addFavorite(activeConv, m, nameOf(m)))
                            .catch((e) => setFavError(errorOf(a, e)))
                            .finally(() =>
                              setFavBusy((b) => {
                                const next = new Set(b);
                                next.delete(id);
                                return next;
                              }),
                            );
                        }}
                      >
                        {favBusy.has(favId(m)) ? <span className="ch-spinner ch-spinner-sm" aria-hidden="true" /> : <Star size={14} fill={fav ? "currentColor" : "none"} />}
                      </button>
                    )}
                  </div>
                </div>
              </div>
              )}
            </Fragment>
          );
        })}
      </div>

      {selecting ? (
        <footer className="ch-composer ch-selectbar">
          <button type="button" className="ch-secondary" onClick={stopSelecting}>
            {a.cancel}
          </button>
          <span className="ch-hint ch-select-count" role="status">
            {a.selectedCount(chosen.length)}
          </span>
          <button type="button" className="ch-danger ch-btn-icon" disabled={chosen.length === 0 || deleting} onClick={() => setConfirming(true)}>
            <Trash2 size={18} aria-hidden="true" />
            {a.deleteSelected}
          </button>
        </footer>
      ) : isOfficial ? (
        <footer className="ch-composer ch-readonly">
          <span className="ch-hint">{a.officialReadonly}</span>
        </footer>
      ) : (
      <footer className="ch-composer">
        <input
          ref={fileRef}
          type="file"
          accept="image/*,.heic,.heif"
          hidden
          tabIndex={-1}
          aria-hidden="true"
          data-testid="image-input"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = ""; // choosing the same picture again must fire again
            void onPickImage(file);
          }}
        />
        <input
          ref={anyFileRef}
          type="file"
          hidden
          tabIndex={-1}
          aria-hidden="true"
          data-testid="file-input"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            void onPickFile(file);
          }}
        />
        {open && (
          <ul className="ch-suggest" role="listbox" aria-label={a.mentionSuggestions}>
            {options.map((h, i) => (
              <li key={h} role="option" aria-selected={i === pick}>
                <button
                  type="button"
                  className={"ch-suggest-item" + (i === pick ? " ch-active" : "")}
                  // pointerdown, not click: the textarea must not lose focus (and the list must not vanish) before the pick lands
                  onPointerDown={(e) => {
                    e.preventDefault();
                    choose(h);
                  }}
                >
                  <Avatar userId={group!.members.find((x) => (x.alias ?? x.handle) === h)?.userId ?? h} size={24} admin={group!.members.find((x) => (x.alias ?? x.handle) === h)?.role === "admin"} />@{h}
                </button>
              </li>
            ))}
          </ul>
        )}
        {!recording && (
        <textarea
          ref={inputRef}
          className="ch-input"
          rows={1}
          value={draft}
          disabled={!canSend}
          placeholder={mutedNote ?? a.placeholder}
          aria-label={mutedNote ?? a.placeholder}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setDraft(e.target.value);
            setCaret(e.target.selectionStart);
            setDismissed(false);
            setPick(0);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onPaste={(e) => {
            if (!canDrop) return;
            // A copied file may come with its name as text: only text with no picture and no file pastes as usual.
            const file = firstImage(e.clipboardData.files) ?? (e.clipboardData.getData?.("text/plain") ? undefined : e.clipboardData.files?.[0]);
            if (!file) return;
            e.preventDefault();
            offer(file);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (open) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setPick((p) => (p + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                choose(options[pick] ?? options[0]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissed(true);
                return;
              }
            }
            if ((e.key === "Enter" && !e.shiftKey) || isAltS(e)) {
              e.preventDefault();
              if (isAltS(e)) keepMenuClosed();
              submit();
            }
          }}
        />
        )}
        <VoiceComposer key={activeConv} conv={activeConv} disabled={!canSend} onBusy={setRecording} onError={setFavError} controlRef={micRef} />
        {!recording && (
        <div className="ch-composer-side">
          {length > maxChars * 0.8 && <span className={length > maxChars ? "ch-bad ch-hint" : "ch-hint"}>{a.charCount(length, maxChars)}</span>}
          <div className="ch-emoji-wrap" ref={emojiRef}>
            {panel === "emoji" && (
              <div className="ch-emoji-panel" role="group" aria-label={a.emoji}>
                {EMOJIS.map((e) => (
                  <button
                    key={e}
                    type="button"
                    className="ch-emoji-item"
                    // pointerdown + preventDefault: the textarea keeps its focus, so the keyboard does not flicker
                    onPointerDown={(ev) => {
                      ev.preventDefault();
                      insertEmoji(e);
                    }}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        insertEmoji(e);
                      }
                    }}
                  >
                    {e}
                  </button>
                ))}
              </div>
            )}
            {panel === "menu" && mediaOn && (
              <div className="ch-emoji-panel ch-plus-menu" role="group" aria-label={a.more}>
                {mediaOn && (
                  // The picker opens from this tap itself (a browser only allows that from a user's action); the panel closes when the picture is sent.
                  <button type="button" className="ch-plus-item" aria-label={a.imagePick} aria-busy={imageBusy} disabled={attaching} onClick={() => fileRef.current?.click()}>
                    {imageBusy ? <span className="ch-spinner" aria-hidden="true" /> : <ImageIcon size={26} aria-hidden="true" />}
                    <span>{a.imageShort}</span>
                  </button>
                )}
                {mediaOn && (
                  <button type="button" className="ch-plus-item" aria-label={a.filePick} aria-busy={fileBusy} disabled={attaching} onClick={() => anyFileRef.current?.click()}>
                    {fileBusy ? <span className="ch-spinner" aria-hidden="true" /> : <Paperclip size={26} aria-hidden="true" />}
                    <span>{a.fileShort}</span>
                  </button>
                )}
                {micOn && (
                  <button
                    type="button"
                    className="ch-plus-item"
                    aria-label={a.voiceRecord}
                    onPointerDown={(ev) => ev.preventDefault()}
                    onClick={() => {
                      setPanel(null);
                      micRef.current?.start();
                    }}
                  >
                    <Mic size={26} aria-hidden="true" />
                    <span>{a.voiceShort}</span>
                  </button>
                )}
              </div>
            )}
            <button
              type="button"
              className="ch-icon"
              aria-label={a.emoji}
              aria-expanded={panel === "emoji"}
              disabled={!canSend}
              onPointerDown={(ev) => ev.preventDefault()}
              onClick={() => !attaching && setPanel((p) => (p === "emoji" ? null : "emoji"))}
            >
              <Smile size={24} />
            </button>
            {mediaOn && (
              <button
                type="button"
                // On a phone it makes room while there is text in the box.
                className={"ch-icon" + (draft ? " ch-plus-typing" : "")}
                aria-label={a.more}
                aria-expanded={panel === "menu"}
                disabled={!canSend}
                onPointerDown={(ev) => ev.preventDefault()}
                onClick={() => !attaching && setPanel((p) => (p === "menu" ? null : "menu"))}
              >
                <Plus size={26} />
              </button>
            )}
          </div>
          <button type="button" className="ch-send" aria-label={a.send} disabled={!draft.trim() || length > maxChars || !canSend} onClick={submit}>
            <Send size={20} />
          </button>
        </div>
        )}
      </footer>
      )}
      {confirming && (
        <Modal title={a.deleteTitle} onClose={() => !deleting && setConfirming(false)} closeLabel={a.close}>
          <p>{a.deleteBody(chosen.length)}</p>
          <p className="ch-hint">{a.deleteWarn}</p>
          <button type="button" className="ch-danger ch-btn-icon" disabled={deleting} aria-busy={deleting} onClick={confirmDelete}>
            {deleting ? <span className="ch-spinner" aria-hidden="true" /> : <Trash2 size={18} aria-hidden="true" />}
            {a.deleteConfirm}
          </button>
          <button type="button" className="ch-secondary" disabled={deleting} onClick={() => setConfirming(false)}>
            {a.cancel}
          </button>
        </Modal>
      )}
      {pending && (
        <Modal title={isPicture(pending) ? a.imageConfirmTitle : a.fileConfirmTitle} onClose={() => setPending(null)} closeLabel={a.close}>
          {isPicture(pending) ? (
            pendingUrl && <img className="ch-image-confirm" src={pendingUrl} alt="" />
          ) : (
            <p className="ch-file ch-file-confirm">
              <FileText size={28} className="ch-file-icon" aria-hidden="true" />
              <span className="ch-file-text">
                <span className="ch-file-name">{pending.name}</span>
                <span className="ch-file-size">{formatBytes(pending.size)}</span>
              </span>
            </p>
          )}
          <button type="button" className="ch-primary" data-autofocus onClick={confirmImage}>
            {a.imageConfirmSend}
          </button>
          <button type="button" className="ch-secondary" onClick={() => setPending(null)}>
            {a.cancel}
          </button>
        </Modal>
      )}
      {viewer && <ImageViewer url={viewer.url} w={viewer.w} h={viewer.h} onClose={closeViewer} />}
      {info && group && <GroupInfo group={group} onClose={() => setInfo(false)} />}
      {info && contact && !contact.deleted && <ContactInfo contact={contact} onClose={() => setInfo(false)} />}
      {link && (
        <Modal title={a.linkTitle} onClose={() => setLink(null)} closeLabel={a.close}>
          <p className="ch-hint">{a.linkWarn}</p>
          <p className="ch-link-target">{link}</p>
          <button
            type="button"
            className="ch-primary"
            onClick={() => {
              window.open(link, "_blank", "noopener,noreferrer");
              setLink(null);
            }}
          >
            {a.linkOpen}
          </button>
          <button type="button" className="ch-secondary" onClick={() => setLink(null)}>
            {a.cancel}
          </button>
        </Modal>
      )}
    </section>
  );
}
