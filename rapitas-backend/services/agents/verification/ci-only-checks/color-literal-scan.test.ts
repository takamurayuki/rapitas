/**
 * color-literal-scan.test
 *
 * What counts as a color written outside the CSS variables (task 2064).
 */
import { describe, expect, test } from 'bun:test';
import { findColorLiterals } from './color-literal-scan';

const values = (path: string, content: string) =>
  findColorLiterals(path, content).map((f) => f.value);

describe('css', () => {
  test('matches only 3 4 6 8 digit hex', () => {
    const digits = (n: number) => `#${'abcdef012'.slice(0, n)}`;
    const found = [2, 3, 4, 5, 6, 7, 8, 9].filter(
      (n) => values('a.css', `a { color: ${digits(n)}; }`).length === 1,
    );
    expect(found).toEqual([3, 4, 6, 8]);
  });

  test('accepts variable references', () => {
    const css = 'a { color: var(--x); background: hsl(var(--x)); border-color: rgb( var(--y) ); }';
    expect(values('a.css', css)).toEqual([]);
  });

  test('matches colors case-insensitively', () => {
    expect(values('a.css', 'a { color: #FF0000; border-color: RGB(0,0,0); }')).toEqual([
      '#FF0000',
      'RGB(0,0,0)',
    ]);
    expect(values('a.scss', '$x: rgba( 1, 2, 3, 0.5 );\n$y: hsla(.5turn 1% 1%);')).toHaveLength(2);
  });

  test('ignores id selectors', () => {
    const css = '#add { margin: 0; }\na:hover #add,\nb #fff { margin: 0; }\n@media (x: 1) {}';
    expect(values('a.css', css)).toEqual([]);
    expect(values('a.sass', 'a:hover #add\n  margin: 0\n')).toEqual([]);
    expect(values('a.sass', 'a\n  color: #fff\n')).toEqual(['#fff']);
  });

  test('tracks multiline values and comments', () => {
    const css = [
      '/* color: #111111;',
      '   #222222 */',
      'a {',
      '  box-shadow:',
      '    0 0 #333333,',
      '    0 0 #444444;',
      '}',
    ].join('\n');
    expect(findColorLiterals('a.css', css)).toEqual([
      { line: 5, value: '#333333' },
      { line: 6, value: '#444444' },
    ]);
    expect(values('a.scss', '// color: #555555;\na { background: url(http://x/#abc); }')).toEqual(
      [],
    );
  });
});

describe('color functions over several lines', () => {
  test('reports rgb and hsl whose numbers are on later lines', () => {
    const css =
      'a {\n  color: rgb(\n    0,\n    0,\n    0\n  );\n  fill: hsl(\n    1 2% 3%\n  );\n}';
    expect(findColorLiterals('a.css', css)).toEqual([
      { line: 2, endLine: 6, value: 'rgb( 0, 0, 0 )' },
      { line: 7, endLine: 9, value: 'hsl( 1 2% 3% )' },
    ]);
    expect(values('a.ts', 'const s = `color: rgb(\n  0, 0, 0)`;')).toHaveLength(1);
  });

  test('does not join variables or separate strings into a literal', () => {
    expect(values('a.css', 'a { color: rgb(\n var(--x)\n ); }')).toEqual([]);
    expect(values('a.css', 'a { color: rgb(\n ; }\nb { margin: 0 }')).toEqual([]);
    expect(values('a.ts', "const a = 'rgb(';\nconst b = '5px';")).toEqual([]);
    expect(values('a.html', '<i title="rgb(" data-n="5"></i>')).toEqual([]);
  });
});

describe('scripts', () => {
  test('explains nothing away: a color-shaped string is reported', () => {
    expect(values('a.ts', "document.querySelector('#add');")).toEqual(['#add']);
    expect(values('a.ts', 'const s = `color: ${on ? "#fff" : x} #000`;')).toEqual(['#fff', '#000']);
  });

  test('ignores comments and private fields', () => {
    const ts = "class A { #add = 1; } // '#fff'\n/* '#000' */\nconst u = 'http://x'; this.#add;";
    expect(values('a.ts', ts)).toEqual([]);
  });

  test('ignores anchors and entities', () => {
    const tsx = [
      '<a href="#abc">x</a>;',
      '<a href={\'#abc\'} id="#add">&#123;</a>;',
      "<i style={{ fill: 'url(#abc)' }} />;",
      "const t = '&#123;';",
    ].join('\n');
    expect(values('a.tsx', tsx)).toEqual([]);
  });

  test('ignores reference attributes written with spaces', () => {
    for (const tag of [
      '<a href = "#abc">x</a>',
      "<a href={ '#abc' }>x</a>",
      "<a href = { '#abc' }>x</a>",
      "<a\n  onClick={() => go(1)}\n  href =\n    {\n      '#abc'\n    }\n>x</a>",
      '<a className="a" id = {`#abc`}>x</a>',
    ]) {
      expect([tag, values('a.tsx', tag)]).toEqual([tag, []]);
    }
    expect(values('a.html', '<a href = "#abc">x</a>')).toEqual([]);
  });

  test('still reports assignments that only look like a reference attribute', () => {
    expect(values('a.ts', "const id = '#fff';")).toEqual(['#fff']);
    expect(values('a.ts', "if (a <b) { id = '#000'; }")).toEqual(['#000']);
    expect(values('a.tsx', "<a>x</a>;\nlet src = '#111';")).toEqual(['#111']);
  });

  test('reports an unspaced assignment to a variable named like a reference attribute', () => {
    for (const code of [
      "const src='#ff0000'; element.style.color=src;",
      "let id='#ff0000';",
      "function f(action='#ff0000') {}",
      "// see <a\nconst src='#ff0000';",
      "const x = a<b ? 1 : 2\nconst href='#ff0000'",
    ]) {
      expect([code, values('a.ts', code)]).toEqual([code, ['#ff0000']]);
    }
    expect(values('a.html', "<script>const src='#ff0000';</script>")).toEqual(['#ff0000']);
  });

  test('keeps ignoring attributes of a tag after other attributes and JSX text', () => {
    for (const tag of [
      "<p>don't</p> <a title='x' href='#abc'>x</a>",
      "<a {...rest} disabled className={`a ${b}`} href='#abc'>x</a>",
      "<a\n  // jump to the form\n  href='#abc'\n>x</a>",
    ]) {
      expect([tag, values('a.tsx', tag)]).toEqual([tag, []]);
    }
  });

  test('is not derailed by an apostrophe in JSX', () => {
    const tsx = "<p>don't</p><b style={{ color: '#fff' }} />";
    expect(values('a.tsx', tsx)).toEqual(['#fff']);
    expect(values('a.js', "const f = () => { return'#000'; };")).toEqual(['#000']);
  });
});

describe('markup', () => {
  test('reads style, script and attribute values but not body text', () => {
    const html = [
      '<!-- <p style="color:#111111"> -->',
      '<style>#add { color: #222222; }</style>',
      "<script>const c = '#333333'; // '#999999'</script>",
      '<p style="color: #444444" data-x=\'rgb(1,2,3)\'>Issue #555555</p>',
      '<a href="#abc" :href="\'#bcd\'">x</a><svg><path fill="url(#abc)"/></svg>',
    ].join('\n');
    expect(findColorLiterals('a.html', html)).toEqual([
      { line: 2, value: '#222222' },
      { line: 3, value: '#333333' },
      { line: 4, value: '#444444' },
      { line: 4, value: 'rgb(1,2,3)' },
    ]);
  });

  test('reads Astro frontmatter as a script', () => {
    expect(values('a.astro', "---\nconst c = '#123456';\n---\n<p>#654321</p>")).toEqual([
      '#123456',
    ]);
  });
});

describe('targets', () => {
  test('skips the variables file docs and tests', () => {
    const css = 'a { color: #fff; }';
    for (const path of [
      'docs/design/visual.css',
      'docs/x.html',
      'src/a.test.ts',
      'src/a.spec.tsx',
      'src/__tests__/a.css',
      'tests/a.js',
      'e2e/a.ts',
      'README.md',
      'data.json',
    ]) {
      expect([path, findColorLiterals(path, css)]).toEqual([path, []]);
    }
    expect(values('src/docs.css', css)).toHaveLength(1);
  });
});

describe('tailwind arbitrary values', () => {
  const inClass = (classes: string) => values('a.tsx', `<div className="${classes}" />`);

  test('detects functions and hex joined by underscores', () => {
    expect(inClass('shadow-[0_4px_10px_rgba(0,0,0,0.5)]')).toEqual(['rgba(0,0,0,0.5)']);
    expect(inClass('shadow-[0_0_hsl(1,2%,3%)]')).toEqual(['hsl(1,2%,3%)']);
    expect(inClass('bg-[linear-gradient(90deg,#fff_0%,#000_100%)]')).toEqual(['#fff', '#000']);
  });

  test('detects underscores in arbitrary properties and templates', () => {
    expect(inClass('[box-shadow:0_0_rgba(0,0,0,.5)]')).toHaveLength(1);
    expect(inClass('hover:shadow-[0_0_rgba(0,0,0,.5)]')).toHaveLength(1);
    expect(values('a.ts', 'const c = `shadow-[0_0_${x}px_rgba(0,0,0,.5)]`;')).toHaveLength(1);
  });

  test('keeps the written value', () => {
    expect(inClass('bg-[rgb(0_0_0)]')).toEqual(['rgb(0_0_0)']);
    expect(inClass('shadow-[0_0_rgb(0_0_0)]')).toEqual(['rgb(0_0_0)']);
  });

  test('keeps underscores outside arbitrary values', () => {
    const code = "const a = ['#add_item', '#bed_room', 'my_rgb(1,2,3)'];";
    expect(values('a.ts', code)).toEqual([]);
    expect(inClass('shadow-[0_0_var(--x)] bg-[0_hsl(var(--x))]')).toEqual([]);
    // `_` is not a space in a style sheet.
    expect(values('a.css', 'a { content: "x-[#add_item]"; }')).toEqual([]);
  });

  test('leaves variants, url fragments and escaped underscores', () => {
    expect(inClass('has-[#add_item]:p-1 group-has-[#add_item]/row:p-1 [&_#add_item]:p-1')).toEqual(
      [],
    );
    expect(inClass('bg-[url(/a.svg#add_item)]')).toEqual([]);
    expect(inClass('content-[a\\_rgb(1,2,3)]')).toEqual([]);
  });
});
