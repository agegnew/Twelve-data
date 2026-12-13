// Commands and URLs an external agent uses to read the chart on screen. Pure, so it is unit-tested directly.

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface AgentLinks {
  curl: string | null;
  jsonUrl: string | null;
  textUrl: string | null;
  mcp: string;
  llms: string;
}

export function agentLinks(origin: string, seriesKey: string | null): AgentLinks {
  // Series keys are URL-safe by contract; anything else is encoded rather than trusted.
  const key = seriesKey ? (SAFE_KEY.test(seriesKey) ? seriesKey : encodeURIComponent(seriesKey)) : null;
  const jsonUrl = key ? `${origin}/api/v1/agent/chart?seriesKey=${key}&bars=100` : null;
  const textUrl = jsonUrl ? `${jsonUrl}&format=text` : null;
  return {
    curl: textUrl ? `curl "${textUrl}"` : null,
    jsonUrl,
    textUrl,
    mcp: `claude mcp add --transport http trace ${origin}/mcp`,
    llms: `${origin}/llms.txt`,
  };
}
