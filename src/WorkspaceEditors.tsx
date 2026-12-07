import { useRef, useState } from "react";
import { err } from "./types";

export function InlineTitleInput({
  title,
  className = "",
  save,
  cancel,
  onError,
}: {
  title: string;
  className?: string;
  save: (value: string) => Promise<void>;
  cancel: () => void;
  onError?: (message: string) => void;
}) {
  const [value, setValue] = useState(title);
  const [busy, setBusy] = useState(false);
  const done = useRef(false);

  async function commit() {
    if (done.current || busy) return;
    const normalized = value.trim().replace(/\s+/g, " ");
    const prev = title.trim().replace(/\s+/g, " ");
    if (!normalized || normalized === prev) {
      done.current = true;
      cancel();
      return;
    }
    done.current = true;
    setBusy(true);
    try {
      await save(normalized);
      cancel();
    } catch (e) {
      done.current = false;
      onError?.(err(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <input
      type="text"
      autoFocus
      aria-label="Titolo della conversazione"
      maxLength={160}
      className={className}
      value={value}
      readOnly={busy}
      onFocus={(event) => event.target.select()}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopImmediatePropagation();
          done.current = true;
          cancel();
        }
      }}
    />
  );
}
