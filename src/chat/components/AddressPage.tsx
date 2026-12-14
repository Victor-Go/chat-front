import { useState } from "react";
import { getConfig } from "../config";
import { makeEndpointText, type MakeResult } from "../net/endpoints";
import { useLang } from "../useChat";
import { ErrorBanner, FormRow, Group, Page, Row } from "./ios";
import { NO_AUTOFILL } from "./noAutofill";

/**
 * Makes the line that moves the phone app to new server addresses. The operator's private key is read from their file, used in this page
 * and dropped: it is not stored and nothing is sent to any server.
 */
export function AddressPage({ onBack }: { onBack: () => void }) {
  const { a } = useLang();
  const t = a.manage.address;
  const [api, setApi] = useState(() => getConfig().api.join("\n"));
  const [ws, setWs] = useState(() => getConfig().ws.join("\n"));
  const [key, setKey] = useState("");
  const [result, setResult] = useState<MakeResult | null>(null);
  const [copied, setCopied] = useState(false);

  const make = async () => {
    setCopied(false);
    setResult(await makeEndpointText({ api, ws, privateKey: key }));
  };
  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  const edit = (set: (v: string) => void) => (v: string) => {
    set(v);
    setResult(null);
  };

  return (
    <Page title={t.title} onBack={onBack} backLabel={a.manage.title}>
      <Group header={t.api} footer={t.oneEach}>
        <FormRow>
          <textarea className="ios-mono" rows={4} aria-label={t.api} value={api} onChange={(e) => edit(setApi)(e.target.value)} {...NO_AUTOFILL} />
        </FormRow>
      </Group>
      <Group header={t.ws} footer={t.oneEach}>
        <FormRow>
          <textarea className="ios-mono" rows={4} aria-label={t.ws} value={ws} onChange={(e) => edit(setWs)(e.target.value)} {...NO_AUTOFILL} />
        </FormRow>
      </Group>
      <Group header={t.key} footer={t.keyHint}>
        <FormRow>
          <input type="file" aria-label={t.key} accept=".pem" onChange={(e) => void e.target.files?.[0]?.text().then(edit(setKey))} />
        </FormRow>
      </Group>
      {result && !result.ok && <ErrorBanner>{t.errors[result.why]}</ErrorBanner>}
      <Group>
        <Row title={t.make} center disabled={!key} onClick={make} />
      </Group>
      {result?.ok && (
        <Group header={t.line} footer={t.lineHint}>
          <FormRow>
            <textarea className="ios-mono" rows={6} readOnly aria-label={t.line} value={result.text} onFocus={(e) => e.target.select()} />
          </FormRow>
          <Row title={copied ? t.copied : t.copy} center onClick={() => copy(result.text)} />
        </Group>
      )}
    </Page>
  );
}
