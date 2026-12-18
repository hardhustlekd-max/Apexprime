import React from 'react';
import { X } from 'lucide-react';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  leftIcon?: React.ReactNode;
  onClear?: () => void;
  inputSize?: 'sm' | 'md';
  surface?: 'subtle' | 'card';
  containerClassName?: string;
}

export const Input: React.FC<InputProps> = ({
  leftIcon,
  onClear,
  inputSize = 'md',
  surface = 'subtle',
  containerClassName = '',
  className = '',
  value,
  ...props
}) => {
  const heightCls = inputSize === 'sm' ? 'h-[1.95rem] min-h-[1.95rem] text-sm' : 'h-[2.25rem] min-h-[2.25rem] text-sm';
  const bgCls = surface === 'card' ? 'bg-theme-card border border-theme' : 'bg-theme-subtle border border-theme-subdued';
  const padLeft = leftIcon ? (inputSize === 'sm' ? 'pl-7' : 'pl-8') : 'pl-3';
  const padRight = onClear && value ? 'pr-7' : 'pr-3';

  return (
    <div className={`relative w-full font-sans ${containerClassName}`}>
      {leftIcon && (
        <span
          className={`absolute top-1/2 -translate-y-1/2 text-theme-dim pointer-events-none flex items-center justify-center shrink-0 ${
            inputSize === 'sm' ? 'left-2' : 'left-2.5'
          }`}
        >
          {leftIcon}
        </span>
      )}
      <input
        value={value}
        className={`w-full ${heightCls} ${bgCls} rounded-xl ${padLeft} ${padRight} text-theme-main placeholder:text-theme-dim font-normal focus:outline-none focus:ring-1 focus:ring-theme-accent focus:border-theme-accent focus:bg-theme-card transition-[background-color,border-color,box-shadow] duration-150 ${className}`}
        {...props}
      />
      {onClear && value && (
        <button
          type="button"
          onClick={onClear}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 w-[1.25rem] h-[1.25rem] text-theme-sub hover:text-theme-main hover:bg-theme-card rounded-lg cursor-pointer flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
          aria-label="Clear input"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
};
