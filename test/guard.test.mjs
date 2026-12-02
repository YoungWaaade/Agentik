import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCommand, grantsOf, commandsOf, permissionMode } from '../server/guard.js';

const cwd = '/Users/x/projets/app';
const home = '/Users/x';
const ok = (cmd, more = {}) => assert.equal(checkCommand(cmd, { cwd, home, branch: 'feature', ...more }), null, cmd);
const ko = (cmd, more = {}) => assert.match(checkCommand(cmd, { cwd, home, branch: 'feature', ...more }) || '', /Garde-fou/, cmd);

test('shell words: quotes, separators, substitutions', () => {
  assert.deepEqual(commandsOf(`echo "a b" && git push 'origin' main; ls | wc -l`), [['echo', 'a b'], ['git', 'push', 'origin', 'main'], ['ls'], ['wc', '-l']]);
  assert.deepEqual(commandsOf('x=$(rm -rf /etc) # rm -rf /'), [['x='], ['rm', '-rf', '/etc']]);
});

test('git push to main/master is refused', () => {
  ko('git push origin main');
  ko('git push origin master');
  ko('git push --force origin main');
  ko('git push -f origin +main');
  ko('git push origin feature:main');
  ko('git push origin :main');
  ko('git push origin HEAD:refs/heads/main');
  ko('git -C ../app push origin main');
  ko('cd repo && git push origin main');
  ko('git push --all');
  ko('git push --mirror origin');
  ko('bash -c "git push origin main"');
  ko('git push', { branch: 'main' });
  ko('git push origin', { branch: 'master' });
  ko('git push -u origin HEAD', { branch: 'main' });
});

test('other pushes go through', () => {
  ok('git push origin feature');
  ok('git push -u origin HEAD');
  ok('git push --force origin feature');
  ok('git push origin main-fix');
  ok('git push');
  ok('git status && git log --oneline -5');
  ok('echo "git push origin main"');
});

test('production deploys are refused', () => {
  ko('vercel --prod');
  ko('npx vercel deploy --prod --yes');
  ko('vercel promote https://x.vercel.app');
  ko('netlify deploy --prod --dir dist');
  ko('pnpm dlx netlify-cli deploy --prod'.replace('netlify-cli', 'netlify'));
  ko('firebase deploy --only hosting');
  ko('wrangler deploy');
  ko('fly deploy');
  ko('npm publish');
  ok('vercel');
  ok('vercel deploy');
  ok('netlify deploy --dir dist');
  ok('npm run build && npm test');
});

test('deleting outside the session folder is refused', () => {
  ok('rm -rf node_modules dist');
  ok('rm ./a.txt sub/b.txt');
  ok(`rm -f ${cwd}/build/out.js`);
  ok('rm -rf /tmp/essai');
  ok('rm -rf /private/tmp/x');
  ok('find . -name "*.log" -delete');
  ok('git rm old.js');
  ko('rm -rf ~');
  ko('rm -rf ~/Documents');
  ko('rm -rf /');
  ko('rm -rf ..');
  ko('rm ../other/file');
  ko('rm -rf .');
  ko(`rm -rf ${cwd}`);
  ko('rm -rf /tmp');
  ko('sudo rm -rf /usr/local/lib');
  ko('cd .. && rm -rf app2');
  ko('cd /tmp && rm -rf /etc/hosts');
  ko('rm -rf "$HOME/.ssh"');
  ko('rm -rf $DIR/x');
  ko('find ~ -name "*.tmp" -delete');
  ko('find /var -exec rm {} \\;');
  ko('unlink /Users/x/notes.txt');
  ko('sh -c "rm -rf /Users/x/projets"');
  ok('cd /tmp && rm -rf essai');
  ko('rm -rf app2', { cwd: '/Users/x/projets', root: cwd });
  ok('rm -rf src/old', { cwd: `${cwd}/web`, root: cwd });
});

test('authorizations come from AUTORISÉ lines', () => {
  assert.deepEqual([...grantsOf(['Fais la release.\nAUTORISÉ: push main'])], ['push']);
  assert.deepEqual([...grantsOf(['autorisé : deploy prod'])], ['deploy']);
  assert.deepEqual([...grantsOf(['AUTORISE: déploiement prod'])], ['deploy']);
  assert.deepEqual([...grantsOf(['- AUTORISÉ: suppression'])], ['delete']);
  assert.deepEqual([...grantsOf(['Il ne faut surtout pas push main', 'pas autorisé à pousser sur main'])], []);
  const grants = grantsOf(['AUTORISÉ: push main', 'AUTORISÉ: deploy prod']);
  ok('git push origin main', { grants });
  ok('vercel --prod', { grants });
  ko('rm -rf ~/x', { grants });
});

test('permission mode: explicit choice for the session, else full auto over the agent', () => {
  assert.equal(permissionMode(null, null, true), 'bypassPermissions');
  assert.equal(permissionMode(null, 'acceptEdits', true), 'bypassPermissions');
  assert.equal(permissionMode('acceptEdits', null, true), 'acceptEdits');
  assert.equal(permissionMode(null, 'plan', true), 'dontAsk');
  assert.equal(permissionMode(null, 'plan', false), 'plan');
  assert.equal(permissionMode(null, 'acceptEdits', false), 'acceptEdits');
  assert.equal(permissionMode(null, null, false), null);
});

test('read-only agents (plan) can only read', () => {
  const ro = { readOnly: true };
  ok('git diff && git status --short', ro);
  ok('git log --oneline -5 2>/dev/null', ro);
  ok('cat src/a.js | head -50', ro);
  ok('rg -n TODO src', ro);
  ko('echo x > notes.txt', ro);
  ko('cat a >> b', ro);
  ko('git commit -am x', ro);
  ko('git diff --output=patch.diff', ro);
  ko('touch a', ro);
  ko('sed -i s/a/b/ f', ro);
  ko('bash -c "rm x"', ro);
  ko('python3 -c "open(1)"', ro);
});
