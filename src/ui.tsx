import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Select from "@radix-ui/react-select";
import { AlertTriangle, Check, ChevronDown, X } from "lucide-react";

export function IconButton({
  label,
  children,
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={"icon-btn " + className}
      aria-label={label}
      title={label}
      {...props}
    >
      {children}
    </button>
  );
}

export function Picker({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  options: Record<string, string>;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <Select.Root value={value} onValueChange={onChange} disabled={disabled}>
      <Select.Trigger className="picker" aria-label={label} title={label}>
        <Select.Value />
        <Select.Icon>
          <ChevronDown size={13} />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="choices" position="popper" sideOffset={6}>
          <Select.Viewport>
            {Object.entries(options).map(([v, l]) => (
              <Select.Item key={v} value={v} className="choice">
                <Select.ItemText>{l}</Select.ItemText>
                <Select.ItemIndicator>
                  <Check size={14} />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

export function Modal({
  title,
  description,
  children,
  onClose,
  wide = false,
  sheet = false,
  className = "",
  icon,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  sheet?: boolean;
  className?: string;
  icon?: ReactNode;
}) {
  const [opener] = useState(() => document.activeElement);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <div className="dialog-layer">
          <Dialog.Overlay className="shade" />
          <Dialog.Content
            className={`modal${wide ? " wide" : ""}${sheet ? " sheet" : ""} ${className}`.trim()}
            {...(!description && { "aria-describedby": undefined })}
            onOpenAutoFocus={(event) => {
              const field = (event.target as HTMLElement).querySelector<HTMLElement>("[data-dialog-focus]");
              if (field) { event.preventDefault(); field.focus(); }
            }}
            onEscapeKeyDown={(event) => {
              if ((event.target as HTMLElement | null)?.closest(".session-inline-input, .title-inline-input")) {
                event.preventDefault();
              }
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              const active = document.activeElement;
              if (opener instanceof HTMLElement && opener.isConnected &&
                  (!active || active === document.body)) {
                opener.focus();
              }
            }}
          >
            <header>
              <div>
                <Dialog.Title>{icon && <span className="dialog-glyph" aria-hidden="true">{icon}</span>}{title}</Dialog.Title>
                {description && <Dialog.Description className="modal-description">{description}</Dialog.Description>}
              </div>
              <Dialog.Close asChild>
                <button type="button" className="icon-btn" aria-label="Chiudi">
                  <X size={19} />
                </button>
              </Dialog.Close>
            </header>
            <div className="modal-body">{children}</div>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = "Elimina",
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  message: string;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal title={title} onClose={() => { if (!busy) onCancel(); }}>
      <div className="confirm-box">
        <span className="confirm-icon">
          <AlertTriangle size={20} />
        </span>
        <p>{message}</p>
      </div>
      <footer className="actions">
        <button type="button" className="outline" data-dialog-focus disabled={busy} onClick={onCancel}>
          Annulla
        </button>
        <button type="button" className="danger-btn" disabled={busy} onClick={onConfirm}>
          {busy ? "Eliminazione…" : confirmLabel}
        </button>
      </footer>
    </Modal>
  );
}

/**
 * Barra di avanzamento riutilizzabile: `ratio` null significa lavoro in corso
 * di cui non si conosce ancora la durata (barra indeterminata).
 */
export function ProgressTrack({
  ratio,
  label,
  className = "",
}: {
  ratio: number | null;
  label: string;
  className?: string;
}) {
  const pct = ratio === null ? 0 : Math.round(ratio * 100);
  return (
    <span
      className={`progress-track${ratio === null ? " indeterminate" : ""} ${className}`.trim()}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(ratio === null ? {} : { "aria-valuenow": pct, "aria-valuetext": `${pct}%` })}
    >
      <span style={ratio === null ? undefined : { width: Math.max(2, pct) + "%" }} />
    </span>
  );
}

export function Brand({ dark = false }: { dark?: boolean }) {
  return (
    <span className={"brand " + (dark ? "brand-dark" : "")}>
      <span className="brand-mark">
        <img src="/indice.svg" alt="" />
      </span>
      <span className="brand-copy">
        <span className="brand-name">indice</span>
        <small className="brand-sub">Studio legale</small>
      </span>
    </span>
  );
}
