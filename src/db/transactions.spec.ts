import * as fs from 'fs';
import * as path from 'path';

/**
 * Inside a transaction, only the transaction's own handle.
 *
 * The database is reached over a pool, and a transaction has a connection
 * of its own. `this.db` inside one is a different connection: it cannot see
 * what the transaction has not committed, it waits on rows the transaction
 * has locked, and it needs a second connection while the first is held - so
 * a class of students submitting together can leave every connection held
 * by a request waiting for another. That last one was real: the earlier
 * submit read the level bands beside its transaction.
 *
 * This reads the source and fails if a transaction's body uses `this.db`.
 * It cannot see a call into another method that does; the engine tests in
 * test/engine run a class through on a small pool for that.
 */

const SRC = path.join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [full]
      : [];
  });
}

/** The body of every `.transaction(` callback in a file, with its line. */
function transactionBodies(
  text: string,
): Array<{ line: number; body: string }> {
  const found: Array<{ line: number; body: string }> = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf('.transaction(', from);
    if (at < 0) return found;
    from = at + 1;

    const line = text.slice(0, at).split('\n').length;
    if (text.split('\n')[line - 1].trim().startsWith('//')) continue;

    const open = text.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}' && --depth === 0) {
        found.push({ line, body: text.slice(open, i + 1) });
        break;
      }
    }
  }
}

describe('transactions', () => {
  const files = sourceFiles(SRC);
  const bodies = files.flatMap((file) =>
    transactionBodies(fs.readFileSync(file, 'utf8')).map((t) => ({
      where: `${path.relative(SRC, file).replace(/\\/g, '/')}:${t.line}`,
      body: t.body,
    })),
  );

  it('are found: this check is looking at something', () => {
    expect(bodies.length).toBeGreaterThan(15);
  });

  it('read and write only through their own handle, never this.db', () => {
    const offenders = bodies
      .filter((t) => /\bthis\.db\b/.test(t.body))
      .map((t) => t.where);

    expect(offenders).toEqual([]);
  });
});
