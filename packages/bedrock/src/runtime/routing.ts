import { BedrockError } from "../error";

// Early 1.2 builds silently send every configured route, including the health check, to fetch().
export function routingProblem(version: string) {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(n => Number.parseInt(n, 10));
  if (major > 1 || major === 1 && (minor > 2 || minor === 2 && patch >= 3)) return;
  return new BedrockError("BUN_TOO_OLD", `Bun ${version} lacks the HTTP router needed to serve pebbles.`,
    "Use Bun 1.2.3 or later on the development or daemon host, then restart Bedrock.");
}
