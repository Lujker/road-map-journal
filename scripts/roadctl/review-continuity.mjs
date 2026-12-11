// Explicit measurements in the project journal. A missing measurement is unknown.
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return NaN;
  return Date.parse(value);
}

export function reviewContinuity(entries) {
  const observations = [];
  for (const [index, entry] of entries.entries()) {
    const match = /(?:^|\s)continuity\s+(\{.*\})\s*$/.exec(entry);
    if (!match) continue;
    let record;
    try { record = JSON.parse(match[1]); } catch { continue; }
    const elapsed = instant(record.first_action_at) - instant(record.resumed_at);
    observations.push({
      line: index + 1,
      note: typeof record.note === 'string' ? record.note : null,
      owner_restatements: count(record.owner_restatements),
      repeated_steps: count(record.repeated_steps),
      first_action_seconds: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 1000 : null,
    });
  }
  const total = (key) => observations.length && observations.every((row) => row[key] !== null)
    ? observations.reduce((sum, row) => sum + row[key], 0) : null;
  return { observations, reviewed: observations.length, summary: {
    owner_restatements: total('owner_restatements'), repeated_steps: total('repeated_steps'),
  } };
}
