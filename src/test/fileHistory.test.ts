import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { buildFileLogArgs, parseFileLog } from '../services/fileHistory';

const root = path.resolve(__dirname, '..', '..');

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

function record(hash: string, author: string, at: number, ct: number, summary: string, status: string): string {
    return `\x1e${hash}\x00${author}\x00${at}\x00${ct}\x00${summary}\n\n${status}\n`;
}

describe('buildFileLogArgs', () => {
    it('follows renames and keeps the path after --', () => {
        const args = buildFileLogArgs('src/app.ts', 25);
        assert.equal(args[0], 'log');
        assert.ok(args.includes('--follow'), 'a rename must not end the history');
        assert.ok(args.includes('--name-status'), 'each commit has to name the file as it was then');
        assert.deepEqual(args.slice(0, 2), ['log', '--follow']);
        assert.equal(args[args.indexOf('-n') + 1], '25');
        assert.equal(args[args.length - 2], '--');
        assert.equal(args[args.length - 1], 'src/app.ts');
    });
});

describe('parseFileLog', () => {
    it('reads one row per record, newest first, with the fields git printed', () => {
        const output = [
            record(A, 'Alice', 100, 200, 'edit b', 'M\tb.txt'),
            record(B, 'Bob', 90, 190, 'rename a to b', 'R100\ta.txt\tb.txt'),
            record(C, 'Cara', 80, 180, 'add a', 'A\ta.txt')
        ].join('');
        const rows = parseFileLog(output);

        assert.equal(rows.length, 3);
        assert.deepEqual(rows.map(r => r.hash), [A, B, C]);
        assert.deepEqual(rows.map(r => r.path), ['b.txt', 'b.txt', 'a.txt']);
        const [first] = rows;
        assert.equal(first.author, 'Alice');
        assert.equal(first.authorTime, 100);
        assert.equal(first.committerTime, 200);
        assert.equal(first.summary, 'edit b');
        assert.equal(first.lines, 0, 'a file row owns no lines');
        assert.deepEqual(first.origLines, []);
    });

    it('takes the new name out of a rename, never the old one', () => {
        const rows = parseFileLog(record(A, 'Alice', 1, 1, 'move', 'R087\tsrc/old name.ts\tsrc/new name.ts'));
        assert.equal(rows[0]?.path, 'src/new name.ts');
    });

    it('keeps the file\'s then-name for a deletion so the diff can find it', () => {
        const rows = parseFileLog(record(A, 'Alice', 1, 1, 'remove', 'D\tlegacy/old.ts'));
        assert.equal(rows[0]?.path, 'legacy/old.ts');
    });

    it('drops malformed records instead of inventing rows', () => {
        const output = [
            'not a record\nM\tx.ts\n',
            record(A, 'Alice', 1, 1, 'ok', 'M\ta.ts'),
            '\x1e' + 'x'.repeat(40) + '\x00short\n\nM\ta.ts\n',
            record(A, '', 0, 0, 'no status line', '')
        ].join('');

        const rows = parseFileLog(output);
        assert.deepEqual(rows.map(r => r.summary), ['ok', 'no status line']);
        assert.equal(rows[1]?.path, '', 'a record with no status line has no path to diff');
    });
});

describe('parseFileLog ordering', () => {
    it('leaves the log order alone — git already prints committer order', () => {
        const rows = parseFileLog([
            record(A, 'a', 999, 5, 'second in log', 'M\tf.ts'),
            record(B, 'b', 1, 9, 'later author date', 'M\tf.ts')
        ].join(''));
        assert.deepEqual(rows.map(r => r.hash), [A, B]);
    });
});

/**
 * A paged walk asks the next page for the name the file carried at the last
 * row's *parent*. `--follow` only follows renames from the path it is handed,
 * so a boundary landing on a rename would otherwise end the history with no
 * error at all (verified: asking for the new name there returns zero rows).
 */
describe('paged file history', () => {
    it('buildFileLogArgs starts a continued walk at the given revision', () => {
        const first = buildFileLogArgs('src/app.ts', 25);
        assert.ok(!first.includes(A), 'the first page walks from HEAD');

        const next = buildFileLogArgs('src/old.ts', 25, `${A}^`);
        assert.deepEqual(next.slice(0, 2), ['log', `${A}^`], 'the revision comes right after log');
        assert.ok(next.includes('--follow'), 'the continuation still follows renames');
        assert.equal(next[next.length - 2], '--');
        assert.equal(next[next.length - 1], 'src/old.ts', 'the parent-side name is what is asked for');
    });

    it('reports the parent-side name of the last record, rename or not', () => {
        const renamed: { last?: string } = {};
        parseFileLog(record(A, 'Alice', 1, 1, 'move', 'R097\told.ts\tnew.ts'), renamed);
        assert.equal(renamed.last, 'old.ts', 'a boundary rename hands the old name to the next page');

        const edited: { last?: string } = {};
        parseFileLog(record(A, 'Alice', 1, 1, 'edit', 'M\tkeep.ts'), edited);
        assert.equal(edited.last, undefined, 'a plain edit leaves the caller on its own name');

        const copied: { last?: string } = {};
        parseFileLog(record(A, 'Alice', 1, 1, 'copy', 'C100\tsrc.ts\tdst.ts'), copied);
        assert.equal(copied.last, 'src.ts', 'a copy starts from the source it was made from');
    });

    it('the panel paints one page first and continues in the background', () => {
        const panel = fs.readFileSync(path.join(root, 'src/views/lineHistoryPanel.ts'), 'utf8');
        const load = panel.slice(panel.indexOf('private async _loadFile('), panel.indexOf('private async _continueFile('));
        assert.match(load, /buildFileLogArgs\(this\._target\.file, FILE_HISTORY_PAGE\)/,
            'the first paint must not walk the whole history');
        assert.match(load, /void this\._continueFile\(ticket, parentPath\.last\)/,
            'the rest is read without holding up the list already on screen');

        const cont = panel.slice(panel.indexOf('private async _continueFile('), panel.indexOf('private async _loadChain('));
        assert.match(cont, /buildFileLogArgs\(before, FILE_HISTORY_PAGE, `\$\{last\.hash\}\^`\)/,
            'each page resumes at the parent of the last row');
        assert.match(cont, /nextPath = parentPath\.last \?\? page\[page\.length - 1\]\.path \?\? before/,
            'the next page asks for the name that revision still knows');
        assert.match(cont, /command: 'lh\.chain'/, 'appended rows reuse the append message');
        assert.match(cont, /if \(page\.length === 0\) \{return;\}/);
        assert.match(cont, /if \(page\.length < FILE_HISTORY_PAGE\) \{return;\}/, 'a short page ends the walk');
        // A continuation failure must never blank the rows already shown.
        assert.doesNotMatch(cont, /this\._commits = \[\]/);
        assert.doesNotMatch(cont, /this\._error = /);
    });
});
