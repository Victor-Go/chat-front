import { useState } from "react";
import { appMessages } from "../i18nApp";
import { useLangStore } from "../lang";
import { isIOS } from "../userAgent";

/** Shown in place of the whole page inside WeChat's own browser: the person opens the page in the phone's browser instead. */
export function OpenInBrowser() {
  const m = appMessages[useLangStore((s) => s.lang)];
  const [copied, setCopied] = useState(false);
  const step = isIOS(navigator.userAgent) ? m.wechatStepIos : m.wechatStepAndroid;
  const copy = () => {
    navigator.clipboard?.writeText(location.href).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="ch-cover ch-outside" role="dialog" aria-modal="true">
      <strong>{m.wechatTitle}</strong>
      <span>{step}</span>
      <button type="button" className="ch-primary" onClick={copy}>
        {copied ? m.wechatCopied : m.wechatCopy}
      </button>
    </div>
  );
}
