// Walking person for the Coffee mode, drawn like the Lucide icons (24 grid, round thin strokes).
// Arms and legs are separate groups so CSS can swing them (.walker.walking, see styles.css).
export default function WalkerIcon({ size = 16, walking = false, className = '' }) {
  return (
    <svg className={`walker ${walking ? 'walking' : ''} ${className}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="13" cy="4.5" r="2" />
      <path d="M12.6 8.2 11.2 14" />
      <path className="walker-arm a" d="M12.4 9.6 11.6 13.2 12.2 15.6" />
      <path className="walker-arm b" d="M12.4 9.6 11.6 13.2 12.2 15.6" />
      <path className="walker-leg a" d="M11.2 14 11.6 18 11 21.5" />
      <path className="walker-leg b" d="M11.2 14 11.6 18 11 21.5" />
    </svg>
  );
}
