/**
 * File history: every commit that touched one file, newest first.
 *
 * `git log --follow` is what makes this "one file" rather than "one path" — it
 * crosses renames, and `--name-status` then reports the name the file had at
 * each commit, which is the only name a diff of that commit can ask for.
 *
 * Pure transform, same as services/lineHistory.ts: the panel owns the spawn.
 */

import { LineHistoryCommit } from './lineHistory';

/** One page of the graph log is 100; a whole file's history fits in one walk. */
export const FILE_HISTORY_LIMIT = 1000;

/**
 * How many rows one walk asks for. `--follow` has to traverse history until it
 * has collected the rows it prints, so a huge limit on a file with a long,
 * rename-heavy past is what ran into the panel's 30s budget. A page keeps the
 * first paint short and lets the panel continue from where the last row ended.
 */
export const FILE_HISTORY_PAGE = 200;

const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x00';
const HASH_LINE = /^[0-9a-f]{40}$/;

/**
 * `--no-merges` keeps every record carrying a name-status: without it git
 * prints merge commits with no file status at all, and a row with no path
 * cannot be diffed. `--follow` also implies merge simplification, so the walk
 * is the file's own line of descent anyway.
 *
 * `from` is the revision a continued walk starts at, and `file` then has to be
 * the name the file carried *there* — `--follow` cannot see through a rename it
 * was never told about, and the caller knows that name from the last row of the
 * previous page.
 */
export function buildFileLogArgs(file: string, limit: number = FILE_HISTORY_LIMIT, from?: string): string[] {
    const args = ['log'];
    if (from) {args.push(from);}
    args.push(
        '--follow',
        '--name-status',
        '--no-merges',
        '--format=%x1e%H%x00%an%x00%at%x00%ct%x00%s',
        '-n', String(limit),
        '--', file
    );
    return args;
}

/**
 * Parse the log into list rows.
 *
 * Each record is a `\x1e`-prefixed header line (NUL-separated fields), a blank
 * line, then the commit's name-status lines. A rename prints `R100\told\tnew`,
 * so the *last* field is always the name this commit wrote — that is the one
 * `diff base..hash` must use, and the one the next (older) record describes as
 * its `old`. Git already followed the rename; no chain bookkeeping is needed.
 *
 * `parentPath` is filled in with the name the file carried *before* a rename
 * commit. A paged walk needs it: the next page starts at this commit's parent
 * and must ask for the file under the name it had there, or `--follow` stops
 * at the boundary without a word.
 */
export function parseFileLog(output: string, parentPath?: { last?: string }): LineHistoryCommit[] {
    const commits: LineHistoryCommit[] = [];

    for (const record of output.split(RECORD_SEPARATOR)) {
        const eol = record.indexOf('\n');
        if (eol < 0) {continue;}
        const fields = record.slice(0, eol).split(FIELD_SEPARATOR);
        if (fields.length < 5) {continue;}
        const [hash, author, authored, committed, summary] = fields;
        if (!HASH_LINE.test(hash)) {continue;}

        const before: { before?: string } = {};
        const path = commitPath(record.slice(eol + 1), before);
        if (parentPath) {parentPath.last = before.before;}

        commits.push({
            hash,
            author,
            authorTime: parseInt(authored, 10) || 0,
            committerTime: parseInt(committed, 10) || 0,
            summary,
            path,
            lines: 0,
            origLines: []
        });
    }
    return commits;
}

/**
 * The name the file had at the commit whose record body this is.
 *
 * `out` receives the name it carried *before* this commit when the record is a
 * rename or copy: a continued walk has to ask for the parent-side name, because
 * `--follow` only follows renames from the path it is handed. A page boundary
 * landing on a rename would otherwise end the history with no error at all.
 */
function commitPath(body: string, out?: { before?: string }): string {
    for (const line of body.split('\n')) {
        if (!line) {continue;}
        const parts = line.split('\t');
        if (parts.length < 2) {continue;}
        const letter = parts[0].charAt(0);
        if (out && (letter === 'R' || letter === 'C') && parts.length >= 3) {
            out.before = parts[1];
        }
        return parts[parts.length - 1];
    }
    return '';
}
