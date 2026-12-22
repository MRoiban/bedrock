/** Shared by the pebble and the bundled Worker. Base64 is canonical RFC 4648:
 * padding is required when needed; whitespace and nonzero unused pad bits are rejected. */
export const isBase64 = (value: string) => /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/.test(value);
export const isHeaderText = (value: string) => !/[\x00-\x1f\x7f]/.test(value);
export const isMimeType = (value: string) => /^[A-Za-z0-9!#$%&'*+.^_`|~-]+\/[A-Za-z0-9!#$%&'*+.^_`|~-]+(?: *; *[A-Za-z0-9!#$%&'*+.^_`|~-]+ *= *(?:[A-Za-z0-9!#$%&'*+.^_`|~-]+|"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"))* *$/.test(value);
export const isContentId = (value: string) => /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~@-]+$/.test(value);
