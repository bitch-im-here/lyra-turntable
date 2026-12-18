import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost";

export interface DsButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  children: ReactNode;
}

/**
 * Shared button primitive matching Page 1 `Button` component set:
 * - primary: Royal Cobalt (`--color-primary`) CTA
 * - secondary: Surface fill with `--color-primary` outline & text
 * - ghost: Surface fill with `--color-border` subtle outline
 */
export function Button({ variant = "secondary", className = "", type = "button", children, ...rest }: DsButtonProps) {
  const cls = `ds-btn ds-btn-${variant}${className ? ` ${className}` : ""}`;
  return (
    <button type={type} className={cls} {...rest}>
      {children}
    </button>
  );
}
