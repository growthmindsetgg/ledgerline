/** Saving the company's auditor key somewhere safe, and pasting it back in another browser. */
import { useEffect, useState } from "react";
import { auditorKeyFile, auditorKeyText, restoreAuditorKey } from "../lib/auditor-key";
import type { WorkspaceInfo } from "../lib/session";
import { Button, Field, Input, Notice, useAction, useToast } from "./ui";

/** The one warning that goes with the key, wherever it can be copied. */
export const KEY_WARNING = "This key can read your company's confidential amounts. Keep it private. Ledgerline can't recover it.";

/** Copy and Download. The key itself isn't shown. */
export function AuditorKeyCopies({ company, secret }: { company: string; secret: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(h);
  }, [copied]);
  const copy = useAction(async () => {
    try {
      await navigator.clipboard.writeText(auditorKeyText(secret));
    } catch {
      throw new Error("Your browser didn't allow copying. Choose Download instead.");
    }
    setCopied(true);
  });
  const download = () => {
    const url = URL.createObjectURL(new Blob([auditorKeyFile(company, secret)], { type: "text/plain" }));
    Object.assign(document.createElement("a"), { href: url, download: `${company} auditor key.txt` }).click();
    URL.revokeObjectURL(url);
  };
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="quiet" className="max-sm:min-h-11" onClick={() => void copy.run()}>{copied ? "Copied" : "Copy key"}</Button>
        <Button type="button" variant="quiet" className="max-sm:min-h-11" onClick={download}>Download</Button>
      </div>
      {copy.error && <div className="mt-3"><Notice tone="error">{copy.error}</Notice></div>}
    </>
  );
}

/** Paste a saved key. It is checked against the company's public key on Stellar before it is stored. */
export function AuditorKeyPaste({ address, workspace, onSaved }: { address: string; workspace: WorkspaceInfo; onSaved: () => void }) {
  const toast = useToast();
  const [text, setText] = useState("");
  const save = useAction(async () => {
    await restoreAuditorKey(address, workspace, text);
    setText("");
    toast({ text: "Auditor key saved in this browser." });
    onSaved();
  });
  return (
    <form
      noValidate
      className="max-w-xl"
      onSubmit={(e) => {
        e.preventDefault();
        void save.run();
      }}
    >
      <Field label="Saved auditor key" error={save.error} hint="Checked in this browser. It is never sent to Ledgerline.">
        <Input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            save.setError(null);
          }}
          placeholder="Paste the key"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          disabled={save.busy}
        />
      </Field>
      <Button className="mt-3" busy={save.busy} disabled={!text.trim()}>Save key</Button>
    </form>
  );
}
