export const OvernightMark = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" className={className}>
    <path d="M12.75 4.5A10.5 10.5 0 1 0 23.44 16.16A8 8 0 0 1 12.75 4.5Z" fill="currentColor" />
    <path d="M2.5 18.25h23" stroke="var(--ov-bg)" strokeWidth="2.5" strokeLinecap="round" />
    <path d="M4 18.25h20" stroke="var(--ov-accent-text)" strokeWidth="1.25" strokeLinecap="round" />
    <circle cx="21.5" cy="6.25" r="2.25" fill="var(--ov-accent-text)" />
  </svg>
);
