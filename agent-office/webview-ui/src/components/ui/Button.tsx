import type { ButtonHTMLAttributes } from 'react';

const base = 'border rounded-full cursor-pointer shadow-none';

const sizes = {
  sm: 'py-1 px-8 text-sm',
  md: 'py-2 px-12',
  lg: 'py-6 px-14 text-sm',
  xl: 'py-8 px-16 text-base',
  icon: 'p-0 w-16 h-16 flex items-center justify-center',
  icon_lg: 'p-0 w-40 h-40 flex items-center justify-center',
} as const;

const variants = {
  default: `${base} bg-transparent text-text border-border hover:bg-btn-hover`,
  active: `${base} bg-accent text-white border-accent`,
  disabled: `${base} bg-transparent text-text border-border cursor-default opacity-[var(--btn-disabled-opacity)]`,
  accent: `${base} bg-accent! hover:bg-accent-bright! text-white border-accent hover:border-accent-bright`,
  ghost: `${base} bg-transparent text-text-muted border-transparent hover:text-text`,
} as const;

type ButtonVariant = keyof typeof variants;
type ButtonSize = keyof typeof sizes;

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button({
  variant = 'default',
  size = 'lg',
  className = '',
  ...props
}: ButtonProps) {
  return <button className={`${variants[variant]} ${sizes[size]} ${className}`} {...props} />;
}
