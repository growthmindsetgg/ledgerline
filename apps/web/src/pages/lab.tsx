import { useState } from "react";
import { Button, PageHeader, TxLink } from "../components/ui";
import { runLab } from "../lib/lab";

/** /lab: the in-browser self-test (every proof made in this tab). */
export function Lab() {
  const [log, setLog] = useState<{ line: string; tx?: string | null }[]>([]);
  const [running, setRunning] = useState(false);
  async function run() {
    setRunning(true);
    setLog([]);
    try {
      await runLab((line, tx) => setLog((l) => [...l, { line, tx }]));
    } catch (e) {
      setLog((l) => [...l, { line: `FAILED: ${(e as Error).message}` }]);
    } finally {
      setRunning(false);
    }
  }
  return (
    <div className="mx-auto max-w-3xl px-6 py-12">
      <PageHeader title="Browser self-test" lede="Creates a throwaway company on testnet and runs register, deposit, transfer and withdraw with proofs made in this tab, then decrypts the history as the auditor. About two minutes." />
      <Button id="run" onClick={run} busy={running}>Run self-test</Button>
      <ol id="log" className="mt-6 space-y-1 text-sm">
        {log.map((l, i) => <li key={i}>{l.line} {l.tx && <TxLink hash={l.tx} />}</li>)}
      </ol>
    </div>
  );
}
