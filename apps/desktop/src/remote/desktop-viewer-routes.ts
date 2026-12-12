/** The authenticated SSH bridge adds its viewer credential only to engine-owned
 * routes. Proxied applications, redirects and arbitrary paths never receive it. */
export function needsDesktopViewerAccess(line: string): boolean {
  const match = /^(GET|POST|DELETE) (\/[^ ]*) HTTP\/1\.[01]$/.exec(line);
  if (!match) return false;
  const [, method, target] = match;
  if (!target) return false;
  if (method === 'POST' && /^\/api\/desktop-workspace\/orchestrators\/[A-Za-z]+$/.test(target)) return true;
  if (
    method !== "DELETE" &&
    /^\/api\/(?:task-apps\/[1-9]\d*(?:\/[a-f0-9-]{36}\/(?:approve|stop|output|stream|watch|setup-settings|setup-helper))?|desktop-workspace\/revision(?:\?after=\d+)?)$/i.test(
      target,
    )
  )
    return true;
  if (method !== "GET")
    return /^\/api\/desktop-workspace\/tasks\/[1-9]\d*\/terminals\/[1-9]\d*$/.test(
      target,
    );
  if (
    /^\/desktop-terminal\/v1\?agentTerminals=1&taskId=[1-9]\d*&terminalId=[1-9]\d*&after=\d+(?:&generation=[a-f0-9-]{36})?$/.test(
      target,
    )
  )
    return true;
  return /^\/api\/desktop-workspace\/tasks\/[1-9]\d*\/terminals(?:\?agentTerminals=1|\/[1-9]\d*\/(?:(?:output|commands)\?after=\d+(?:&generation=[a-f0-9-]{36})?|context\?generation=[a-f0-9-]{36}|service\?generation=[a-f0-9-]{36}&port=\d{1,5}))$/.test(
    target,
  );
}
