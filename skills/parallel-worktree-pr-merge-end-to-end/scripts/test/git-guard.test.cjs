'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const guard = require('../hooks/git-guard.cjs');

const hookScript = path.resolve(__dirname, '../hooks/git-guard.cjs');
const configScript = path.resolve(__dirname, '../config.cjs');
const configFile = '.parallel-pr.json';
const baseConfig = { repo: 'acme/widgets', baseBranch: 'trunk' };
const toolSettings = {
  claude: ['PreToolUse', 'Bash', '.claude/settings.json'],
  codex: ['PreToolUse', 'shell', '.codex/hooks.json'],
  gemini: ['BeforeTool', 'run_shell_command', '.gemini/settings.json'],
};
const decide = (event) => guard.decide(event, guard.systemDeps);
const run = promisify(execFile);

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function tempRepo(parent, name) {
  const repo = path.join(parent, name);
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'trunk');
  return repo;
}

function setConfig(repo, config = baseConfig) {
  fs.writeFileSync(path.join(repo, configFile), JSON.stringify(config));
}

let tmp, main, task, unconfigured, nested;
test.before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-guard-test-'));
  const globalConfig = path.join(tmp, 'gitconfig');
  fs.writeFileSync(globalConfig, '');
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR',
    'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  main = tempRepo(tmp, 'main checkout');
  unconfigured = tempRepo(tmp, 'unconfigured');
  git(main, '-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.invalid',
    '-c', 'core.hooksPath=' + path.join(tmp, 'no-hooks'), '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-m', 'seed');
  task = path.join(tmp, 'task worktree');
  git(main, 'worktree', 'add', '-b', 'feature', task);
  nested = path.join(task, 'subdir');
  fs.mkdirSync(nested);
  setConfig(main);
});
test.after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function input(tool, command, cwd, toolInput = {}) {
  const [hook_event_name, tool_name] = toolSettings[tool];
  return { hook_event_name, tool_name, cwd, tool_input: { command, ...toolInput } };
}

function assertDenied(tool, out, hint, command) {
  const reason = tool === 'gemini' ? out?.reason : out?.hookSpecificOutput?.permissionDecisionReason;
  assert.match(reason || '', hint, command);
  assert.deepEqual(out, tool === 'gemini' ? { decision: 'deny', reason } : {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}

for (const tool of Object.keys(toolSettings)) {
  test(tool + ' denies pushes to the configured base, including forced refspecs', () => {
    for (const command of [
      'git push origin trunk', 'git push --force origin HEAD:trunk', 'git push origin +HEAD:refs/heads/trunk',
      'git push origin "HEAD:refs/heads/trunk"', 'git push --repo=origin upstream trunk',
      'git push -u origin feature HEAD:trunk', 'git push origin --delete trunk',
      'git -C "' + task + '" push --force origin refs/heads/trunk',
    ]) assertDenied(tool, decide(input(tool, command, task)), /base branch.*deliver\.cjs/, command);
    assertDenied(tool, decide(input(tool, 'git push origin', main)), /base branch.*deliver\.cjs/);
  });

  test(tool + ' denies verification bypass on commits and pushes', () => {
    for (const command of [
      'git commit --no-verify -m message', 'git commit -n', 'git commit -anm message',
      'git push -n origin feature', 'git push origin feature --no-verify',
    ]) assertDenied(tool, decide(input(tool, command, task)), /verification.*deliver\.cjs/, command);
  });

  test(tool + ' denies shell PR merges and leaves delivery script calls to the tool', () => {
    assertDenied(tool, decide(input(tool, 'gh pr merge 35 --merge', task)), /PR.*deliver\.cjs/);
    assertDenied(tool, decide(input(tool, 'glab mr merge 35', task)), /PR.*deliver\.cjs/);
    assertDenied(tool, decide(input(tool, 'glab mr accept 35', task)), /PR.*deliver\.cjs/);
    assertDenied(tool, decide(input(tool, 'glab api projects/1/merge_requests/35/merge --method PUT', task)), /PR.*deliver\.cjs/);
    assert.equal(decide(input(tool, 'node "/skills/my folder/scripts/deliver.cjs" --dir . --body pr.md', task)), null);
  });

  test(tool + ' denies mutations in the main checkout', () => {
    for (const command of [
      'git commit -m message', 'git merge feature', 'git rebase trunk', 'git reset --hard HEAD',
      'git checkout -- .', 'git clean -f', 'git clean -fd', 'git clean --force',
    ]) {
      assertDenied(tool, decide(input(tool, command, main)), /main checkout.*worktree\.cjs new/, command);
      assert.equal(decide(input(tool, command, task)), null, command);
    }
  });

  test(tool + ' checks command chains and resolves tool workdir, cd and git -C', () => {
    for (const separator of [' && ', '; ', ' | ', '\n', ' || ']) {
      const command = 'echo ready' + separator + 'git commit -n';
      assertDenied(tool, decide(input(tool, command, task)), /verification/, command);
    }
    for (const command of [
      'cd "' + main + '" && git commit -m message',
      'git -C ".." -C "../main checkout" commit -m message',
    ]) assertDenied(tool, decide(input(tool, command, nested)), /main checkout/, command);
    assertDenied(tool, decide(input(tool, 'git commit', task, {
      [tool === 'gemini' ? 'dir_path' : 'workdir']: '../main checkout',
    })), /main checkout/);
    assert.equal(decide(input(tool, 'cd "' + task + '" && git commit -m message', main)), null);
    assert.equal(decide(input(tool, 'git -C "' + task + '" commit -m message', main)), null);
  });

  test(tool + ' allows feature pushes, quoted data, and unconfigured repos', () => {
    for (const command of [
      'git push origin feature', 'git push --force origin HEAD:feature', 'git push --repo=origin trunk',
      'git push origin tag trunk', 'git push origin refs/tags/trunk',
      'git push -o --no-verify origin feature', 'git commit -- --no-verify',
      'git commit --message --no-verify', 'git commit -m "--no-verify"',
      'git commit -m "never use --no-verify; gh pr merge 1"',
      'git commit -am "git push origin trunk"', 'echo "git push origin trunk | gh pr merge 1"',
      'cat <<\'END-DATA\'\ngit commit --no-verify\ngh pr merge 33\nEND-DATA\ngit status',
      'cat <<-END_DATA\n\tgit push origin trunk\n\tEND_DATA',
      '# git commit --no-verify\ngit status',
    ]) assert.equal(decide(input(tool, command, task)), null, command);
    assertDenied(tool, decide(input(tool, 'cat <<EOF\nignore me\nEOF\ngit commit -n', task)), /verification/);
    for (const command of ['git push origin trunk', 'git commit -n', 'git reset --hard', 'gh pr merge 35']) {
      assert.equal(decide(input(tool, command, unconfigured)), null, command);
      assert.equal(decide(input(tool, command, tmp)), null, command);
    }
  });

  test(tool + ' applies independently disabled rules', () => {
    try {
      for (const [rule, command, cwd] of [
        ['basePush', 'git push origin trunk', task],
        ['noVerify', 'git commit -n', task],
        ['manualPrMerge', 'gh pr merge 35', task],
        ['mainCheckout', 'git reset --hard', main],
      ]) {
        setConfig(main, { ...baseConfig, guard: { rules: { [rule]: false } } });
        assert.equal(decide(input(tool, command, cwd)), null, command);
        const otherCommand = rule === 'manualPrMerge' ? 'git commit -n' : 'gh pr merge 35';
        assert.ok(decide(input(tool, otherCommand, task)), otherCommand);
      }
    } finally {
      setConfig(main);
    }
  });

  test(tool + ' denies installs through a shared dependency link in a task worktree', () => {
    // git reports the real path (/private/var on macOS, long names on Windows), so compare real folders
    const real = (p) => fs.realpathSync.native(p);
    const linked = (dir) => ({ ...guard.systemDeps,
      isLink: (file) => path.basename(file) === 'node_modules' && real(path.dirname(file)) === real(dir) });
    const withLink = (command, cwd) => guard.decide(input(tool, command, cwd), linked(task));
    for (const command of ['npm install left-pad', 'npm ci', 'npm i', 'yarn', 'yarn add left-pad', 'pnpm add -D x', 'bun install',
      'npm test && npm install', 'npm.cmd uninstall x']) {
      assertDenied(tool, withLink(command, task), /own-deps/, command);
    }
    assertDenied(tool, withLink('npm install', nested), /own-deps/, 'subfolder of the worktree');
    for (const command of ['npm --loglevel error install', 'npm -g --no-global install', 'npm --location=project i']) {
      assertDenied(tool, withLink(command, task), /own-deps/, command);
    }
    // the folder option, not the shell directory, decides which checkout is installed
    for (const command of ['npm install --prefix ' + JSON.stringify(task), 'pnpm --dir=' + JSON.stringify(task) + ' install',
      'yarn --cwd ' + JSON.stringify(task) + ' add x']) {
      assertDenied(tool, guard.decide(input(tool, command, main), linked(task)), /own-deps/, command);
    }
    assert.equal(withLink('npm install --prefix ' + JSON.stringify(main), task), null, 'install aimed at the main checkout');
    for (const command of ['npm test', 'npm run build', 'npm install -g some-cli', 'npx tsc', 'yarn test', 'yarn --version',
      'yarn --help', 'npm --global=true install x']) {
      assert.equal(withLink(command, task), null, command);
    }
    assert.equal(guard.decide(input(tool, 'npm install', main), linked(main)), null, 'main checkout may install');
    assert.equal(decide(input(tool, 'npm install', task)), null, 'no link in the worktree');
    try {
      setConfig(main, { ...baseConfig, guard: { rules: { sharedDependencies: false } } });
      assert.equal(withLink('npm install', task), null, 'rule disabled');
    } finally {
      setConfig(main);
    }
  });

  test(tool + ' exchanges JSON through the hook executable', () => {
    const run = (command, toolInput) => execFileSync(process.execPath, [hookScript], { encoding: 'utf8',
      input: JSON.stringify({ ...input(tool, command, task), ...toolInput }),
    });
    assertDenied(tool, JSON.parse(run('gh pr merge 35')), /deliver\.cjs/);
    assert.equal(run('git status'), '');
    assert.equal(run('gh pr merge 35', { tool_name: 'other' }), '');
    if (tool === 'codex') assert.ok(JSON.parse(run('gh pr merge 35', { tool_name: 'Bash' })));
    assert.equal(execFileSync(process.execPath, [hookScript], { encoding: 'utf8', input: 'invalid JSON' }), '');
  });
}

test('the real link check sees junctions and symlinks, not folders, and never throws', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'git-guard-link-'));
  try {
    fs.mkdirSync(path.join(d, 'shared'));
    fs.mkdirSync(path.join(d, 'own'));
    fs.symlinkSync(path.join(d, 'shared'), path.join(d, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(guard.systemDeps.isLink(path.join(d, 'link')), true);
    assert.equal(guard.systemDeps.isLink(path.join(d, 'own')), false);
    assert.equal(guard.systemDeps.isLink(path.join(d, 'missing')), false);
    assert.equal(guard.systemDeps.isLink(' bad'), false);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('writesDependencies knows the package manager write commands', () => {
  for (const [name, words] of [['npm', ['npm', 'install']], ['npm', ['npm', '--silent', 'ci']], ['yarn', ['yarn']],
    ['pnpm', ['pnpm', 'up']], ['bun', ['bun', 'add', 'x']], ['npm', ['npm', 'rebuild']]]) {
    assert.equal(guard.writesDependencies(name, words), true, words.join(' '));
  }
  for (const [name, words] of [['npm', ['npm', 'run', 'install']], ['npm', ['npm', 'i', '--global', 'x']],
    ['npm', ['npm']], ['yarn', ['yarn', 'build']], ['git', ['git', 'add', '.']], ['bun', ['bun', 'test']]]) {
    assert.equal(guard.writesDependencies(name, words), false, words.join(' '));
  }
});

test('push reads effective config in one listing and honors command-line overrides', () => {
  const prefix = 'git -c push.default=upstream -c branch.feature.remote=origin ';
  const deny = prefix + '-c branch.feature.merge=refs/heads/trunk push origin';
  const allow = prefix + '-c branch.feature.merge=refs/heads/feature push origin';
  const queries = [];
  const deps = { ...guard.systemDeps, gitOut(cwd, args) {
    queries.push(args);
    return guard.systemDeps.gitOut(cwd, args);
  } };
  assertDenied('claude', guard.decide(input('claude', deny, task), deps), /base branch/);
  const overrides = ['-c', 'push.default=upstream', '-c', 'branch.feature.remote=origin',
    '-c', 'branch.feature.merge=refs/heads/trunk'];
  assert.deepEqual(queries.filter((args) => args[overrides.length] === 'config'), [[...overrides, 'config', '-l', '-z']]);
  assert.ok(queries.every((args) => overrides.every((arg, i) => args[i] === arg)));
  assert.equal(decide(input('claude', allow, task)), null);
  assert.equal(decide(input('claude', 'git -c push.default=current -c push.default=nothing push origin', main)), null);
  assertDenied('claude', decide(input('claude', 'git -c push.default=nothing -c push.default=current push origin', main)), /base branch/);
});

test('a failed Git query after finding the repo allows the command silently', () => {
  for (const [query, command, cwd] of [
    ['config', 'git push origin trunk', task],
    ['symbolic-ref', 'git push origin', main],
    ['for-each-ref', 'git -c remote.origin.push=refs/heads/feature:refs/heads/trunk push origin feature', task],
    ['rev-parse', 'git push --all origin', task],
    ['rev-parse', 'git push origin "refs/heads/topic-*:refs/heads/*" HEAD:trunk', task],
  ]) {
    const event = input('claude', command, cwd);
    const unavailable = { ...guard.systemDeps, gitOut: (dir, args) =>
      args.includes(query) && !args.includes('--show-toplevel') ? null : guard.systemDeps.gitOut(dir, args) };
    assertDenied('claude', decide(event), /base branch/, command);
    assert.equal(guard.decide(event, unavailable), null, query);
    // The push is let through, but a later commit in the main checkout is still checked.
    const chained = input('claude', command + ' ; git -C "' + main + '" commit -m x', cwd);
    assertDenied('claude', guard.decide(chained, unavailable), /worktree/, query + ' then commit');
  }

  const result = spawnSync(process.execPath, [hookScript], {
    encoding: 'utf8', input: JSON.stringify(input('claude', 'git push origin trunk', task)),
    env: { ...process.env, GIT_CONFIG: path.join(tmp, 'missing-gitconfig') },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('push maps named local refs through the selected remote in config order', () => {
  const destination = /^Push to the base branch/;
  const remotePush = 'git -c remote.Origin.push=';
  git(main, 'config', 'remote.origin.push', '+refs/heads/feature:refs/heads/trunk');
  git(main, 'branch', 'featrun'); // feat* takes "run", so t*k gives trunk
  try {
    for (const command of [
      'git push origin feature', 'git push origin refs/heads/feature', 'git push origin', 'git push',
      'git push --repo=elsewhere origin', 'git push --repo=origin',
      remotePush + 'refs/heads/feat*:refs/heads/t*k push Origin featrun',
      remotePush + 'refs/heads/feature:refs/heads/trunk -c remote.pushDefault=Origin push', // a lone word after push is the remote, so no refspec here
      remotePush + 'refs/heads/feature:refs/heads/trunk -c branch.feature.pushRemote=Origin push',
      remotePush + 'refs/heads/feature:refs/heads/trunk -c remote.Origin.push=refs/heads/feature:refs/heads/topic push Origin feature',
      'git -c push.default=upstream -c branch.feature.merge=refs/heads/trunk push elsewhere feature',
    ]) assertDenied('codex', decide(input('codex', command, task)), destination, command);

    for (const command of [
      'git push origin feature:feature', 'git push origin --delete feature', 'git push origin +feature',
      'git push elsewhere feature', 'git push --repo=origin elsewhere',
      // fea* takes "ture", so feature goes to refs/heads/tturek, not trunk.
      remotePush + 'refs/heads/fea*:refs/heads/t*k push Origin feature',
      remotePush + 'refs/heads/trunk:refs/heads/topic push Origin trunk',
      remotePush + 'refs/heads/fea*:refs/heads/topic-* push Origin feature',
      remotePush + 'refs/heads/trunk:refs/heads/trunk push Origin feature',
      remotePush + 'refs/heads/feature:refs/heads/topic -c remote.Origin.push=refs/heads/feature:refs/heads/trunk push Origin feature',
      'git -c push.default=upstream -c branch.trunk.merge=refs/heads/topic push elsewhere trunk',
    ]) assert.equal(decide(input('codex', command, task)), null, command);
  } finally {
    git(main, 'config', '--unset-all', 'remote.origin.push');
    git(main, 'branch', '-D', 'featrun');
  }
});

test('push denies mirrors from the selected remote config and its command-line overrides', () => {
  git(main, 'config', 'remote.origin.mirror', 'true');
  try {
    for (const command of [
      'git push origin', 'git push origin HEAD:feature', 'git push --repo=origin',
      'git -c remote.pushDefault=origin push', 'git -c remote.backup.mirror=true push backup',
      'git -c remote.backup.mirror push backup',
    ]) assertDenied('codex', decide(input('codex', command, task)), /base branch/, command);
    for (const command of [
      'git push backup', 'git push --repo=origin backup',
      'git -c remote.origin.mirror=false push origin', 'git -c remote.origin.mirror= push origin HEAD:feature',
      'git -c remote.backup.mirror=true -c remote.backup.mirror=false push backup',
    ]) assert.equal(decide(input('codex', command, task)), null, command);
  } finally {
    git(main, 'config', '--unset-all', 'remote.origin.mirror');
  }
});

test('PowerShell location commands resolve following commands in either direction', () => {
  const check = (command, cwd) => guard.decide(input('codex', command, cwd), { ...guard.systemDeps, windows: true });
  for (const location of [
    'Set-Location', 'Set-Location -LiteralPath', 'Set-Location -Path', 'sl',
    'cd -literalpath', 'pushd', 'Push-Location -Path',
  ]) {
    const command = location + ' "../main checkout"; git commit -m message';
    assertDenied('codex', check(command, task), /main checkout/, command);
    assert.equal(check(location + ' "../task worktree"; git commit -m message', main), null, location);
  }
});

test('PowerShell and Bash pop back to the saved directory in stack order', () => {
  for (const [tool, windows, push, pop] of [
    ['codex', true, 'Push-Location -LiteralPath', 'Pop-Location'],
    ['codex', true, 'pushd', 'popd'],
    ['claude', false, 'pushd', 'popd'],
  ]) {
    const check = (command, cwd) => guard.decide(input(tool, command, cwd), { ...guard.systemDeps, windows });
    const roundTrip = (dir) => push + ' "../' + dir + '"; ' + pop + '; git commit';
    assertDenied(tool, check(roundTrip('task worktree'), main), /main checkout/);
    assert.equal(check(roundTrip('main checkout'), task), null);
    const twice = push + ' "../main checkout"; ' + push + ' "../task worktree"; ';
    assertDenied(tool, check(twice + pop + '; git commit', task), /main checkout/);
    assert.equal(check(twice + pop + '; ' + pop + '; git commit', task), null);
  }

  const grouped = 'pushd "../main checkout"; (popd; git status); git commit';
  const deps = { ...guard.systemDeps, windows: false };
  assertDenied('claude', guard.decide(input('claude', grouped, task), deps), /main checkout/);
  assert.equal(guard.decide(input('claude', grouped.replace(');', '); popd;'), task), deps), null);
});

test('Bash keeps escaped quotes and resumes after quote-removed heredoc delimiters on either platform', () => {
  for (const windows of [false, true]) {
    const check = (command) => guard.decide(input('claude', command, task), { ...guard.systemDeps, windows });
    const quoted = 'echo "literal \\" quote; git commit -n; end"';
    assert.equal(check(quoted + '; git status'), null);
    assertDenied('claude', check(quoted + '; git commit -n'), /verification/);

    for (const delimiter of ['E"OF"', "'EOF'", '"EOF"', '\\EOF']) {
      const heredoc = 'cat <<' + delimiter + '\ngit commit -n\nEOF\n';
      assert.equal(check(heredoc + 'git status'), null, delimiter);
      assertDenied('claude', check(heredoc + 'git commit -n'), /verification/, delimiter);
    }
  }
});

test('PowerShell here-strings keep quoted bodies as data and resume at the terminator', () => {
  const check = (command) => guard.decide(input('codex', command, main), { ...guard.systemDeps, windows: true });
  for (const [quote, newline] of [["'", '\n'], ['"', '\r\n']]) {
    const command = ['Write-Output @' + quote, "don't interpret \"this\" or 'that'; git commit -n",
      'Set-Location "../task worktree"; git push origin trunk', quote + '@'].join(newline);
    assert.equal(check(command + newline + 'git status'), null);
    assertDenied('codex', check(command + '; git commit'), /main checkout/);
  }
});

test('Bash groups and substitutions restore the working directory and inspect their contents', () => {
  const check = (command, cwd) => guard.decide(input('claude', command, cwd), { ...guard.systemDeps, windows: false });
  for (const [open, close] of [['(', ')'], ['echo $(', ')'], ['echo "$(', ')"']]) {
    const inside = (dir, command) => open + 'cd "../' + dir + '"; ' + command + close;
    assertDenied('claude', check(inside('task worktree', 'git status') + '; git commit', main), /main checkout/);
    assertDenied('claude', check(inside('main checkout', 'git commit'), task), /main checkout/);
    assert.equal(check(inside('main checkout', 'git status') + '; git commit', task), null);
    assert.equal(check(inside('task worktree', 'git commit'), main), null);
  }
  assertDenied('claude', check('(cd "../main checkout"; (cd "../task worktree"; git status); git commit)', task), /main checkout/);
  assert.equal(check("echo '$(cd \"../main checkout\"; git commit)'", task), null);
});

function readSettings(repo, file) {
  return JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8'));
}

test('--install-guard preserves unrelated hooks, adds each tool once, and is safe to retry concurrently', async () => {
  const repo = tempRepo(tmp, 'installer');
  const install = (tools) => run(process.execPath, [configScript, '--install-guard', '--tools', tools], { cwd: repo });
  const existing = {};
  for (const [event, matcher, file] of Object.values(toolSettings)) {
    const oldGroup = { matcher, hooks: [{ type: 'command', command: 'node unrelated.cjs' }] };
    existing[file] = { otherSetting: true, hooks: { [event]: [oldGroup], SessionStart: [oldGroup] } };
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(existing[file]));
  }
  await install('claude,codex,gemini');
  const written = Object.values(toolSettings).map(([, , file]) => fs.readFileSync(path.join(repo, file), 'utf8'));
  await install('claude,codex,gemini');
  for (const [i, [event, matcher, file]] of Object.values(toolSettings).entries()) {
    const settings = readSettings(repo, file);
    const [oldGroup, added] = settings.hooks[event];
    assert.equal(settings.otherSetting, true);
    assert.deepEqual(settings.hooks.SessionStart, existing[file].hooks.SessionStart);
    assert.deepEqual(oldGroup, existing[file].hooks[event][0]);
    assert.equal(settings.hooks[event].length, 2);
    assert.match(matcher, new RegExp(added.matcher));
    assert.deepEqual(added.hooks.map((hook) => hook.type), ['command']);
    assert.match(added.hooks[0].command, /scripts[\\/]hooks[\\/]git-guard\.cjs"$/);
    assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), written[i]);
    fs.writeFileSync(path.join(repo, file), JSON.stringify(existing[file]));
  }
  await Promise.all([install('claude,codex'), install('codex,gemini')]);
  for (const [i, [, , file]] of Object.values(toolSettings).entries()) {
    assert.equal(fs.readFileSync(path.join(repo, file), 'utf8'), written[i]);
  }
});

test('--install-guard leaves settings intact if a selected file cannot be merged', () => {
  const repo = tempRepo(tmp, 'invalid settings');
  const file = path.join(repo, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{"hooks":{"BeforeTool":null}}');
  const result = spawnSync(process.execPath, [configScript, '--install-guard', '--tools', 'claude,gemini'], { cwd: repo, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /\.gemini\/settings\.json/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"hooks":{"BeforeTool":null}}');
  assert.equal(fs.existsSync(path.join(repo, '.claude', 'settings.json')), false);
});

test('--install-guard rejects malformed JSON before touching any selected file', () => {
  const repo = tempRepo(tmp, 'malformed settings');
  const file = path.join(repo, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  const malformed = Buffer.from('\uFEFF{"hooks":');
  fs.writeFileSync(file, malformed);
  const result = spawnSync(process.execPath, [configScript, '--install-guard', '--tools', 'claude,gemini'], { cwd: repo, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /\.gemini\/settings\.json must be readable JSON/);
  assert.deepEqual(fs.readFileSync(file), malformed);
  assert.equal(fs.existsSync(path.join(repo, '.claude', 'settings.json')), false);
});

test('--install-guard atomically replaces BOM settings and the installed Gemini command runs from a spaced path', () => {
  const repo = tempRepo(tmp, 'spaced command repo');
  setConfig(repo);
  const [event, , settingsFile] = toolSettings.gemini;
  const target = path.join(repo, settingsFile);
  fs.mkdirSync(path.dirname(target));
  const original = '\uFEFF{"otherSetting":true}';
  fs.writeFileSync(target, original);

  const copiedScripts = path.join(tmp, 'skill with spaces', 'scripts');
  fs.mkdirSync(path.join(copiedScripts, 'hooks'), { recursive: true });
  for (const file of ['common.cjs', 'config.cjs', 'forge-host.cjs', 'hooks/git-guard.cjs']) {
    fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(copiedScripts, file));
  }
  const volumeCheck = path.join(tmp, 'check-volume.cjs');
  fs.writeFileSync(volumeCheck, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const rename = fs.renameSync;',
    'fs.renameSync = (source, target) => {',
    "  if (path.dirname(source) !== path.dirname(target)) throw Object.assign(new Error('cross-volume rename'), { code: 'EXDEV' });",
    "  const operation = target.endsWith('.lock.update') ? 'lock' : 'settings';",
    "  if (process.env.GUARD_TEST_RENAME_FAIL === operation) throw Object.assign(new Error('rename rejected'), { code: 'EACCES' });",
    '  rename(source, target);',
    '};',
  ].join('\n'));
  const install = ['--require', volumeCheck, path.join(copiedScripts, 'config.cjs'), '--install-guard', '--tools', 'gemini'];
  for (const operation of ['lock', 'settings']) {
    const failed = spawnSync(process.execPath, install, {
      cwd: repo, encoding: 'utf8', env: { ...process.env, GUARD_TEST_RENAME_FAIL: operation },
    });
    assert.ifError(failed.error);
    assert.equal(failed.status, 2);
    assert.match(failed.stderr, /could not install git guard.*EACCES/);
    assert.equal(fs.readFileSync(target, 'utf8'), original);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ['settings.json']);
  }
  execFileSync(process.execPath, install, { cwd: repo });
  const settings = readSettings(repo, settingsFile);
  assert.equal(settings.otherSetting, true);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['settings.json']);
  const [{ hooks: [{ command }] }] = settings.hooks[event];
  assert.match(command, /skill with spaces/);
  // Gemini starts a shell with the hook command as its last argument.
  const [shell, ...shellArgs] = process.platform === 'win32'
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command + '; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }']
    : ['bash', '-c', command];
  for (const submitted of ['gh pr merge 35', 'git status']) {
    const result = spawnSync(shell, shellArgs, { cwd: repo, encoding: 'utf8',
      input: JSON.stringify(input('gemini', submitted, repo)),
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    if (submitted === 'git status') assert.equal(result.stdout, '');
    else assertDenied('gemini', JSON.parse(result.stdout), /deliver\.cjs/);
  }
});

test('--install-guard defaults to the installed CLIs', () => {
  const repo = tempRepo(tmp, 'detected tools');
  const present = path.join(tmp, 'present.cjs');
  const missing = path.join(tmp, 'missing.cjs');
  fs.writeFileSync(present, "if (process.argv[2] !== '--version') process.exitCode = 1;");
  execFileSync(process.execPath, [configScript, '--install-guard'], { cwd: repo, env: {
    ...process.env,
    PARALLEL_PR_BIN_CLAUDE: missing,
    PARALLEL_PR_BIN_CODEX: present,
    PARALLEL_PR_BIN_GEMINI: present,
  } });
  assert.equal(fs.existsSync(path.join(repo, '.claude/settings.json')), false);
  for (const tool of ['codex', 'gemini']) {
    const [event, , file] = toolSettings[tool];
    assert.equal(readSettings(repo, file).hooks[event].length, 1);
  }
});
