import { useState } from "react";
import type { ActivityEntry } from "../activityLog.ts";
import { formatDate } from "../types.ts";
import { CheckIcon, CopyIcon } from "./Icons.tsx";
import { LongList } from "./LongList.tsx";

type ActivityViewProps = {
  entries: ActivityEntry[];
  onClear: () => void;
  onCopy: () => void;
};

function ActivityRow({ entry, defaultOpen }: { entry: ActivityEntry; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const hasDetails = entry.items.length + entry.errors.length > 0;
  const summary = (
    <>
      <span className="activity-title">{entry.title}</span>
      <time className="activity-time tabular" dateTime={new Date(entry.time).toISOString()}>
        {formatDate(entry.time)}
      </time>
    </>
  );
  if (!hasDetails) {
    return <li className="activity-entry is-plain">{summary}</li>;
  }
  return (
    <li className="activity-entry">
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>{summary}</summary>
        {open && (
          <>
            {entry.errors.length > 0 && (
              <LongList className="activity-lines is-error" lines={entry.errors} />
            )}
            {entry.items.length > 0 && <LongList className="activity-lines" lines={entry.items} />}
            {entry.omitted ? (
              <p className="muted-sm activity-omitted">{entry.omitted} more were not saved</p>
            ) : null}
          </>
        )}
      </details>
    </li>
  );
}

export function ActivityView({ entries, onClear, onCopy }: ActivityViewProps) {
  return (
    <div className="view">
      <header className="view-header">
        <div className="title-cluster">
          <h1 className="view-title">Activity</h1>
        </div>
        {entries.length > 0 && (
          <div className="inline-actions">
            <button type="button" className="m3-btn m3-btn-tonal" onClick={onCopy}>
              <CopyIcon className="btn-glyph" />
              Copy
            </button>
            <button type="button" className="m3-btn m3-btn-text" onClick={onClear}>
              Clear
            </button>
          </div>
        )}
      </header>

      <section className="panel-surface">
        {entries.length === 0 ? (
          <div className="empty-pane">
            <CheckIcon className="empty-glyph" />
            <h2>No activity yet</h2>
          </div>
        ) : (
          <ul className="activity-list">
            {entries.map((entry, idx) => (
              <ActivityRow
                key={entry.id}
                entry={entry}
                defaultOpen={idx === 0 && entry.errors.length > 0}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
