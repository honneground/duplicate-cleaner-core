export function FamilyAppMark({
  slug,
  className,
}: {
  slug: string;
  className?: string;
}) {
  if (slug === "duplicate-image-cleaner") {
    return (
      <svg className={className} viewBox="0 0 512 512" aria-hidden="true">
        <rect x="28" y="28" width="456" height="456" rx="112" fill="#6141A8" />
        <g transform="translate(256 258) scale(3.35)">
          <rect
            x="-46"
            y="-32"
            width="84"
            height="61"
            rx="11"
            fill="#FFC49E"
            transform="rotate(-15)"
          />
          <g transform="rotate(9)">
            <rect x="-34" y="-26" width="79" height="58" rx="10" fill="#FAF6FF" />
            <circle cx="24" cy="-11" r="8" fill="#FF9969" />
            <path d="M-26 23L-7 -9 9 11 19 1 36 23Z" fill="#544094" />
          </g>
        </g>
      </svg>
    );
  }

  if (slug === "duplicate-file-cleaner") {
    return (
      <svg className={className} viewBox="0 0 512 512" aria-hidden="true">
        <rect x="28" y="28" width="456" height="456" rx="112" fill="#0B6B6B" />
        <g transform="translate(256 258) scale(3.25)">
          <g transform="rotate(-14) translate(-12 -4)">
            <rect x="-34" y="-42" width="66" height="82" rx="11" fill="#BCEEE8" />
          </g>
          <g transform="rotate(8) translate(12 4)">
            <path
              d="M-24 -42 H14 L34 -22 V32 A10 10 0 0 1 24 42 H-24 A10 10 0 0 1 -34 32 V-32 A10 10 0 0 1 -24 -42 Z"
              fill="#F4FFFD"
            />
            <path d="M14 -42 V-26 A4 4 0 0 0 18 -22 H34 Z" fill="#8CD8D0" />
            <rect x="-20" y="-14" width="22" height="8" rx="4" fill="#FFAD7A" />
            <rect x="-20" y="2" width="40" height="7" rx="3.5" fill="#0B6B6B" />
            <rect x="-20" y="16" width="32" height="7" rx="3.5" fill="#0B6B6B" fillOpacity="0.72" />
            <rect x="-20" y="29" width="20" height="6" rx="3" fill="#0B6B6B" fillOpacity="0.45" />
          </g>
        </g>
      </svg>
    );
  }

  if (slug === "duplicate-document-cleaner") {
    return (
      <svg className={className} viewBox="0 0 512 512" aria-hidden="true">
        <rect x="28" y="28" width="456" height="456" rx="112" fill="#1E56B5" />
        <g transform="translate(256 258) scale(3.25)">
          <g transform="rotate(-14) translate(-12 -4)">
            <rect x="-34" y="-42" width="66" height="82" rx="11" fill="#C8DCFF" />
          </g>
          <g transform="rotate(8) translate(12 4)">
            <path
              d="M-24 -42 H14 L34 -22 V32 A10 10 0 0 1 24 42 H-24 A10 10 0 0 1 -34 32 V-32 A10 10 0 0 1 -24 -42 Z"
              fill="#F7FAFF"
            />
            <path d="M14 -42 V-26 A4 4 0 0 0 18 -22 H34 Z" fill="#8FB8FF" />
            <rect x="-20" y="-14" width="22" height="8" rx="4" fill="#FFAC58" />
            <rect x="-20" y="2" width="40" height="7" rx="3.5" fill="#1E56B5" />
            <rect x="-20" y="16" width="32" height="7" rx="3.5" fill="#1E56B5" fillOpacity="0.72" />
            <rect x="-20" y="29" width="20" height="6" rx="3" fill="#1E56B5" fillOpacity="0.45" />
          </g>
        </g>
      </svg>
    );
  }

  return (
    <svg className={className} viewBox="0 0 512 512" aria-hidden="true">
      <rect x="28" y="28" width="456" height="456" rx="112" fill="#8F2D56" />
      <g transform="translate(256 258) scale(3.25)">
        <g transform="rotate(-14) translate(-12 -4)">
          <rect x="-34" y="-42" width="66" height="82" rx="11" fill="#F7C6D9" />
        </g>
        <g transform="rotate(8) translate(12 4)">
          <rect x="-34" y="-42" width="68" height="84" rx="12" fill="#FFF7FA" />
          <rect x="-20" y="-28" width="22" height="8" rx="4" fill="#FFB35C" />
          <path
            d="M-11 19 V-9 L19 -16 V12"
            stroke="#8F2D56"
            strokeWidth="6.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
          <circle cx="-16" cy="21" r="8.5" fill="#8F2D56" />
          <circle cx="14" cy="14" r="8.5" fill="#8F2D56" />
        </g>
      </g>
    </svg>
  );
}
