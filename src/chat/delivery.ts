export type Delivery = "sending" | "failed" | "sent" | "read";

/**
 * What to show next to one of my messages: sending, failed, a check (the server has it) or an eye (someone else has read it: the other person in a 1:1 chat,
 * any one member in a group; the server's peerRead already says which).
 */
export function deliveryOf(msg: { status: "sending" | "sent" | "failed"; seq: number }, peerRead: number): Delivery {
  if (msg.status !== "sent") return msg.status;
  return msg.seq > 0 && msg.seq <= peerRead ? "read" : "sent";
}
