import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const view = read('src/views/graphView.ts');
const service = read('src/services/gitService.ts');
const commands = read('src/commands/branchCommands.ts');

function slice(src: string, start: string, end: string): string {
    const from = src.indexOf(start);
    const to = from < 0 ? -1 : src.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `slice not found: ${start} .. ${end}`);
    return src.substring(from, to);
}

/**
 * The compare dialog lists `log current..branch` — only the other branch's
 * commits. A tip-to-tip (`current..branch`) file diff contradicts that list by
 * also reporting what the current branch did on its own, status flipped: a file
 * the current branch added shows as deleted in the other branch. Both the
 * aggregate row and the file diff must start from the merge base instead.
 */
describe('branch compare diffs from the merge base, not tip to tip', () => {
    it('getMergeBase resolves a hash and answers undefined for unrelated histories', () => {
        const impl = slice(service, 'async getMergeBase(', 'async getFileDiffPreview(');
        assert.match(impl, /assertRef\(refA/, 'both ends must go through ref validation');
        assert.match(impl, /assertRef\(refB/);
        assert.match(impl, /'merge-base'/);
        // No merge base exits non-zero: that is an answer, not an error to throw.
        assert.match(impl, /\.catch\(\(\) => ''\)/);
        assert.match(impl, /return \/\^\[0-9a-f\]\{40\}\$\/\.test\(base\) \? base : undefined;/);
    });

    it('the compare command passes the merge base as the diff base', () => {
        const cmd = slice(commands, "registerCommand('idea-git.compareBranch'", "registerCommand('idea-git.updateBranch'");
        assert.match(cmd, /gitService\.getMergeBase\(currentBranch, branchName\)/);
        assert.match(cmd, /const baseRef = mergeBase \?\? currentBranch;/, 'unrelated histories keep tip-to-tip');
        assert.match(cmd, /getDiffFilesBetweenRefs\(baseRef, branchName\)/);
        assert.doesNotMatch(cmd, /getDiffFilesBetweenRefs\(currentBranch, branchName\)/,
            'the tip-to-tip diff is exactly what this change removes');
        assert.match(cmd, /undefined,\s*\n\s*baseRef\s*\n\s*\);/, 'the dialog is told which base to diff from');
    });

    it('the dialog diffs and opens files against that base, and labels it by branch', () => {
        const dialog = slice(view, 'showCompareDialog(', 'private _gitBlobUri(');
        assert.match(dialog, /baseRef\?: string/);
        assert.match(dialog, /const diffBase = baseRef \?\? currentBranch;/);
        assert.match(dialog, /getDiffFilesBetweenRefs\(diffBase, branchName\)/);
        assert.match(dialog, /_openRefFileDiff\(diffBase, branchName, msg\.path, baseRef \? currentBranch : undefined\)/,
            'a merge-base hash must not leak into the diff tab title');
    });

    it('the reflog impact view keeps its plain old-to-new diff', () => {
        const handler = slice(view, "case 'reflogLost':", "case 'stashApply':");
        assert.match(handler, /this\.showCompareDialog\(\s*\n\s*message\.hash,\s*\n\s*message\.oldHash,/);
        assert.doesNotMatch(handler, /getMergeBase/,
            'two reflog hashes have no merge-base semantics; they are a plain range');
    });
});
