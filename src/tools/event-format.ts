/** Turns a Sentry event into text: the JSON of one stack trace alone can fill a context window. */

type Json = Record<string, any>;

export interface EventFormat {
  maxFrames: number;
  includeVars: boolean;
}

const MAX_BREADCRUMBS = 20;
const MAX_FRAMES_WITH_SOURCE = 10;
const CONTEXT_LINES = 3;

const clip = (value: unknown, max: number): string => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

function formatFrames(stacktrace: Json | undefined, format: EventFormat): string[] {
  // Sentry stores the call that failed last; it is what one wants to read first.
  const frames: Json[] = [...(stacktrace?.frames ?? [])].reverse();
  const lines: string[] = [];
  let withSource = 0;
  for (const frame of frames.slice(0, format.maxFrames)) {
    const file = frame.filename ?? frame.absPath ?? frame.module ?? frame.package ?? "?";
    const position = frame.lineNo ? `:${frame.lineNo}${frame.colNo ? `:${frame.colNo}` : ""}` : "";
    const name = frame.function ?? frame.symbol ?? frame.instructionAddr ?? "?";
    lines.push(`  at ${name} (${file}${position})${frame.inApp ? " [in app]" : ""}`);
    if (!frame.inApp) continue;
    if (frame.context?.length && withSource++ < MAX_FRAMES_WITH_SOURCE) {
      for (const [number, code] of frame.context as [number, string | null][]) {
        if (Math.abs(number - frame.lineNo) > CONTEXT_LINES) continue;
        lines.push(`    ${number === frame.lineNo ? ">" : " "} ${number} | ${clip(code ?? "", 200)}`);
      }
    }
    if (format.includeVars && frame.vars) {
      for (const [key, value] of Object.entries(frame.vars)) lines.push(`      ${key} = ${clip(value, 200)}`);
    }
  }
  if (frames.length > format.maxFrames) lines.push(`  … ${frames.length - format.maxFrames} more frames`);
  return lines;
}

function formatEntry(entry: Json, event: Json, format: EventFormat): string[] {
  const data: Json = entry.data ?? {};
  switch (entry.type) {
    case "exception": {
      const values: Json[] = [...(data.values ?? [])].reverse();
      return values.flatMap((value, index) => [
        "",
        `## ${index ? "Caused by" : "Exception"}: ${value.type ?? "Error"}: ${clip(value.value ?? "", 2000)}`,
        ...(value.mechanism
          ? [`mechanism: ${value.mechanism.type}, handled: ${value.mechanism.handled ?? "unknown"}`]
          : []),
        ...formatFrames(value.stacktrace, format),
      ]);
    }
    case "stacktrace":
      return ["", "## Stack trace", ...formatFrames(data, format)];
    case "threads": {
      // With an exception present the crashed thread only repeats its stack.
      if (event.entries.some((other: Json) => other.type === "exception")) return [];
      const thread = data.values?.find((value: Json) => value.crashed || value.current);
      return thread?.stacktrace
        ? ["", `## Thread ${thread.name ?? thread.id ?? ""}`, ...formatFrames(thread.stacktrace, format)]
        : [];
    }
    case "message":
      return ["", "## Message", clip(data.formatted ?? data.message ?? "", 4000)];
    case "request": {
      const query = (data.query ?? []).map((pair: unknown) => (Array.isArray(pair) ? pair.join("=") : pair));
      return ["", "## Request", `${data.method ?? "GET"} ${data.url ?? "?"}${query.length ? `?${clip(query.join("&"), 500)}` : ""}`];
    }
    case "breadcrumbs": {
      const crumbs: Json[] = data.values ?? [];
      if (!crumbs.length) return [];
      return [
        "",
        `## Breadcrumbs (last ${Math.min(MAX_BREADCRUMBS, crumbs.length)} of ${crumbs.length}, oldest first)`,
        ...crumbs
          .slice(-MAX_BREADCRUMBS)
          .map((crumb) =>
            [crumb.timestamp, crumb.level, crumb.category, crumb.message, crumb.data && clip(crumb.data, 300)]
              .filter(Boolean)
              .map((part) => clip(part, 500))
              .join(" "),
          ),
      ];
    }
    case "spans":
    case "debugmeta":
      return [];
    default:
      return ["", `## ${entry.type}`, clip(data, 2000)];
  }
}

export function formatEvent(event: Json, format: EventFormat): string {
  const user = event.user && [event.user.id, event.user.username, event.user.email].filter(Boolean).join(", ");
  const release = typeof event.release === "string" ? event.release : event.release?.version;
  const contexts = Object.entries((event.contexts ?? {}) as Record<string, Json>)
    .filter(([, value]) => value?.name || value?.trace_id)
    .map(([key, value]) => `${key}: ${[value.name, value.version].filter(Boolean).join(" ") || value.trace_id}`);
  const evidence: Json[] = event.occurrence?.evidenceDisplay ?? [];

  return [
    `# Event ${event.eventID ?? event.id}: ${event.title ?? ""}`,
    `time: ${event.dateCreated ?? event.dateReceived ?? "?"}`,
    event.culprit && `culprit: ${event.culprit}`,
    event.platform && `platform: ${event.platform}`,
    release && `release: ${release}`,
    user && `user: ${user}`,
    event.tags?.length && `tags: ${event.tags.map((tag: Json) => `${tag.key}=${clip(tag.value, 200)}`).join(", ")}`,
    contexts.length && contexts.join("; "),
    ...(evidence.length ? ["", "## Evidence", ...evidence.map((item) => `${item.name}: ${clip(item.value, 1000)}`)] : []),
    ...(event.entries ?? []).flatMap((entry: Json) => formatEntry(entry, event, format)),
  ]
    .filter((line) => typeof line === "string")
    .join("\n");
}
