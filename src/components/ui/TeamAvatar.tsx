import React, { useState, useEffect } from 'react';

export interface TeamAvatarProps {
  src?: string | null;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_MAP = {
  xs: 'w-[1rem] h-[1rem] text-2xs leading-none',
  sm: 'w-[1.25rem] h-[1.25rem] text-2xs leading-none',
  md: 'w-[1.5rem] h-[1.5rem] text-xs leading-none',
  lg: 'w-[2rem] h-[2rem] text-sm leading-none',
};

const PIXEL_SIZE_MAP = {
  xs: 16,
  sm: 20,
  md: 24,
  lg: 32,
};

export const TeamAvatar: React.FC<TeamAvatarProps> = React.memo(({
  src,
  name,
  size = 'sm',
  className = '',
}) => {
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [src]);

  const initial = (name || '?').trim().slice(0, 1).toUpperCase();

  if (!src || hasError) {
    return (
      <div
        className={`${SIZE_MAP[size]} rounded-full bg-theme-subtle border border-theme-subdued font-semibold text-theme-main flex items-center justify-center shrink-0 select-none ${className}`}
        aria-hidden="true"
      >
        {initial}
      </div>
    );
  }

  const px = PIXEL_SIZE_MAP[size];

  return (
    <img
      src={src}
      alt=""
      width={px}
      height={px}
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      onError={() => setHasError(true)}
      className={`${SIZE_MAP[size]} object-contain shrink-0 rounded-full ${className}`}
    />
  );
});
