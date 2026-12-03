import assert from 'node:assert/strict';
import { it } from 'node:test';
import { gitErrorLine } from '../src/core/git.ts';

it('WORKTREE0278-ERROR: a failed git worktree add names git\'s error line, not "Preparing worktree"', () => {
  assert.equal(gitErrorLine("Preparing worktree (checking out 'feature')\nfatal: 'feature' is already checked out at '/w/a'\n"), "fatal: 'feature' is already checked out at '/w/a'");
  assert.equal(gitErrorLine('Preparing worktree (new branch \'x\')\nerror: could not lock config file .git/config: File exists\n'), 'error: could not lock config file .git/config: File exists');
  assert.equal(gitErrorLine('Preparing worktree (detached HEAD abc)\nUpdating files: 10% (1/10)\nNo space left on device\n'), 'No space left on device');
});
