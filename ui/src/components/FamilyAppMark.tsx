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
        <g transform="translate(256 258) scale(3.18)">
          <g transform="rotate(-14) translate(-14 -5)">
            <rect x="-33" y="-40" width="66" height="80" rx="12" fill="#FFCFAD" />
          </g>
          <g transform="rotate(8) translate(12 5)">
            <rect x="-34" y="-41" width="68" height="82" rx="12" fill="#F4FFFD" />
            <g transform="translate(0 0.5)">
              <path
                d="M-3.64 -23.91 Q0 -26 3.64 -23.91 L19.86 -14.59 Q23.5 -12.5 23.5 -8.3 L23.5 9.3 Q23.5 13.5 19.86 15.59 L3.64 24.91 Q0 27 -3.64 24.91 L-19.86 15.59 Q-23.5 13.5 -23.5 9.3 L-23.5 -8.3 Q-23.5 -12.5 -19.86 -14.59 Z"
                fill="#BADAD9"
              />
              <path
                d="M0 1 L22.59 -11.97 Q23.5 -10.4 23.5 -8.3 L23.5 9.3 Q23.5 13.5 19.86 15.59 L3.64 24.91 Q1.82 25.96 0 25.96 Z"
                fill="#6DA9A8"
              />
              <path
                d="M0 1 L0 25.96 Q-1.82 25.96 -3.64 24.91 L-19.86 15.59 Q-23.5 13.5 -23.5 9.3 L-23.5 -8.3 Q-23.5 -10.4 -22.59 -11.97 Z"
                fill="#0B6B6B"
              />
            </g>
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
      <g transform="translate(256 258) scale(3.18)">
        <g transform="rotate(-14) translate(-14 -5)">
          <rect x="-33" y="-40" width="66" height="80" rx="12" fill="#FFCFAD" />
        </g>
        <g transform="rotate(8) translate(12 5)">
          <rect x="-34" y="-41" width="68" height="82" rx="12" fill="#FFF7FA" />
          <g transform="translate(1.2 0)">
            <g transform="translate(-5.8 6)">
              <circle cx="0" cy="0" r="21.5" fill="#8F2D56" />
              <path
                d="M-15.2 0 A15.2 15.2 0 0 1 0 -15.2"
                fill="none"
                stroke="#FFF7FA"
                strokeOpacity="0.36"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <path
                d="M15.2 0 A15.2 15.2 0 0 1 0 15.2"
                fill="none"
                stroke="#FFF7FA"
                strokeOpacity="0.36"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <circle cx="0" cy="0" r="7.8" fill="#F7C6D9" />
              <circle cx="0" cy="0" r="2.6" fill="#FFF7FA" />
            </g>
            <line
              x1="19.5"
              y1="-21.5"
              x2="10.8"
              y2="5.5"
              stroke="#8F2D56"
              strokeOpacity="0.58"
              strokeWidth="4.6"
              strokeLinecap="round"
            />
            <circle cx="19.5" cy="-21.5" r="5.8" fill="#8F2D56" fillOpacity="0.58" />
            <circle cx="19.5" cy="-21.5" r="2.3" fill="#FFF7FA" />
            <g transform="translate(9.9 8.2) rotate(18)">
              <rect x="-3.2" y="-4.7" width="6.4" height="9.4" rx="1.8" fill="#8F2D56" />
            </g>
            <circle cx="19.5" cy="24.5" r="3.5" fill="#8F2D56" fillOpacity="0.28" />
          </g>
        </g>
      </g>
    </svg>
  );
}
