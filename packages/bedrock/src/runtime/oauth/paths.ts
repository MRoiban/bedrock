export const OAUTH_PATHS = {
  authorize: "/_bedrock/oauth/authorize", token: "/_bedrock/oauth/token", register: "/_bedrock/oauth/register",
  revoke: "/_bedrock/oauth/revoke", grants: "/_bedrock/oauth/grants",
  authorizationServer: "/.well-known/oauth-authorization-server", protectedResource: "/.well-known/oauth-protected-resource",
} as const;
