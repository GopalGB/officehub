"use client";
import { useState } from "react";

const toMs = (value: string) => Date.parse(`${value}:00Z`);
const toInput = (ms: number) => new Date(ms).toISOString().slice(0, 16);

/** Start and end inputs where moving the start carries the end along, keeping
 * the meeting's length, so picking another day never leaves the end behind. */
export function MeetingTimeFields({ defaultStart, defaultEnd }: { defaultStart: string; defaultEnd: string }) {
  const [start, setStart] = useState(defaultStart);
  const [end, setEnd] = useState(defaultEnd);

  function moveStart(next: string) {
    const length = toMs(end) - toMs(start);
    setStart(next);
    if (end && Number.isFinite(toMs(next))) setEnd(toInput(toMs(next) + (length > 0 ? length : 30 * 60_000)));
  }

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="field">
        Starts
        <input name="startsAt" type="datetime-local" required value={start} onChange={(e) => moveStart(e.target.value)} />
      </label>
      <label className="field">
        Ends (optional)
        <input name="endsAt" type="datetime-local" min={start || undefined} value={end} onChange={(e) => setEnd(e.target.value)} />
      </label>
    </div>
  );
}
