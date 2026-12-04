import { OAUTH_PATHS } from "../runtime/oauth/paths";

const MACHINE = new Set<string>([OAUTH_PATHS.token, OAUTH_PATHS.register, OAUTH_PATHS.revoke, OAUTH_PATHS.authorizationServer, OAUTH_PATHS.protectedResource]);

/** Discovery, registration, token and revocation are called by apps, not browsers: anonymous, like public routes. */
export const isOAuthMachinePath = (pathname: string) => MACHINE.has(pathname) || pathname.startsWith(`${OAUTH_PATHS.protectedResource}/`);

/** Consent and the grants page need a signed-in person even on a public pebble. */
export const needsPerson = (pathname: string) => pathname === OAUTH_PATHS.authorize || pathname === OAUTH_PATHS.grants;

/** RFC 9728 §5.1: a 401 names the metadata for the resource that refused, so clients can start the flow from any URL. */
export function oauthChallenge(origin: string, pathname: string, request: Request) {
  const metadata = `${origin}${OAUTH_PATHS.protectedResource}${pathname === "/" ? "" : pathname}`;
  const invalid = request.headers.get("authorization")?.startsWith("Bearer ") ? 'error="invalid_token", ' : "";
  return `Bearer ${invalid}resource_metadata="${metadata}"`;
}
