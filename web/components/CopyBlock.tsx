"use client";
import { useState } from "react";
import { Check, Copy } from "./icons";

/** Code block with a copy button. `children` is the highlighted rendering; `text` is what gets copied. */
export function CopyBlock({ text, children, label }: { text: string; children: React.ReactNode; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="code">
      <pre>{children}</pre>
      <button
        type="button" className="copy" data-done={done} aria-label={done ? "Copied" : `Copy ${label}`}
        onClick={async () => {
          try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1600); } catch { /* clipboard blocked */ }
        }}
      >
        {done ? <Check /> : <Copy />}
      </button>
    </div>
  );
}
