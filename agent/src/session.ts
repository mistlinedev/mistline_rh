// Stock Token trading sessions in US Eastern time (Chainlink tokenized equity schedule):
// overnight 20:00 to 04:00, pre-market 04:00 to 09:30, regular 09:30 to 16:00, post-market
// 16:00 to 20:00, closed from Friday 20:00 to Sunday 20:00. US market holidays are not modelled,
// on those days the feed stops printing and the escrow's staleness gate blocks fills instead.

export type Session = "overnight" | "pre" | "regular" | "post" | "closed";

/**
 * always (default, Q3 decision): no clock guard. The agent fills whenever the escrow accepts the
 * price, so the Chainlink staleness gate alone decides. On weekends and holidays the feed stops
 * printing and fills pause by themselves.
 * extended: also blocks by clock from Friday 20:00 to Sunday 20:00 ET.
 * regular: regular hours only.
 */
export type SessionPolicy = "always" | "extended" | "regular";

const ET = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Session at `now`, in US Eastern time with daylight saving handled by Intl. */
export function sessionAt(now: Date): Session {
  const parts = Object.fromEntries(ET.formatToParts(now).map((p) => [p.type, p.value]));
  const day = parts.weekday as string;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const evening = minutes >= 20 * 60;
  if (day === "Sat") return "closed";
  if (day === "Fri" && evening) return "closed";
  if (day === "Sun") return evening ? "overnight" : "closed";
  if (evening || minutes < 4 * 60) return "overnight";
  if (minutes < 9 * 60 + 30) return "pre";
  if (minutes < 16 * 60) return "regular";
  return "post";
}

/** Whether the agent may fill orders at `now` under `policy`. */
export function sessionAllows(policy: SessionPolicy, now: Date): boolean {
  if (policy === "always") return true;
  const session = sessionAt(now);
  if (policy === "regular") return session === "regular";
  return session !== "closed";
}

export function parseSessionPolicy(value: string | undefined): SessionPolicy {
  const policy = value ?? "always";
  if (policy !== "always" && policy !== "extended" && policy !== "regular") {
    throw new Error(`SESSION_POLICY must be always, extended or regular, got ${policy}`);
  }
  return policy;
}
