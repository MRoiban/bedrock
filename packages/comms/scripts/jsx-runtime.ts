import { jsx, jsxs } from "react/jsx-runtime";
export { Fragment } from "react/jsx-runtime";

// Precompiled UI calls retain the development signature in production bundles.
export function jsxDEV(type: Parameters<typeof jsx>[0], props: Parameters<typeof jsx>[1], key?: string, isStaticChildren = false) {
  return (isStaticChildren ? jsxs : jsx)(type, props, key);
}
