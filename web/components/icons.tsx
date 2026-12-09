// Authored icon set: 16px grid, 1.6 stroke, round caps. No emoji, no glyph stand-ins.
type P = { className?: string; size?: number };
const base = (size = 16) => ({
  width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true,
});

export const Check = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M3.2 8.4l3 3 6.6-6.8" /></svg>;
export const Cross = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M4 4l8 8M12 4l-8 8" /></svg>;
export const Skip = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M3.5 8h9" /></svg>;
export const Chevron = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M6 3.5L10.5 8 6 12.5" /></svg>;
export const Copy = ({ className, size }: P) => <svg {...base(size)} className={className}><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" /><path d="M10.5 3.3V3a1 1 0 0 0-1-1H3.4a1 1 0 0 0-1 1v6.1a1 1 0 0 0 1 1h.3" /></svg>;
export const Wallet = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M2.5 4.8A1.8 1.8 0 0 1 4.3 3h7.2v2.2" /><rect x="2.5" y="5.2" width="11" height="7.8" rx="1.6" /><path d="M10.6 9.1h.8" /></svg>;
export const External = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M9.5 2.5h4v4M13.3 2.7L7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3" /></svg>;
export const Lock = ({ className, size }: P) => <svg {...base(size)} className={className}><rect x="3" y="7" width="10" height="6.5" rx="1.5" /><path d="M5.3 7V5.2a2.7 2.7 0 0 1 5.4 0V7" /></svg>;
export const Shield = ({ className, size }: P) => <svg {...base(size)} className={className}><path d="M8 1.8l5 1.9v3.9c0 3.1-2.1 5.5-5 6.6-2.9-1.1-5-3.5-5-6.6V3.7z" /><path d="M5.8 8l1.6 1.6 2.9-3" /></svg>;

/** Burnrate flame mark: an outer flame with a dark core, drawn on a 24px grid. */
export function Flame({ className, title }: { className?: string; title?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" role={title ? "img" : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <defs>
        <linearGradient id="flame-g" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffb36b" />
          <stop offset="0.55" stopColor="#ff7a2f" />
          <stop offset="1" stopColor="#d4501a" />
        </linearGradient>
      </defs>
      <path
        fill="url(#flame-g)"
        fillRule="evenodd"
        d="M12.6 1.5c.5 3.1 2.4 4.9 4.2 6.8 1.7 1.8 3.2 3.9 3.2 6.6A8 8 0 0 1 12 22.5a8 8 0 0 1-8-7.6c0-2.7 1.3-4.8 3-6.2.2 1.8 1 3 2.3 3.6-.5-4.4 1.2-8 3.3-10.8zM12 21a3.1 3.1 0 0 0 3.1-3.1c0-1.9-1.4-3.2-3.1-5.2-1.7 2-3.1 3.3-3.1 5.2A3.1 3.1 0 0 0 12 21z"
      />
    </svg>
  );
}
