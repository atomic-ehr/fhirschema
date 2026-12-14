import { describe, expect, it } from 'bun:test';
import type { FHIRSchema } from '../../src/converter/types';
import { type ValidateSettings, fromSchemas, validate } from '../../src/index';
import { checkNarrative, narrativeAnchors } from '../../src/validator/xhtml';
import cases from '../cases/narrative/java-7.0.10.json';
import { buildResolverMap, loadPackageFixtures, packageFixturesAvailable } from '../test-helpers';

// The narrative of a resource (`text.div`, type xhtml) is read as XHTML and held to what
// FHIR allows in it. DESIGN.md §5.19.
//
//  - fs123, key `syntax`  — the text cannot be read, has an entity XML does not have, a
//    wrong namespace or root. A text that cannot be read is checked no further.
//  - fs124, key `content` — an element, an attribute or a nesting FHIR does not allow.
//  - fs125, key `url`     — an address that is not one, runs a script, or is not a link.
//  - fs126, key `link`    — `#x` in a link or an image, and nothing has that id.
//  - fs127, key `empty`   — no text and no image.
//
// The answers of the Java validator (7.0.10) on 161 resources are in
// test/cases/narrative/java-7.0.10.json; the last block runs them.

const NS = '<div xmlns="http://www.w3.org/1999/xhtml">';
const div = (inner: string) => `${NS}${inner}</div>`;

const found = (source: string) =>
  checkNarrative(source).findings.map((f) => (f.got === undefined ? f.key : `${f.key} ${f.got}`));
const links = (source: string) =>
  checkNarrative(source).links.map((l) => `${l.image ? 'img' : 'a'} ${l.raw}`);

describe('reading the text', () => {
  it('a plain text is fine', () => {
    expect(checkNarrative(div('<p>Hello <b>world</b></p>'))).toEqual({ findings: [], links: [] });
  });

  it.each([
    ['an empty string', ''],
    ['text without an element', 'hello'],
    ['a comment that does not end', `${NS}<!-- x</div>`],
    ['an instruction that does not end', `${NS}<?x </div>`],
    ['a CDATA section that does not end', `${NS}<![CDATA[x</div>`],
    ['an attribute value that does not end', `${NS}<p title="x>t</p></div>`],
    ['a tag that does not end', `${NS}<p`],
    ['a tag with `=` and no name', div('<p =>t</p>')],
    ['a closing tag with more than the name', div('<p>t</p x>')],
    ['a closing tag of another element', div('<p>t</b>')],
    ['an element that is not closed', `${NS}<p>t</div>`],
    ['`&` that starts no entity', div('a & b')],
    ['`<` in the text', div('a < b')],
    ['a DOCTYPE that does not end', '<!DOCTYPE div'],
    ['a DOCTYPE with declarations of its own', `<!DOCTYPE div [ <!ENTITY x "y"> ]>${div('t')}`],
    ['a DOCTYPE inside the root', div('<!DOCTYPE div>t')],
    ['a prefix that is not declared', '<h:div xmlns="http://www.w3.org/1999/xhtml">x</h:div>'],
  ])('%s cannot be read', (_what, source) => {
    expect(found(source)).toEqual(['syntax']);
  });

  it.each([
    ['a DOCTYPE with declarations of its own', `<!DOCTYPE div [ <!ENTITY x "y"> ]>${div('t')}`],
    ["a '<' that does not start an element", div('a < b')],
  ])('%s is said so', (what, source) => {
    expect(checkNarrative(source).findings.map((f) => f.message)).toEqual([
      what === "a '<' that does not start an element"
        ? "a '<' that does not start an element (write &lt;)"
        : what,
    ]);
  });

  it('a text that cannot be read is checked no further', () => {
    const report = checkNarrative(`${NS}<font><a href="#nope">x</a></font><p>t</div>`);
    expect(report.findings.map((f) => f.key)).toEqual(['syntax']);
    expect(report.links).toEqual([]);
  });

  it.each([
    ['a DOCTYPE before the root', `<!DOCTYPE div>${div('t')}`],
    ['an XML declaration', `<?xml version="1.0"?>${div('t')}`],
    ['an instruction inside', div('<?php x ?>t')],
    ['white space before the root', `\n  ${div('t')}`],
    ['text after the root', `${div('t')}tail`],
    ['a comment inside', div('<!-- note -->t')],
    ['single quotes around a value', div("<p title='x'>t</p>")],
    ['an element closed in its own tag', div('t<br/>')],
  ])('%s is read', (_what, source) => {
    expect(found(source)).toEqual([]);
  });

  it('nesting is read down to 499 elements inside the root', () => {
    const nested = (n: number) => div(`${'<div>'.repeat(n)}x${'</div>'.repeat(n)}`);
    expect(found(nested(499))).toEqual([]);
    expect(found(nested(500))).toEqual(['syntax']);
  });
});

describe('entities', () => {
  it.each([
    ['the five of XML', div('&quot;&amp;&apos;&lt;&gt;')],
    ['a decimal character reference', div('&#160;x')],
    ['a hexadecimal one', div('&#xA0;x')],
    ['the last code point', div('&#x10FFFF;')],
  ])('%s is fine', (_what, source) => {
    expect(found(source)).toEqual([]);
  });

  it.each([
    ['an entity of HTML', div('a&nbsp;b')],
    ['another one', div('&copy; 2020')],
    ['an entity without `;`', div('a &amp b')],
    ['`&#X` in upper case', div('&#XA0;x')],
    ['the character zero', div('&#0;x')],
    ['a code point past the last one', div('&#x110000;x')],
    ['an entity of HTML in an attribute', div('<p title="&nbsp;">t</p>')],
  ])('%s is fs123', (_what, source) => {
    expect(found(source)).toEqual(['syntax']);
  });

  it('a character reference is part of the value: a script scheme split by one is found', () => {
    expect(found(div('<a href="java&#10;script:x">x</a>'))).toContain('url java\nscript:x');
  });
});

describe('the root', () => {
  it.each([
    ['no namespace', '<div>t</div>'],
    ['another namespace', '<div xmlns="http://example.org/x">t</div>'],
    ['a root that is not div', '<p xmlns="http://www.w3.org/1999/xhtml">t</p>'],
    ['another namespace on an element inside', div('<p xmlns="http://example.org/x">t</p>')],
  ])('%s is fs123', (_what, source) => {
    expect(checkNarrative(source).findings.map((f) => f.key)).toEqual(['syntax']);
  });

  it('the finding names what was found instead', () => {
    expect(found('<div xmlns="http://example.org/x">t</div>')).toEqual([
      'syntax http://example.org/x',
    ]);
    expect(found('<p xmlns="http://www.w3.org/1999/xhtml">t</p>')).toEqual(['syntax p']);
  });

  it('the same namespace stated again inside is fine', () => {
    expect(found(div('<p xmlns="http://www.w3.org/1999/xhtml">t</p>'))).toEqual([]);
  });

  it('with a prefix on the root, elements are named with it', () => {
    const source =
      '<h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:p>x</h:p><h:font>y</h:font></h:div>';
    expect(found(source)).toEqual(['content font']);
  });

  it('an attribute FHIR does not allow on the root is fs124', () => {
    expect(found('<div xmlns="http://www.w3.org/1999/xhtml" href="a b">x</div>')).toEqual([
      'content href',
    ]);
  });
});

describe('elements and attributes', () => {
  it.each([
    ['script', div('<script>x</script>t'), 'script'],
    ['font', div('<font>t</font>'), 'font'],
    ['an unknown one', div('<blink>t</blink>'), 'blink'],
    ['a known one in upper case', div('<P>t</P>'), 'P'],
  ])('element %s is fs124', (_what, source, name) => {
    expect(found(source)).toEqual([`content ${name}`]);
  });

  it('every element of the list is allowed', () => {
    const inline =
      'a span b em i strong small big tt dfn q var abbr acronym cite bdo kbd sub sup code samp';
    const text = inline
      .split(' ')
      .map((name) => `<${name}>x</${name}>`)
      .join('');
    const source = div(
      `<p>${text}<br/></p><h1>a</h1><h2>a</h2><h3>a</h3><h4>a</h4><h5>a</h5><h6>a</h6>` +
        '<blockquote>a</blockquote><hr/><address>a</address><pre>a</pre>' +
        '<ul><li>a</li></ul><ol><li>a</li></ol><dl><dt>a</dt><dd>b</dd></dl>' +
        '<table><caption>c</caption><colgroup><col/></colgroup><col/>' +
        '<thead><tr><th>a</th></tr></thead><tfoot><tr><td>a</td></tr></tfoot>' +
        '<tbody><tr><td>a</td></tr></tbody></table>' +
        '<img src="http://x.org/a.png" alt="a"/><map name="m"><area alt="a"/></map><div>a</div>',
    );
    expect(found(source)).toEqual([]);
  });

  it('the attributes any element may have', () => {
    const general =
      'title style class id lang xml:lang dir accesskey tabindex span width align valign ' +
      'char charoff abbr axis headers scope rowspan colspan';
    const attributes = general
      .split(' ')
      .map((name) => `${name}="x"`)
      .join(' ');
    expect(found(div(`<p ${attributes}>t</p>`))).toEqual([]);
  });

  it.each([
    ['an event handler', div('<p onclick="x()">t</p>'), 'onclick'],
    ['an unknown attribute', div('<p data-x="1">t</p>'), 'data-x'],
  ])('%s is fs124', (_what, source, name) => {
    expect(found(source)).toEqual([`content ${name}`]);
  });

  it('xml:space is let through', () => {
    // The Java validator notes it as information.
    expect(found(div('<p xml:space="preserve">t</p>'))).toEqual([]);
  });

  it('an attribute that starts with xmlns is a declaration, not content', () => {
    expect(found(div('<p xmlns:x="http://x.org" xmlnsfoo="1">x</p>'))).toEqual([]);
  });

  it('an attribute stated twice cannot be read', () => {
    expect(found(div('<p id="a" id="b">t</p>'))).toEqual(['syntax']);
  });

  it.each([
    [
      'a',
      '<a href="http://x.org" name="n" charset="c" type="t" hreflang="en" rel="r" rev="v" shape="s" coords="1">x</a>',
      '<p href="http://x.org">y</p>',
      'href',
    ],
    [
      'img',
      '<img src="http://x.org/a" border="0" alt="a" longdesc="http://x.org/d" height="1" width="1" usemap="#m" ismap="ismap"/>',
      '<p src="x">y</p>',
      'src',
    ],
    [
      'table',
      '<table summary="s" width="1" border="1" frame="f" rules="r" cellspacing="1" cellpadding="1"><tr><td>x</td></tr></table>',
      '<p summary="s">y</p>',
      'summary',
    ],
    ['pre', '<pre space="preserve">x</pre>', '<p space="preserve">y</p>', 'space'],
    [
      'td',
      '<table><tr><td nowrap="nowrap">x</td></tr></table>',
      '<table><tr><th nowrap="nowrap">y</th></tr></table>',
      'nowrap',
    ],
    ['blockquote', '<blockquote cite="http://x.org">x</blockquote>', '<p cite="x">y</p>', 'cite'],
    ['map', '<map name="m"><area alt="a"/></map>t', '<p name="m">y</p>', 'name'],
  ])('the attributes of <%s> are its own', (_element, allowed, elsewhere, name) => {
    expect(found(div(allowed))).toEqual([]);
    expect(found(div(elsewhere))).toEqual([`content ${name}`]);
  });

  it('the same problem twice is said once; two problems are two', () => {
    expect(found(div('<font>a</font><font>b</font><blink>c</blink>'))).toEqual([
      'content font',
      'content blink',
    ]);
  });
});

describe('nesting', () => {
  it.each([
    ['a div in a paragraph', '<p><div>x</div></p>', 'div'],
    ['a list in a paragraph', '<p><ul><li>x</li></ul></p>', 'ul'],
    ['a paragraph in a paragraph', '<p><p>x</p></p>', 'p'],
    ['a paragraph in a paragraph, deeper', '<p><span><p>x</p></span></p>', 'p'],
    ['a table deep in a paragraph', '<p><b><table><tr><td>x</td></tr></table></b></p>', 'table'],
    ['a link in a link', '<a href="http://x.org/a"><a href="http://x.org/b">x</a></a>', 'a'],
    ['b in b', '<b><b>x</b></b>', 'b'],
    ['em in em, through another element', '<em><b><em>x</em></b></em>', 'em'],
    ['a div in a span', '<span><div>x</div></span>', 'div'],
    ['a div deep in b', '<div><b><span><div>x</div></span></b></div>', 'div'],
    ['pre in a heading', '<h1><pre>x</pre></h1>', 'pre'],
    ['pre in an address', '<address><pre>x</pre></address>', 'pre'],
    ['a table in a heading', '<h6><table><tr><td>x</td></tr></table></h6>', 'table'],
    ['a list in a caption', '<table><caption><ul><li>x</li></ul></caption></table>', 'ul'],
    ['a list in dd', '<dl><dd><ol><li>x</li></ol></dd></dl>', 'ol'],
    ['content in br', '<br>x</br>t', 'br'],
    ['content in hr', '<hr>x</hr>', 'hr'],
    ['content in area', '<map><area>x</area></map>t', 'area'],
    ['text in a table', '<table>x<tr><td>a</td></tr></table>', 'table'],
    ['text in a row', '<table><tr>x<td>a</td></tr></table>', 'tr'],
    ['text in a list', '<ul>x<li>a</li></ul>', 'ul'],
    ['a paragraph in a list', '<ul><p>x</p></ul>', 'p'],
    ['a paragraph in dl', '<dl><p>a</p></dl>', 'p'],
    ['a paragraph in a map', '<map name="m"><p>a</p></map>', 'p'],
    ['a row outside a table', '<tr><td>x</td></tr>', 'tr'],
    ['tbody outside a table', '<tbody><tr><td>a</td></tr></tbody>', 'tbody'],
    ['a cell in thead', '<table><thead><td>a</td></thead></table>', 'td'],
    ['a caption outside a table', '<caption>c</caption>', 'caption'],
    ['col outside a table', '<p><col/></p>t', 'col'],
    ['li outside a list', '<li>x</li>', 'li'],
    ['dd outside dl', '<dd>a</dd>', 'dd'],
  ])('%s is fs124', (_what, inner, name) => {
    expect(found(div(inner))).toEqual([`content ${name}`]);
  });

  it.each([
    ['a blockquote in a span', '<span><blockquote>x</blockquote></span>'],
    ['a paragraph in b', '<b><p>x</p></b>'],
    ['a span in a span', '<span><span>x</span></span>'],
    ['a list in a cell', '<table><tr><td><ul><li>x</li></ul></td></tr></table>'],
    ['a div in a div', '<div><div>x</div></div>'],
    ['white space between rows', '<table>\n <tr>\n <td>a</td>\n </tr>\n</table>'],
  ])('%s is fine', (_what, inner) => {
    expect(found(div(inner))).toEqual([]);
  });
});

describe('addresses', () => {
  it.each([
    ['an absolute address', '<a href="http://x.org/a?b=1&amp;c=2#d">x</a>'],
    ['a relative one', '<a href="Patient/1">x</a>'],
    ['mailto', '<a href="mailto:a@x.org">x</a>'],
    ['ftp', '<a href="ftp://x.org/a">x</a>'],
    [
      'every character of an address',
      `<a href="http://x.org/a;b?c:d@e&amp;f=g+h$i.j,k/l%20m-n_o~p#q[r]!s't(u)*v|w">x</a>`,
    ],
    ['letters and digits of any script', '<a href="http://x.org/٣é中">x</a>'],
    ['cite on a quote', '<q cite="http://x.org/q">q</q>'],
    [
      'data: with a type',
      '<img src="data:image/png;base64,AAAA" alt="a"/><img src="data:text/plain;charset=utf-8,hi" alt="b"/><img src="data:*/*,x" alt="c"/>',
    ],
    ['data: with commas at the end', '<img src="data:text/plain,hi,," alt="a"/>'],
    ['data: with a space before the type', '<img src="data: image/png;base64,AAAA" alt="a"/>'],
    ['a script scheme on an image', '<img src="javascript:x" alt="a"/>'],
    ['urn on an image', '<img src="urn:uuid:1" alt="a"/>'],
    ['urn: and nothing after', '<a href="urn:">x</a>'],
    ['a scheme that only starts with urn', '<a href="urnx:abc">x</a>'],
  ])('%s is fine', (_what, inner) => {
    expect(found(div(inner))).toEqual([]);
  });

  it.each([
    ['an empty href', '<a href="">x</a>', ''],
    ['a space', '<a href="http://x.org/a b">x</a>', 'http://x.org/a b'],
    ['a quote', '<a href="http://x.org/&quot;a&quot;">x</a>', 'http://x.org/"a"'],
    ['a brace', '<a href="http://x.org/{a}">x</a>', 'http://x.org/{a}'],
    ['a backslash', '<a href="http://x.org/a\\b^c">x</a>', 'http://x.org/a\\b^c'],
    ['a symbol that is no letter', '<a href="http://x.org/😀">x</a>', 'http://x.org/😀'],
    ['a space in src', '<img src="a b.png" alt="a"/>', 'a b.png'],
    ['a space in longdesc', '<img src="a.png" longdesc="a b" alt="a"/>', 'a b'],
    ['a space in cite of q', '<q cite="a b">q</q>', 'a b'],
    ['a space in cite of blockquote', '<blockquote cite="a b">q</blockquote>', 'a b'],
    ['a space in href of area', '<map><area href="a b" alt="a"/></map>t', 'a b'],
    [
      'data: without a comma',
      '<img src="data:image/png;base64" alt="a"/>',
      'data:image/png;base64',
    ],
    ['data: and nothing else', '<img src="data:" alt="a"/>', 'data:'],
    ['data: with half a type', '<img src="data:image,AAAA" alt="a"/>', 'data:image,AAAA'],
    ['javascript:', '<a href="javascript:alert(1)">x</a>', 'javascript:alert(1)'],
    ['vbscript:, in any case', '<a href="VBScript:x">x</a>', 'VBScript:x'],
    ['javascript: on an area', '<map><area href="javascript:x" alt="a"/></map>t', 'javascript:x'],
    ['urn:', '<a href="urn:uuid:1">x</a>', 'urn:uuid:1'],
    ['cid:', '<a href="cid:abc">x</a>', 'cid:abc'],
    ['urn: on an area', '<map><area href="urn:uuid:1" alt="a"/></map>t', 'urn:uuid:1'],
  ])('%s is fs125', (_what, inner, got) => {
    expect(found(div(inner))).toEqual([`url ${got}`]);
  });

  it('a script scheme is read the way a browser reads it', () => {
    // Leading control characters and spaces, and tab / CR / LF anywhere, do not count.
    // Such an address also has a character an address may not have: two findings.
    for (const href of [
      ' JavaScript:x',
      'java&#10;script:x',
      'java&#13;script:x',
      '&#1;javascript:x',
    ]) {
      const messages = checkNarrative(div(`<a href="${href}">x</a>`)).findings.map((f) => f.key);
      expect(messages).toEqual(['url', 'url']);
    }
    // A space inside the name of the scheme: not a script, only a bad character.
    expect(found(div('<a href="java script:x">x</a>'))).toEqual(['url java script:x']);
  });
});

describe('an empty text', () => {
  it.each([
    ['nothing in the root', div('')],
    ['a root closed in its own tag', '<div xmlns="http://www.w3.org/1999/xhtml"/>'],
    ['white space only', div(' \n\t ')],
    ['control characters only', div('\u0001\t\n ')],
    ['a comment only', div('<!-- x -->')],
    ['elements without text', div('<p><b></b></p>')],
  ])('%s is fs127', (_what, source) => {
    expect(found(source)).toEqual(['empty']);
  });

  it.each([
    ['an image and no text', div('<img src="http://x.org/a.png" alt="a"/>')],
    ['an image inside a paragraph', div('<p><img src="http://x.org/a.png" alt="a"/></p>')],
    ['a no-break space', div('\u00a0')],
    ['a character reference', div('&#160;')],
    ['text deep inside', div('<table><tr><td>x</td></tr></table>')],
  ])('%s is content', (_what, source) => {
    expect(found(source)).toEqual([]);
  });
});

describe('what the text links to and can be linked at', () => {
  it('`#x` in a link, an area and an image is a link into the resource', () => {
    const source = div(
      '<a href="#a">1</a><a href="#a">2</a><a href="#">3</a><img src="#b" alt="b"/>' +
        '<img src="#" alt="c"/><map><area href="#c" alt="d"/></map><q cite="#d">q</q>' +
        '<a name="#e">e</a><a href="http://x.org/#f">f</a>',
    );
    // `#` alone leads to the top of the page — but an image has to show something.
    expect(links(source)).toEqual(['a #a', 'a #a', 'img #b', 'img #', 'a #c']);
  });

  it('anchors: the id of any element, the name of a link', () => {
    const source = div(
      '<p id="p1">a<a name="n1" id="i1">b</a><span name="n2">c</span></p><h:x id="q"/>',
    );
    const anchors = narrativeAnchors(source);
    expect([...anchors.ids].sort()).toEqual(['i1', 'p1', 'q']);
    expect([...anchors.names]).toEqual(['n1']);
  });

  it('with a prefix on the root a link is `<h:a>`', () => {
    const anchors = narrativeAnchors(
      '<h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:a name="n" id="i">x</h:a><a name="m">y</a></h:div>',
    );
    expect([...anchors.ids]).toEqual(['i']);
    expect([...anchors.names].sort()).toEqual(['m', 'n']);
  });

  it('a text that cannot be read has no anchors', () => {
    expect(narrativeAnchors('<div><p id="a">')).toEqual({ ids: [], names: [] });
  });
});

// ─── through validate ────────────────────────────────────────────────────────

const CORE = 'http://hl7.org/fhir/StructureDefinition/';
const def = (name: string, more: Record<string, unknown>) =>
  ({ url: `${CORE}${name}`, name, type: name, ...more }) as unknown as FHIRSchema;
const resource = (name: string, elements: Record<string, unknown>) =>
  def(name, {
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: `${CORE}DomainResource`,
    elements: { resourceType: { type: 'code' }, ...elements },
  });
const type = (name: string, elements: Record<string, unknown>) =>
  def(name, { kind: 'complex-type', class: 'type', elements });

const MODEL: FHIRSchema[] = [
  def('Resource', { kind: 'resource', class: 'resource', elements: { id: { type: 'string' } } }),
  def('DomainResource', {
    kind: 'resource',
    class: 'resource',
    derivation: 'specialization',
    base: `${CORE}Resource`,
    elements: { text: { type: 'Narrative' }, contained: { type: 'Resource', array: true } },
  }),
  type('Narrative', { status: { type: 'code' }, div: { type: 'xhtml' } }),
  type('Part', { id: { type: 'string' }, label: { type: 'string' }, note: { type: 'Narrative' } }),
  resource('Thing', { name: { type: 'string' }, part: { type: 'Part', array: true } }),
];

const registry = (schemas: FHIRSchema[]): ((ref: string) => FHIRSchema | undefined) => {
  const map = new Map<string, FHIRSchema>();
  for (const s of schemas) {
    map.set(s.url, s);
    map.set(s.name, s);
  }
  return (ref) => map.get(ref);
};
const run = (data: unknown, settings?: ValidateSettings) =>
  validate({ resolve: fromSchemas(registry(MODEL)), ...(settings ? { settings } : {}) }, [], data);
const thing = (inner: string | undefined, more: Record<string, unknown> = {}) => ({
  resourceType: 'Thing',
  ...(inner === undefined ? {} : { text: { status: 'generated', div: div(inner) } }),
  ...more,
});
const brief = (
  issues: Array<{ code: string; path: (string | number)[]; rule?: { key?: unknown } }>,
) => issues.map((i) => `${i.code} ${String(i.rule?.key ?? '')} @${i.path.join('.')}`);
const check = async (data: unknown, settings?: ValidateSettings) =>
  brief((await run(data, settings)).issues);

describe('validate: the narrative of a resource', () => {
  it('a good text gives nothing', async () => {
    const result = await run(thing('<p>Hello</p>'));
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.notChecked).toBeUndefined();
  });

  it('a finding is an error on the div, addressed by what it is about', async () => {
    const result = await run(thing('<font>x</font>'));
    expect(result.valid).toBe(false);
    expect(result.issues.map(({ schemaPaths, message, ...issue }) => issue)).toEqual([
      {
        code: 'fs124',
        severity: 'error',
        path: ['text', 'div'],
        rule: { rule: 'narrative', key: 'content' },
        got: 'font',
      },
    ]);
    expect(result.issues[0]?.message).toContain('font');
  });

  it('one code for each kind of finding', async () => {
    expect(await check(thing('a & b'))).toEqual(['fs123 syntax @text.div']);
    expect(await check(thing('<blink>x</blink>'))).toEqual(['fs124 content @text.div']);
    expect(await check(thing('<a href="a b">x</a>'))).toEqual(['fs125 url @text.div']);
    expect(await check(thing('<a href="#nope">x</a>'))).toEqual(['fs126 link @text.div']);
    expect(await check(thing(''))).toEqual(['fs127 empty @text.div']);
  });

  it('several findings of one text are all reported', async () => {
    expect(await check(thing('<font><a href="a b">x</a></font><a href="#nope">y</a>'))).toEqual([
      'fs124 content @text.div',
      'fs125 url @text.div',
      'fs126 link @text.div',
    ]);
  });

  it('an empty string is a text that cannot be read', async () => {
    const data = { resourceType: 'Thing', text: { status: 'generated', div: '' } };
    expect(await check(data)).toEqual(['fs123 syntax @text.div']);
  });

  it('a value that is not a string is a type error, and is not read', async () => {
    const data = { resourceType: 'Thing', text: { status: 'generated', div: 5 } };
    expect(await check(data)).toEqual(['fs101  @text.div']);
  });

  it('a resource without a text has nothing to check', async () => {
    expect(await check(thing(undefined, { name: 'x' }))).toEqual([]);
  });

  it('every value of type xhtml is checked, wherever it is', async () => {
    const data = thing('<p>ok</p>', {
      part: [{ label: 'a', note: { status: 'generated', div: div('<font>x</font>') } }],
    });
    expect(await check(data)).toEqual(['fs124 content @part.0.note.div']);
  });

  it('the same text in two places is reported in both', async () => {
    const note = { status: 'generated', div: div('<font>x</font>') };
    const data = thing(undefined, { part: [{ note }, { note }] });
    expect(await check(data)).toEqual([
      'fs124 content @part.0.note.div',
      'fs124 content @part.1.note.div',
    ]);
  });

  it('a contained resource has a text of its own', async () => {
    const data = thing('<a href="#c1">c</a>', {
      contained: [
        {
          resourceType: 'Thing',
          id: 'c1',
          text: { status: 'generated', div: div('<font>x</font>') },
        },
      ],
    });
    expect(await check(data)).toEqual(['fs124 content @contained.0.text.div']);
  });
});

describe('validate: links into the resource', () => {
  const link = (name: string) => `<a href="#${name}">x</a>`;
  const image = (name: string) => `<img src="#${name}" alt="a"/>`;
  const LINK = ['fs126 link @text.div'];

  it('the id of the resource is a target', async () => {
    expect(await check(thing(link('t1'), { id: 't1' }))).toEqual([]);
    expect(await check(thing(link('t2'), { id: 't1' }))).toEqual(LINK);
  });

  it('the id of an element is a target', async () => {
    expect(await check(thing(link('p1'), { part: [{ id: 'p1', label: 'a' }] }))).toEqual([]);
  });

  it('the id of a contained resource is a target', async () => {
    const contained = [{ resourceType: 'Thing', id: 'c1', name: 'c' }];
    expect(await check(thing(link('c1'), { contained }))).toEqual([]);
    expect(await check(thing(image('c1'), { contained }))).toEqual([]);
  });

  it('an id in the text is a target; so is the name of a link', async () => {
    expect(await check(thing(`${link('here')}<p id="here">t</p>`))).toEqual([]);
    expect(await check(thing(`${link('here')}<a name="here">t</a>`))).toEqual([]);
    // `name` on anything but a link is not allowed at all, and is no target
    expect(await check(thing(`${link('here')}<span name="here">t</span>`))).toEqual([
      'fs124 content @text.div',
      'fs126 link @text.div',
    ]);
  });

  it('an id in another text of the resource is a target', async () => {
    const part = [{ note: { status: 'generated', div: div('<p id="far">t</p>') } }];
    expect(await check(thing(link('far'), { part }))).toEqual([]);
  });

  it('the name is taken as written, then percent-decoded', async () => {
    expect(await check(thing(`${link('a%20b')}<p id="a b">t</p>`))).toEqual([]);
    expect(await check(thing(`${link('a%20b')}<p id="a%20b">t</p>`))).toEqual([]);
    expect(await check(thing(`${link('a b')}<p id="a%20b">t</p>`))).toEqual([
      'fs125 url @text.div',
      'fs126 link @text.div',
    ]);
    // not percent-encoding at all: the name as written is all there is
    expect(await check(thing(`${link('100%')}<p id="100%">t</p>`))).toEqual([]);
    expect(await check(thing(link('100%')))).toEqual(LINK);
  });

  it('an image is found by an id only, not by the name of a link', async () => {
    expect(await check(thing(`${image('here')}<p id="here">t</p>`))).toEqual([]);
    expect(await check(thing(`${image('here')}<a name="here">t</a>`))).toEqual(LINK);
  });

  it('`#` alone: fine on a link, nothing to show on an image', async () => {
    expect(await check(thing('<a href="#">top</a>'))).toEqual([]);
    expect(await check(thing('<img src="#" alt="a"/>'))).toEqual(LINK);
  });

  it('a link on an area is a link', async () => {
    expect(await check(thing('<map><area href="#nope" alt="a"/></map>t'))).toEqual(LINK);
    expect(await check(thing('<map><area href="#t1" alt="a"/></map>t', { id: 't1' }))).toEqual([]);
  });

  it('`cite` is not a link', async () => {
    expect(await check(thing('<q cite="#nope">q</q>'))).toEqual([]);
  });

  it('one issue for each name, however often it is linked to', async () => {
    const result = await run(thing(`${link('a')}${link('a')}${link('b')}${image('a')}`));
    expect(result.issues.map((i) => `${i.code} ${i.got}`)).toEqual(['fs126 #a', 'fs126 #b']);
    expect(result.issues[0]?.message).toBe('the link #a leads to nothing in the resource');
  });

  it('the message says whether it is a link or an image', async () => {
    const result = await run(thing(image('a')));
    expect(result.issues[0]?.message).toBe('the image #a leads to nothing in the resource');
    expect(result.issues[0]?.expected).toBe(
      'the id of an element of the resource, or an id in its narrative',
    );
  });

  it('a contained resource may link to what its container has', async () => {
    const inner = (name: string) => ({
      resourceType: 'Thing',
      id: 'c1',
      text: { status: 'generated', div: div(link(name)) },
    });
    const outer = (name: string) =>
      thing('<a href="#c1">c</a><p id="outer-text">t</p>', {
        id: 'o1',
        part: [{ id: 'p1' }],
        contained: [inner(name)],
      });
    expect(await check(outer('o1'))).toEqual([]);
    expect(await check(outer('p1'))).toEqual([]);
    expect(await check(outer('outer-text'))).toEqual([]);
    expect(await check(outer('nope'))).toEqual(['fs126 link @contained.0.text.div']);
  });
});

describe('validate: the settings of the rule `narrative`', () => {
  const BAD = '<font><a href="a b">x</a></font><a href="#nope">y</a>';

  it('skipped as a whole: the text is not read, and the result says so once', async () => {
    const result = await run(thing(BAD), { skip: [{ rule: 'narrative' }] });
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.notChecked).toEqual([{ rule: 'narrative', count: 1 }]);
  });

  it('skipped by key: the other findings stay', async () => {
    const result = await run(thing(BAD), { skip: [{ rule: 'narrative', key: 'content' }] });
    expect(brief(result.issues)).toEqual(['fs125 url @text.div', 'fs126 link @text.div']);
    expect(result.notChecked).toEqual([{ rule: 'narrative', key: 'content', count: 1 }]);
  });

  it('links can be skipped apart from the rest', async () => {
    const result = await run(thing(BAD), { skip: [{ rule: 'narrative', key: 'link' }] });
    expect(brief(result.issues)).toEqual(['fs124 content @text.div', 'fs125 url @text.div']);
    expect(result.notChecked).toEqual([{ rule: 'narrative', key: 'link', count: 1 }]);
  });

  it('several keys in one entry', async () => {
    const settings = { skip: [{ rule: 'narrative' as const, key: ['content', 'url', 'link'] }] };
    expect(await check(thing(BAD), settings)).toEqual([]);
  });

  it('the level can be changed for all of it, or for one key', async () => {
    const all = await run(thing(BAD), { severity: [{ rule: 'narrative', level: 'warning' }] });
    expect(all.issues.map((i) => i.severity)).toEqual(['warning', 'warning', 'warning']);
    expect(all.valid).toBe(true);

    const one = await run(thing(BAD), {
      severity: [{ rule: 'narrative', key: 'link', level: 'information' }],
    });
    expect(one.issues.map((i) => `${i.code} ${i.severity}`)).toEqual([
      'fs124 error',
      'fs125 error',
      'fs126 information',
    ]);
    expect(one.valid).toBe(false);
  });

  it('the rule has no schema and no path', async () => {
    const bad = (settings: unknown) => run(thing('x'), settings as ValidateSettings);
    await expect(
      bad({ skip: [{ rule: 'narrative', schema: `${CORE}Narrative` }] }),
    ).rejects.toThrow(/rule "narrative" has no "schema"/);
    await expect(bad({ skip: [{ rule: 'narrative', path: 'div' }] })).rejects.toThrow(
      /rule "narrative" has no "path"/,
    );
  });

  it('the invariants txt-1 and txt-2 stay skipped by default', async () => {
    const result = await run(thing('<p>ok</p>'));
    expect(result.issues).toEqual([]);
  });
});

// ─── on the real schemas ─────────────────────────────────────────────────────

const R4 = 'hl7.fhir.r4.core';
const available = packageFixturesAvailable(R4);
const schemas: FHIRSchema[] = available ? loadPackageFixtures(R4) : [];
const map = buildResolverMap(schemas);
const real = async (data: unknown) => {
  const result = await validate({ resolve: fromSchemas((ref) => map.get(ref)) }, [], data);
  return result.issues
    .filter((i) => (i.severity ?? 'error') === 'error')
    .map((i) => `${i.code} ${String(i.rule?.key ?? '')} @${i.path.join('.')}`);
};

describe.skipIf(!available)('R4: links between the entries of a Bundle', () => {
  const text = (inner: string) => ({ status: 'generated', div: div(inner) });
  const entry = (id: string, inner: string, more: Record<string, unknown> = {}) => ({
    fullUrl: `http://example.org/fhir/Patient/${id}`,
    resource: { resourceType: 'Patient', id, text: text(inner), ...more },
  });
  const bundle = (...entries: unknown[]) => ({
    resourceType: 'Bundle',
    type: 'collection',
    entry: entries,
  });

  it('a link that leads nowhere in its resource may lead to another entry', async () => {
    const data = bundle(entry('a', '<a href="#b">x</a>'), entry('b', '<p>t</p>'));
    expect(await real(data)).toEqual([]);
  });

  it('… or to an id in the text of another entry', async () => {
    const data = bundle(entry('a', '<a href="#far">x</a>'), entry('b', '<p id="far">t</p>'));
    expect(await real(data)).toEqual([]);
  });

  it('… but an image does not', async () => {
    const data = bundle(entry('a', '<img src="#b" alt="a"/>'), entry('b', '<p>t</p>'));
    expect(await real(data)).toEqual(['fs126 link @entry.0.resource.text.div']);
  });

  it('nothing in the Bundle has the id: fs126 on the entry that links', async () => {
    const data = bundle(entry('a', '<p>t</p>'), entry('b', '<a href="#nope">x</a>'));
    expect(await real(data)).toEqual(['fs126 link @entry.1.resource.text.div']);
  });

  it('a resource on its own does not see a Bundle', async () => {
    const { resource: alone } = entry('a', '<a href="#b">x</a>');
    expect(await real(alone)).toEqual(['fs126 link @text.div']);
  });
});

type Case = {
  name: string;
  div: string;
  java: number;
  ours: string[];
  rest?: Record<string, unknown>;
};

describe.skipIf(!available)('R4: the 161 resources the Java validator was run on', () => {
  const table = cases as Case[];

  it('the table is whole', () => {
    expect(table.length).toBe(161);
    expect(table.filter((c) => c.java > 0).length).toBe(101);
  });

  it.each(table.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const data = {
      resourceType: 'Patient',
      id: c.name,
      text: { status: 'generated', div: c.div },
      ...c.rest,
    };
    const issues = await real(data);
    expect(issues.map((line) => line.split(' @')[0])).toEqual(c.ours);
    // the verdict is the one of the Java validator
    expect(issues.length > 0).toBe(c.java > 0);
  });
});
