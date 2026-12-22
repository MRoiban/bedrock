import { BedrockError } from "./error";

const SUFFIX = "--preview";

export const isPreview = (name: string) => name.endsWith(SUFFIX);
/** The pebble a preview was made from; any other name is returned unchanged. */
export const previewBase = (name: string) => isPreview(name) ? name.slice(0, -SUFFIX.length) : name;

export function previewName(name: string) {
  if (isPreview(name)) throw new BedrockError("INVALID_PEBBLE_NAME", `${name} is already a preview.`, `Run bedrock deploy --preview from the ${previewBase(name)} project.`);
  // The preview is a hostname label too, and names stop at 32 characters.
  if (name.length + SUFFIX.length > 32) throw new BedrockError("INVALID_PEBBLE_NAME", `${name} is too long for a preview.`, `Previews need names of at most ${32 - SUFFIX.length} characters.`);
  return name + SUFFIX;
}
