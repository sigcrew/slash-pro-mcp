/**
 * Python `str(uuid.UUID(text))`: accepts hyphens anywhere, `{…}` and `urn:uuid:`, any case; returns
 * the canonical lowercase form, or null if `text` is not a UUID.
 */
export function parseUuid(text: string): string | null {
  const hex = text
    .replaceAll("urn:", "")
    .replaceAll("uuid:", "")
    .replace(/^[{}]+|[{}]+$/g, "")
    .replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
