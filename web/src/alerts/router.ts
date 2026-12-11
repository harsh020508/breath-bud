// Tiny route resolver. Clean paths (/watch/<code>) work on Cloudflare Pages and
// GitHub Pages via public/_redirects; hash paths (/#/watch/<code>) work anywhere,
// including a plain static host with no rewrite rules.

export type Route =
  | { name: 'app' }
  | { name: 'watch'; pairCode: string }
  | { name: 'report'; shareToken: string };

const PAIR_RE = /^[A-Za-z0-9_-]{22,64}$/;

export interface LocationLike {
  pathname: string;
  hash: string;
}

function segments(path: string): string[] {
  return path.split('?')[0].split('/').filter(Boolean);
}

export function resolveRoute(location: LocationLike): Route {
  const hash = location.hash.replace(/^#/, '');
  const hashSegs = segments(hash);
  if (hashSegs.length >= 2) {
    if (hashSegs[0] === 'watch' && PAIR_RE.test(hashSegs[1])) return { name: 'watch', pairCode: hashSegs[1] };
    if (hashSegs[0] === 'report' && PAIR_RE.test(hashSegs[1])) return { name: 'report', shareToken: hashSegs[1] };
  }

  const segs = segments(location.pathname);
  if (segs.length >= 2) {
    if (segs[0] === 'watch' && PAIR_RE.test(segs[1])) return { name: 'watch', pairCode: segs[1] };
    if (segs[0] === 'report' && PAIR_RE.test(segs[1])) return { name: 'report', shareToken: segs[1] };
  }
  return { name: 'app' };
}

export function currentRoute(): Route {
  if (typeof window === 'undefined') return { name: 'app' };
  return resolveRoute({ pathname: window.location.pathname, hash: window.location.hash });
}
