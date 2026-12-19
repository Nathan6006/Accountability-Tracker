/**
 * nliptas.pages.dev, the app's old address, passes every request through to
 * usekyme.pages.dev, so both addresses run the same app on the same data.
 * Cookies come back without a domain, so a sign-in here stays on this
 * address; everything else (pages, API, service worker, icons) is identical.
 *
 * Deploy (only when this file changes):
 *   cd mirror && npx wrangler pages deploy public --project-name nliptas --branch main
 */
const TARGET = "https://usekyme.pages.dev";

export async function onRequest({ request }) {
  const url = new URL(request.url);
  const upstream = new Request(TARGET + url.pathname + url.search, request);
  return fetch(upstream, { redirect: "manual" });
}
