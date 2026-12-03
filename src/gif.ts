// Giphy search for `post` with a "gif" phrase. The key comes from GIPHY_API_KEY (.env) and is
// never logged or echoed. Returns a direct https URL to the GIF, or throws with a reason.
const SEARCH = 'https://api.giphy.com/v1/gifs/search';

export async function giphyGif(query: string, apiKey = process.env.GIPHY_API_KEY): Promise<string> {
  if (!apiKey) throw new Error('no GIPHY_API_KEY set, so no gif search');
  const url = new URL(SEARCH);
  url.search = new URLSearchParams({ api_key: apiKey, q: query, limit: '5', rating: 'g', lang: 'en' }).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`giphy search failed (HTTP ${res.status})`);
  const body = (await res.json()) as { data?: Array<{ images?: { original?: { url?: string } } }> };
  const found = body.data?.map((g) => g.images?.original?.url).find((u): u is string => typeof u === 'string' && u.startsWith('https://'));
  if (!found) throw new Error(`no gif found for ${JSON.stringify(query)}`);
  return found.split('?')[0];
}
