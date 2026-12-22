// Bun loads Markdown as text through import attributes.
declare module "*.md" {
  const text: string;
  export default text;
}
