import { Storefronts } from '../../components/storefronts';
import { apiBase } from '../../lib/api';
import type { Contract } from '../../lib/api';

export const revalidate = 30;

async function getDirectory(): Promise<Contract['StorefrontListing'][] | undefined> {
  if (!apiBase) return;
  try {
    const response = await fetch(new URL('/v1/public/storefronts?limit=13&offset=0', apiBase), {
      next: { revalidate: 30 }, signal: AbortSignal.timeout(2800),
    });
    if (response.ok) return await response.json();
  } catch {
    // The browser can still load and retry the directory if the server fetch is unavailable.
  }
}

export default async function Page() {
  return <Storefronts initial={await getDirectory()} />;
}
