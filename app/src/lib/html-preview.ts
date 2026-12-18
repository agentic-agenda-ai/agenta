// The opaque frame may inspect its URL. Delegate only a signed document scope
// so neither the global asset capability nor the RPC credential reaches it.
function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function htmlPreviewUrl(endpoint: {port: number; token: string}, session: string, path: string) {
  const encoder = new TextEncoder();
  const encoded = base64url(encoder.encode(path));
  const base = `/artifacts/${encodeURIComponent(session)}/workspace/.preview/`;
  const key = await crypto.subtle.importKey("raw", encoder.encode(endpoint.token),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(base + encoded + "/"));
  const file = encodeURIComponent(path.split("/").at(-1)!);
  return `http://127.0.0.1:${endpoint.port}${base}${base64url(new Uint8Array(signature))}/${encoded}/${file}`;
}
