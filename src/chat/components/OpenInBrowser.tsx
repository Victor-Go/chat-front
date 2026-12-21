import { useState } from "react";
import { appMessages } from "../i18nApp";
import { useLangStore } from "../lang";

/** Shown in place of the whole page inside an app's own browser: the person opens the page in Edge or Chrome instead. */
export function OpenInBrowser({ app }: { app: string }) {
  const m = appMessages[useLangStore((s) => s.lang)];
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(location.href).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="ch-cover ch-outside" role="dialog" aria-modal="true">
      <strong>{m.inAppTitle}</strong>
      <span>{m.inAppBody}</span>
      <button type="button" className="ch-primary" onClick={copy}>
        {copied ? m.inAppCopied : m.inAppCopy}
      </button>
      <span>{m.inAppAlt}</span>
      <small>{app ? m.inAppDetected(m.inAppName(app)) : m.inAppDetectedOther}</small>
    </div>
  );
}
