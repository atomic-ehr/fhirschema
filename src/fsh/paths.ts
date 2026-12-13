// FSH paths (`component[systolic].value[x]`, `name[+].given[0]`, `extension[http://x.org/a]`)
// split into parts.
export interface PathPart {
  name: string;
  /** `value[x]` */
  choice?: boolean;
  /** `[0]`, `[+]`, `[=]` */
  index?: number | '+' | '=';
  /** `[systolic]`, `[http://…]` — a slice or, on `extension`, an extension. */
  slice?: string;
}

// A period inside brackets belongs to the bracket (`extension[http://a.org/b]`).
export function splitPath(path: string): PathPart[] {
  if (path === '' || path === '.') return [];
  return path.split(/\.(?![^[]*\])/g).map(parsePart);
}

function parsePart(segment: string): PathPart {
  const open = segment.indexOf('[');
  const name = open < 0 ? segment : segment.slice(0, open);
  const part: PathPart = { name };
  for (const [, inner] of segment.slice(name.length).matchAll(/\[([^\]]*)\]/g)) {
    const value = inner as string;
    if (value === 'x') part.choice = true;
    else if (value === '+' || value === '=') part.index = value;
    else if (/^\d+$/.test(value)) part.index = Number(value);
    else part.slice = value;
  }
  return part;
}
