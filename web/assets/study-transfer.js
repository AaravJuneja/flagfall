export const studyTransferKey = "flagfall.analysis.transfer";

export function downloadText(text, name, type = "application/x-chess-pgn") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadCalendar({ id, startsAt, title, url }) {
  const date = (time) => new Date(time).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const text = (value) => value.replace(/\\/g, "\\\\").replace(/\r?\n|\r/g, "\\n").replace(/[,;]/g, "\\$&");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Flagfall//Broadcast Calendar//EN", "BEGIN:VEVENT",
    `UID:${id}@flagfall`, `DTSTAMP:${date(Date.now())}`, `DTSTART:${date(startsAt)}`, `SUMMARY:${text(title)}`, `URL:${url}`,
    "END:VEVENT", "END:VCALENDAR"];
  const encoder = new TextEncoder();
  const folded = lines.flatMap((line) => {
    const result = [];
    let part = "";
    let bytes = 0;
    for (const character of line) {
      const size = encoder.encode(character).length;
      if (bytes + size > 75) { result.push(part); part = " "; bytes = 1; }
      part += character;
      bytes += size;
    }
    return [...result, part];
  });
  downloadText(folded.join("\r\n") + "\r\n", `flagfall-${id}.ics`, "text/calendar");
}
