// The narrative of a resource (`Narrative.div`, type `xhtml`): reading the text as XHTML
// and the rules FHIR puts on it. DESIGN.md §5.19.
//
// FHIR allows a fixed subset of XHTML — "basic HTML formatting": no scripts, forms,
// frames or event attributes. The lists below are the ones the reference validator
// (org.hl7.fhir XhtmlValidator) checks against.

export const XHTML_NS = 'http://www.w3.org/1999/xhtml';

export type NarrativeKey = 'syntax' | 'content' | 'url' | 'empty';

export interface NarrativeFinding {
  key: NarrativeKey;
  message: string;
  got?: string;
}

/** A link into the resource: `<a href="#x">`, `<img src="#x">`. */
export interface NarrativeLink {
  /** As written, with the `#`. */
  raw: string;
  image: boolean;
}

export interface NarrativeReport {
  findings: NarrativeFinding[];
  links: NarrativeLink[];
}

type XElement = {
  name: string;
  attrs: Array<[string, string]>;
  children: XNode[];
};
type XNode = XElement | { text: string } | { comment: string };

const isElement = (node: XNode): node is XElement => 'name' in node;
const isText = (node: XNode): node is { text: string } => 'text' in node;

// ─── reading ───────────────────────────────────────────────────────────────

const MAX_DEPTH = 500;
const NAMED_ENTITIES: Record<string, string> = {
  quot: '"',
  amp: '&',
  apos: "'",
  lt: '<',
  gt: '>',
};
const NAME_START = /[A-Za-z_:\u00C0-\uFFFF]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-\u00B7-\uFFFF]/;
const isSpace = (ch: string | undefined): boolean =>
  ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r';

class Unreadable extends Error {}

type Read = { root?: XElement; problems: string[] };

function read(source: string): Read {
  const problems: string[] = [];
  try {
    return { root: new Reader(source, problems).document(), problems };
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    return { problems: [e.message] };
  }
}

class Reader {
  private at = 0;

  constructor(
    private readonly source: string,
    // What is wrong and can be read past: an entity XML does not have, a CDATA section.
    private readonly problems: string[],
  ) {}

  document(): XElement {
    this.prolog();
    if (this.source[this.at] !== '<' || !NAME_START.test(this.source[this.at + 1] ?? '')) {
      throw new Unreadable('the text does not start with an element');
    }
    // What follows the root element is not part of the narrative and is not read.
    return this.element();
  }

  // Before the root: white space, the XML declaration, comments, a DOCTYPE.
  private prolog(): void {
    for (;;) {
      while (isSpace(this.source[this.at])) this.at++;
      if (this.source.startsWith('<?', this.at)) this.skipPast('?>', 'a processing instruction');
      else if (this.source.startsWith('<!--', this.at)) this.skipPast('-->', 'a comment');
      else if (/^<!doctype/i.test(this.source.slice(this.at, this.at + 9))) this.doctype();
      else return;
    }
  }

  private skipPast(end: string, what: string): string {
    const close = this.source.indexOf(end, this.at);
    if (close < 0) throw new Unreadable(`${what} is not closed`);
    const inside = this.source.slice(this.at, close);
    this.at = close + end.length;
    return inside;
  }

  // A DOCTYPE that only names the document. One with declarations of its own (`[ … ]`)
  // is not read: what it declares — entities — has no place in a narrative.
  private doctype(): void {
    const subset = this.source.indexOf('[', this.at);
    const close = this.source.indexOf('>', this.at);
    if (close < 0) throw new Unreadable('a DOCTYPE is not closed');
    if (subset >= 0 && subset < close) {
      throw new Unreadable('a DOCTYPE with declarations of its own');
    }
    this.at = close + 1;
  }

  // An element and all it holds. A loop with a stack of its own: the depth of a text is
  // not the depth of the call stack.
  private element(): XElement {
    const root = this.openTag();
    if (root.closed) return root.element;
    const open: XElement[] = [root.element];
    while (open.length > 0) {
      const parent = open[open.length - 1] as XElement;
      if (this.at >= this.source.length) {
        throw new Unreadable(`<${parent.name}> is not closed`);
      }
      if (this.source[this.at] !== '<') {
        parent.children.push({ text: this.text() });
        continue;
      }
      if (this.source.startsWith('<!--', this.at)) {
        this.at += 4;
        parent.children.push({ comment: this.skipPast('-->', 'a comment') });
        continue;
      }
      if (this.source.startsWith('<![CDATA[', this.at)) {
        this.at += 9;
        this.problems.push('a CDATA section, which a browser reads differently');
        parent.children.push({ text: this.skipPast(']]>', 'a CDATA section') });
        continue;
      }
      if (/^<!doctype/i.test(this.source.slice(this.at, this.at + 9))) {
        this.problems.push('a DOCTYPE inside the text');
        this.doctype();
        continue;
      }
      if (this.source.startsWith('<?', this.at)) {
        this.skipPast('?>', 'a processing instruction');
        continue;
      }
      if (this.source[this.at + 1] === '/') {
        this.closeTag(parent.name);
        open.pop();
        continue;
      }
      if (!NAME_START.test(this.source[this.at + 1] ?? '')) {
        throw new Unreadable("a '<' that does not start an element (write &lt;)");
      }
      const child = this.openTag();
      parent.children.push(child.element);
      if (child.closed) continue;
      if (open.length >= MAX_DEPTH) {
        throw new Unreadable(`elements are nested deeper than ${MAX_DEPTH}`);
      }
      open.push(child.element);
    }
    return root.element;
  }

  private name(): string {
    const start = this.at;
    while (this.at < this.source.length && NAME_CHAR.test(this.source[this.at] as string)) {
      this.at++;
    }
    return this.source.slice(start, this.at);
  }

  private openTag(): { element: XElement; closed: boolean } {
    this.at++;
    const element: XElement = { name: this.name(), attrs: [], children: [] };
    for (;;) {
      while (isSpace(this.source[this.at])) this.at++;
      const ch = this.source[this.at];
      if (ch === undefined) throw new Unreadable(`the tag <${element.name}> is not closed`);
      if (ch === '>') {
        this.at++;
        return { element, closed: false };
      }
      if (ch === '/' && this.source[this.at + 1] === '>') {
        this.at += 2;
        return { element, closed: true };
      }
      if (!NAME_START.test(ch)) {
        throw new Unreadable(`the tag <${element.name}> is not well-formed`);
      }
      const attribute = this.name();
      if (element.attrs.some(([known]) => known === attribute)) {
        this.problems.push(`the attribute ${attribute} is repeated on <${element.name}>`);
      }
      element.attrs.push([attribute, this.attributeValue(element.name, attribute)]);
    }
  }

  private attributeValue(element: string, attribute: string): string {
    while (isSpace(this.source[this.at])) this.at++;
    // An attribute without a value: its name alone.
    if (this.source[this.at] !== '=') return '';
    this.at++;
    while (isSpace(this.source[this.at])) this.at++;
    const quote = this.source[this.at];
    let raw: string;
    if (quote === '"' || quote === "'") {
      const close = this.source.indexOf(quote, this.at + 1);
      if (close < 0) {
        throw new Unreadable(`the value of ${attribute} on <${element}> is not closed`);
      }
      raw = this.source.slice(this.at + 1, close);
      this.at = close + 1;
    } else {
      const start = this.at;
      while (
        this.at < this.source.length &&
        !isSpace(this.source[this.at]) &&
        this.source[this.at] !== '>' &&
        !(this.source[this.at] === '/' && this.source[this.at + 1] === '>')
      ) {
        this.at++;
      }
      raw = this.source.slice(start, this.at);
    }
    return this.withEntities(raw);
  }

  private closeTag(expected: string): void {
    this.at += 2;
    const name = this.name();
    while (isSpace(this.source[this.at])) this.at++;
    if (this.source[this.at] !== '>') {
      throw new Unreadable(`the closing tag </${name}> is not well-formed`);
    }
    this.at++;
    if (name !== expected) {
      throw new Unreadable(`<${expected}> is closed by </${name}>`);
    }
  }

  private text(): string {
    const next = this.source.indexOf('<', this.at);
    const end = next < 0 ? this.source.length : next;
    const raw = this.source.slice(this.at, end);
    this.at = end;
    return this.withEntities(raw);
  }

  // XML has five named entities; a character can be written by its number. Anything
  // else after `&` is not XML — `&nbsp;` is HTML.
  private withEntities(raw: string): string {
    if (!raw.includes('&')) return raw;
    return raw.replace(/&([^;&\s<]*)(;?)/g, (whole, body: string, semicolon: string) => {
      if (semicolon === ';') {
        const named = NAMED_ENTITIES[body];
        if (named !== undefined) return named;
        const number = /^#([0-9]+)$/.exec(body) ?? /^#x([0-9a-fA-F]+)$/.exec(body);
        if (number) {
          const code = Number.parseInt(number[1] as string, body[1] === 'x' ? 16 : 10);
          if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
        }
      }
      this.problems.push(`'${whole}' is not an entity of XML (write &amp; for an ampersand)`);
      return '';
    });
  }
}

// ─── what FHIR allows ──────────────────────────────────────────────────────

const words = (list: string): Set<string> => new Set(list.split(' '));

const ELEMENTS = words(
  'p br div h1 h2 h3 h4 h5 h6 a span b em i strong small big tt dfn q var abbr acronym cite ' +
    'blockquote hr address bdo kbd sub sup ul ol li dl dt dd pre table caption colgroup col ' +
    'thead tr tfoot tbody th td code samp img map area',
);
const ATTRIBUTES = words(
  'title style class id lang xml:lang xml:space dir accesskey tabindex span width align ' +
    'valign char charoff abbr axis headers scope rowspan colspan',
);
const ATTRIBUTES_OF: Record<string, Set<string>> = {
  a: words('href name charset type hreflang rel rev shape coords'),
  img: words('src border alt longdesc height width usemap ismap'),
  blockquote: words('cite'),
  q: words('cite'),
  map: words('name'),
  area: words('shape coords href nohref alt'),
  table: words('summary width border frame rules cellspacing cellpadding'),
  pre: words('space'),
  td: words('nowrap'),
};
const URL_ATTRIBUTES: Record<string, string[]> = {
  a: ['href'],
  area: ['href'],
  img: ['src', 'longdesc'],
  blockquote: ['cite'],
  q: ['cite'],
};

const INLINE = words(
  'a b em i strong small big sub sup code tt dfn q var abbr acronym cite bdo kbd samp',
);
// Elements that hold text: no block inside, at any depth.
const TEXT_HOLDERS = new Set([
  ...words('p h1 h2 h3 h4 h5 h6 pre address span caption dd dt'),
  ...INLINE,
]);
const BLOCKS = words('div pre table ul ol');
const BLOCKS_IN_PARAGRAPH = words('div blockquote table ol ul p');
const VOID = words('br img hr area');
const CHILDREN_OF: Record<string, Set<string>> = {
  table: words('tbody tr caption thead tfoot col colgroup'),
  tr: words('td th'),
  tbody: words('tr'),
  thead: words('tr'),
  tfoot: words('tr'),
  ul: words('li'),
  ol: words('li'),
  dl: words('dd dt'),
  map: words('area'),
};
const PARENTS_OF: Record<string, Set<string>> = {
  tr: words('table thead tfoot tbody'),
  tbody: words('table'),
  thead: words('table'),
  tfoot: words('table'),
  caption: words('table'),
  colgroup: words('table'),
  col: words('colgroup table'),
  th: words('tr thead tfoot'),
  td: words('tr thead tfoot'),
  li: words('ul ol'),
  dd: words('dl'),
  dt: words('dl'),
};

// Text that says something: a character other than white space and control characters.
// (A no-break space counts, as it does for the reference validator.)
const hasContent = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x20) return true;
  return false;
};

const URL_CHAR = /^[\p{Alphabetic}\p{Nd};?:@&=+$.,/%\-_~#[\]!'()*|]$/u;
const MIME_TYPE = /^(\w+|\*)\/([\w+-]+|\*)((;\s*(\w+)=\s*(\S+))?)$/;

// What is wrong with an address, or nothing.
function urlProblem(value: string): string | undefined {
  if (value === '') return 'is empty';
  if (value.startsWith('data:')) {
    const parts = value.slice(5).split(',');
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    if (parts.length < 2) return 'is a data: address without data';
    if (parts.length > 2) return 'is a data: address with a comma in the data';
    const head = (parts[0] as string).replace(/^\s+/, '');
    const type = head.endsWith(';base64') ? head.slice(0, head.lastIndexOf(';')) : head;
    if (type.trim() !== '' && !MIME_TYPE.test(type)) {
      return 'is a data: address with an invalid media type';
    }
    return undefined;
  }
  const bad = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (!URL_CHAR.test(ch)) bad.add(ch);
  }
  if (bad.size === 0) return undefined;
  const shown = [...bad].sort().map((ch) => JSON.stringify(ch));
  return `has ${shown.join(', ')}, not allowed in an address (percent-encode)`;
}

// The scheme a browser acts on: it drops leading spaces and control characters, and any
// tab or line break, before it reads the scheme, and reads it without regard to case.
function browserScheme(href: string): string | undefined {
  let seen = '';
  for (const ch of href) {
    if (ch === '\t' || ch === '\n' || ch === '\r' || (seen === '' && ch <= ' ')) continue;
    seen += ch;
  }
  const colon = seen.indexOf(':');
  return colon < 0 ? undefined : seen.slice(0, colon).toLowerCase();
}

const ACTIVE_SCHEMES = new Set(['javascript', 'vbscript']);
// Schemes that name something and are not an address to follow.
const NOT_LINKABLE = /^(urn|cid):[^ ]+$/;

// ─── checking ──────────────────────────────────────────────────────────────

class Findings {
  readonly list: NarrativeFinding[] = [];
  private readonly seen = new Set<string>();

  add(key: NarrativeKey, message: string, got?: string): void {
    const id = `${key}\u0000${message}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.list.push(got === undefined ? { key, message } : { key, message, got });
  }
}

/**
 * Read a narrative and check it. `findings` of key `syntax` mean the text is not the
 * XHTML FHIR asks for; when it could not be read at all there is nothing else.
 */
export function checkNarrative(source: string): NarrativeReport {
  const out = new Findings();
  const links: NarrativeLink[] = [];
  const { root, problems } = read(source);
  for (const problem of problems) out.add('syntax', problem);
  if (!root) return { findings: out.list, links };

  const colon = root.name.indexOf(':');
  const prefix = colon < 0 ? '' : root.name.slice(0, colon + 1);
  const local = (name: string): string =>
    prefix !== '' && name.startsWith(prefix) ? name.slice(prefix.length) : name;
  const declaration = prefix === '' ? 'xmlns' : `xmlns:${prefix.slice(0, -1)}`;
  const namespace = root.attrs.find(([name]) => name === declaration)?.[1];
  if (namespace !== XHTML_NS) {
    out.add(
      'syntax',
      namespace === undefined
        ? `the root element has no namespace (${declaration}="${XHTML_NS}")`
        : `the namespace of the root element is not ${XHTML_NS}`,
      namespace,
    );
  }
  if (local(root.name) !== 'div') {
    out.add('syntax', 'the root element is not <div>', root.name);
  }

  let content = false;
  // `above`: the names of the elements around, the nearest last.
  const visit = (element: XElement, above: string[], isRoot: boolean): void => {
    const name = local(element.name);
    if (!isRoot) {
      if (!ELEMENTS.has(name)) out.add('content', `<${name}> is not allowed`, name);
      const own = element.attrs.find(([attribute]) => attribute === 'xmlns')?.[1];
      if (own !== undefined && own !== XHTML_NS) {
        out.add('syntax', `<${name}> is in another namespace`, own);
      }
      placement(name, above);
    }
    for (const [attribute, value] of element.attrs) {
      if (attribute.startsWith('xmlns')) continue;
      if (!ATTRIBUTES.has(attribute) && !ATTRIBUTES_OF[name]?.has(attribute)) {
        out.add('content', `the attribute ${attribute} is not allowed on <${name}>`, attribute);
      }
      if (URL_ATTRIBUTES[name]?.includes(attribute)) address(name, attribute, value);
    }
    if (name === 'img') content = true;
    if (VOID.has(name) && element.children.length > 0) {
      out.add('content', `<${name}> has content`, name);
    }
    const allowed = CHILDREN_OF[name];
    const inside = [...above, name];
    for (const child of element.children) {
      if (isText(child)) {
        if (!hasContent(child.text)) continue;
        content = true;
        if (allowed) out.add('content', `text directly in <${name}>`, name);
      } else if (isElement(child)) {
        visit(child, inside, false);
      } else if (/^doctype/i.test(child.comment)) {
        // `<!--DOCTYPE …-->`: a declaration made to look like a comment.
        out.add('syntax', 'a DOCTYPE inside the text');
      }
    }
  };

  const placement = (name: string, above: string[]): void => {
    const parent = above[above.length - 1] as string;
    const allowed = CHILDREN_OF[parent];
    if (allowed && !allowed.has(name)) {
      out.add('content', `<${name}> directly in <${parent}>`, name);
    } else {
      const parents = PARENTS_OF[name];
      if (parents && !parents.has(parent)) {
        out.add(
          'content',
          `<${name}> outside ${[...parents].map((p) => `<${p}>`).join(' / ')}`,
          name,
        );
      }
    }
    for (let i = above.length - 1; i >= 0; i--) {
      const holder = above[i] as string;
      const block = holder === 'p' ? BLOCKS_IN_PARAGRAPH.has(name) : BLOCKS.has(name);
      if (TEXT_HOLDERS.has(holder) && block) {
        out.add('content', `<${name}> inside <${holder}>`, name);
        break;
      }
    }
    if (INLINE.has(name) && above.includes(name)) {
      out.add('content', `<${name}> inside <${name}>`, name);
    }
  };

  const address = (name: string, attribute: string, value: string): void => {
    const where = `${attribute} of <${name}>`;
    const problem = urlProblem(value);
    if (problem) out.add('url', `the ${where} ${problem}`, value);
    if (name === 'img' && attribute === 'src' && value.startsWith('#')) {
      links.push({ raw: value, image: true });
    }
    // What a reader follows: the href of a link and of an area of an image map.
    if ((name !== 'a' && name !== 'area') || value === '') return;
    if (value.startsWith('#')) {
      if (value !== '#') links.push({ raw: value, image: false });
      return;
    }
    const scheme = browserScheme(value);
    if (scheme !== undefined && ACTIVE_SCHEMES.has(scheme)) {
      out.add('url', `the ${where} runs a script (${scheme}:)`, value);
    } else if (NOT_LINKABLE.test(value)) {
      out.add('url', `the ${where} is a ${value.slice(0, 3)}: identifier, not a link`, value);
    }
  };

  visit(root, [], true);
  if (!content) out.add('empty', 'the narrative has no text and no image');
  return { findings: out.list, links };
}

export interface NarrativeAnchors {
  /** `id` of any element of the text. */
  ids: string[];
  /** `name` of an `<a>`. */
  names: string[];
}

/** What a link can point to inside a narrative. Nothing when the text cannot be read. */
export function narrativeAnchors(source: string): NarrativeAnchors {
  const ids: string[] = [];
  const names: string[] = [];
  const { root } = read(source);
  if (!root) return { ids, names };
  const colon = root.name.indexOf(':');
  const prefix = colon < 0 ? '' : root.name.slice(0, colon + 1);
  const todo: XElement[] = [root];
  while (todo.length > 0) {
    const element = todo.pop() as XElement;
    const name =
      prefix !== '' && element.name.startsWith(prefix)
        ? element.name.slice(prefix.length)
        : element.name;
    for (const [attribute, value] of element.attrs) {
      if (attribute === 'id') ids.push(value);
      else if (attribute === 'name' && name === 'a') names.push(value);
    }
    for (const child of element.children) if (isElement(child)) todo.push(child);
  }
  return { ids, names };
}
