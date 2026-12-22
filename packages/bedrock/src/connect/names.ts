/** The two secrets that connect a pebble to `name`. The daemon writes them and `bedrock/connect` reads them. */
export function connectionSecrets(name: string) {
  const prefix = name.toUpperCase().replaceAll("-", "_");
  return { url: `${prefix}_URL`, token: `${prefix}_TOKEN` };
}

/** Token metadata key naming the calling pebble. Only the daemon can set it, so a provider may trust it. */
export const CALLER = "bedrock.caller";
