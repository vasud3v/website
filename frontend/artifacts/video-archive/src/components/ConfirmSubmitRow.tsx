import { Check } from "@phosphor-icons/react";

interface ConfirmSubmitRowProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: React.ReactNode;
}

/**
 * Full-width confirmation checkbox used to let a user override a "could not
 * verify" / "not found" performer lookup and submit the request for manual
 * review. Rendered as a single checkbox button so the whole row is clickable
 * and keyboard-operable (a <label> wrapping a <button> is not).
 */
export function ConfirmSubmitRow({ checked, onChange, children }: ConfirmSubmitRowProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="w-full flex items-center gap-2.5 p-3 rounded-lg border border-border/30 bg-secondary/20 cursor-pointer hover:bg-secondary/30 transition-colors select-none text-left"
    >
      <span
        aria-hidden="true"
        className={`w-4 h-4 rounded border flex items-center justify-center transition-colors shrink-0 ${
          checked
            ? "bg-primary border-primary text-primary-foreground"
            : "border-border/60 bg-secondary"
        }`}
      >
        {checked && <Check size={11} weight="bold" />}
      </span>
      <span className="text-[11px] text-foreground leading-tight">{children}</span>
    </button>
  );
}
