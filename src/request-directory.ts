import type { IncomingMessage } from "node:http";

/** Undefined (as opposed to an explicitly empty selector) opens a global event stream. */
export function requestDirectory(req: IncomingMessage, url: URL): string | undefined {
  const directoryQuery =
    url.searchParams.get("directory") ??
    url.searchParams.get("location[directory]") ??
    url.searchParams.get("location");
  const directoryHeader = req.headers["x-opencode-directory"];
  const encodedDirectory = Array.isArray(directoryHeader) ? directoryHeader[0] : directoryHeader;
  const directoryEncodingHeader = req.headers["x-opencode-directory-encoding"];
  const directoryEncoding = Array.isArray(directoryEncodingHeader)
    ? directoryEncodingHeader[0]
    : directoryEncodingHeader;
  let headerDirectory = encodedDirectory;
  if (
    encodedDirectory !== undefined &&
    (directoryEncoding?.toLowerCase() === "uri" || /^(?:%|[a-z]%3a)/i.test(encodedDirectory))
  ) {
    headerDirectory = decodeURIComponent(encodedDirectory);
  }
  return directoryQuery ?? headerDirectory;
}
