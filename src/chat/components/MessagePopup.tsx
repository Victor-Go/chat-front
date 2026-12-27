import { X } from "lucide-react";
import { OFFICIAL_ID } from "../avatar";
import { PATH, go } from "../route";
import { contactLabel, nameText, patch, useChat } from "../store";
import { stripControls } from "../text";
import { useLang } from "../useChat";
import { callText } from "./CallBubble";
import { officialText } from "./OfficialMessage";
import { Avatar } from "./ui";

/** The message that just arrived in another chat: who wrote it and what it says. A tap opens that chat. */
export function MessagePopup() {
  const { a } = useLang();
  const popup = useChat((s) => s.popup);
  const { contacts, groups, official, activeConv } = useChat();
  if (!popup || popup.conv === activeConv) return null;
  const { conv, msg } = popup;
  const group = groups.find((g) => g.id === conv);
  const isOfficial = conv === official;
  // In a group the sender is the one shown; a sender who is also my contact goes by the name I know them by (with my nickname).
  const contact = contacts.find((c) => (group ? c.userId === msg.senderId : c.convId === conv));
  // The chat is gone (removed, or I left the group): nothing to open.
  if (!group && !isOfficial && !contact) return null;
  const member = group?.members.find((x) => x.userId === msg.senderId);
  const name = isOfficial ? a.officialTitle : contact ? contactLabel(contact) : member ? nameText(member.handle, member.aliased) : group!.name;
  const p = msg.payload;
  const body = isOfficial
    ? (officialText(a, msg.kind, msg.data) ?? (msg.kind === "card" ? a.cardTitle : a.officialUnknown))
    : p?.k === "text"
      ? stripControls(p.text)
      : p?.k === "voice"
        ? a.voiceMessage
        : p?.k === "image"
          ? a.imageMessage
          : p?.k === "file"
            ? `${a.fileMessage} ${p.file.name}`
            : p?.k === "call"
            ? callText(a, p.call, false)
            : a.undecryptable;
  const open = () => {
    patch({ popup: null });
    go(group ? PATH.group : PATH.conversation, conv);
  };
  return (
    <div className="ch-popup" role="status">
      <button type="button" className="ch-popup-open" onClick={open}>
        <Avatar userId={isOfficial ? OFFICIAL_ID : msg.senderId} size={52} admin={!isOfficial && msg.role === "admin"} />
        <span className="ch-row-text">
          <span className="ch-popup-name">
            {name}
            {group && name !== group.name && <span className="ch-hint"> · {group.name}</span>}
          </span>
          <span className="ch-popup-body">{body}</span>
        </span>
      </button>
      <button type="button" className="ch-popup-close" aria-label={a.close} onClick={() => patch({ popup: null })}>
        <X size={16} strokeWidth={2.5} aria-hidden="true" />
      </button>
    </div>
  );
}
