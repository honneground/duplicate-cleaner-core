import { useState } from "react";

const PREVIEW_LINES = 200;

/** Plain list that starts with a manageable number of lines and can be expanded. */
export function LongList({ lines, className }: { lines: string[]; className: string }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES);
  return (
    <ul className={className}>
      {shown.map((line, idx) => (
        <li key={idx}>{line}</li>
      ))}
      {shown.length < lines.length && (
        <li className="long-list-more">
          <button type="button" className="m3-btn m3-btn-text" onClick={() => setExpanded(true)}>
            Show all {lines.length}
          </button>
        </li>
      )}
    </ul>
  );
}
