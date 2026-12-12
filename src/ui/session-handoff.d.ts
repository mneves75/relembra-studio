export function isLoopbackHost(hostname: string): boolean;
export function isTokenAllowedOnHost(token: string, hostname: string): boolean;
export function handoffTokenFromHash(
  hash: string,
  hostname: string,
): { present: boolean; token: string | null };
