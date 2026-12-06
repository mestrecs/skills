'use strict';
// Inspect direct shell commands without executing the submitted text.
const fs = require('node:fs');
const path = require('node:path');
const { git } = require('../common.cjs');
const { CONFIG_FILE, DEFAULTS } = require('../config.cjs');

const DELIVER = 'Run node <skill>/scripts/deliver.cjs --dir <worktree> --body <file>.';
const WORKTREE = 'Run node <skill>/scripts/worktree.cjs new <slug> and work in that checkout.';
const MUTATIONS = new Set(['commit', 'merge', 'rebase']);
const INSPECTED = new Set([...MUTATIONS, 'push', 'pr merge', 'reset', 'checkout', 'clean']);
const COMMIT_OPTIONS_WITH_VALUE = new Set([
  'm', 'F', 'C', 'c', 't', 'S', '--message', '--file', '--reuse-message',
  '--reedit-message', '--template', '--author', '--date', '--fixup', '--squash',
  '--trailer', '--cleanup', '--pathspec-from-file',
]);
const PUSH_OPTIONS_WITH_VALUE = new Set(['o', '--push-option', '--receive-pack', '--exec', '--repo', '--recurse-submodules']);
const CLEAN_OPTIONS_WITH_VALUE = new Set(['e', '--exclude']);
const META = /[\s;&|<>()]/;

// Keep argument boundaries (including quoted paths/refspecs), but only split at
// unquoted shell operators. Skip heredoc bodies when their command line ends.
function* commands(source, powershell) {
  let i = 0;

  function* scan(group) {
    let words = [];
    let word = '';
    let started = false;
    let quote = '';
    let redirection = false;
    let heredocTabs = null;
    const heredocs = [];
    function finishWord() {
      if (started) {
        if (heredocTabs !== null) heredocs.push({ end: word, tabs: heredocTabs });
        else if (!redirection) words.push(word);
        redirection = false;
        heredocTabs = null;
      }
      started = false;
      word = '';
    }
    for (; i < source.length; i++) {
      const c = source[i];
      const next = source[i + 1];
      if ((c === '\\' && quote !== "'" && (!powershell || heredocTabs !== null || next === '\n' || next === '\r')) ||
          (c === '`' && powershell && quote !== "'" && heredocTabs === null)) {
        if (next === '\n' || (next === '\r' && source[i + 2] === '\n')) {
          i += next === '\r' ? 2 : 1;
          continue;
        }
        if (next && (!quote || /["\\$`]/.test(next))) {
          started = true;
          word += next;
          i++;
          continue;
        }
      }
      if (c === '$' && next === '(' && quote !== "'" && heredocTabs === null) {
        started = true;
        word += '$()';
        i += 2;
        yield { boundary: '(' };
        yield* scan(true);
        yield { boundary: ')' };
        continue;
      }
      if (quote) {
        if (c === quote && powershell && heredocTabs === null && next === quote) {
          word += c;
          i++;
        } else if (c === quote) quote = '';
        else word += c;
        continue;
      }
      if (powershell && heredocTabs === null && c === '@' && (next === '"' || next === "'")) {
        const opening = /^[ \t]*\r?\n/.exec(source.slice(i + 2));
        if (opening) {
          const body = i + 2 + opening[0].length;
          const end = new RegExp('^' + next + '@', 'gm');
          end.lastIndex = body;
          if (!end.exec(source)) {
            i = source.length;
            return;
          }
          started = true;
          i = end.lastIndex - 1;
          continue;
        }
      }
      if (c === '"' || c === "'") {
        quote = c;
        started = true;
        continue;
      }
      if (c === '#' && !started) {
        while (i + 1 < source.length && source[i + 1] !== '\n') i++;
        continue;
      }
      if (c === '<' || c === '>') {
        if (started && heredocTabs === null && /^\d+$/.test(word)) started = false;
        finishWord();
        redirection = true;
        heredocTabs = null;
        if (c === '<' && next === '<' && source[i + 2] !== '<') {
          heredocTabs = source[i + 2] === '-';
          i += heredocTabs ? 2 : 1;
        } else if (next === c || next === '&') {
          i++;
        }
        continue;
      }
      if (META.test(c)) {
        finishWord();
        if (!/[;&|()\n]/.test(c)) continue;
        if (c === '(' || c === ')') {
          if (words.length) yield { words, operator: '' };
          words = [];
          redirection = false;
          heredocTabs = null;
          if (c === '(') {
            i++;
            yield { boundary: '(' };
            yield* scan(true);
            yield { boundary: ')' };
          } else if (group) return;
          continue;
        }
        // PowerShell uses a leading & to invoke a quoted executable path.
        if (c === '&' && powershell && !words.length && next !== '&') continue;
        const operator = (c === '&' || c === '|') && next === c ? c + source[++i] : c;
        if (words.length) yield { words, operator };
        words = [];
        redirection = false;
        heredocTabs = null;
        if (c === '\n') {
          for (const { end, tabs } of heredocs.splice(0)) {
            while (i + 1 < source.length) {
              const lineEnd = source.indexOf('\n', i + 1);
              const line = source.slice(i + 1, lineEnd === -1 ? undefined : lineEnd).replace(/\r$/, '');
              i = lineEnd === -1 ? source.length : lineEnd;
              if ((tabs ? line.replace(/^\t+/, '') : line) === end) break;
            }
          }
        }
      } else {
        word += c;
        started = true;
      }
    }
    if (quote) return;
    finishWord();
    if (words.length) yield { words, operator: '' };
  }

  yield* scan(false);
}

function executable(word, windows) {
  const name = path.win32.basename(word).replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  return windows ? name.toLowerCase() : name;
}

function gitCommand(words, cwd) {
  let i = 1;
  const configArgs = [];
  for (; words[i]?.startsWith('-'); i++) {
    const arg = words[i];
    if (arg === '-C') {
      if (++i >= words.length) return null;
      if (words[i]) cwd = path.resolve(cwd, words[i]);
    } else if (arg === '-c' || arg === '--config-env') {
      if (++i >= words.length) return null;
      configArgs.push(arg, words[i]);
    } else if (arg.startsWith('--config-env=')) {
      configArgs.push(arg);
    } else if (arg === '--namespace') {
      i++;
    } else if (!/^(?:--(?:no-pager|paginate|no-replace-objects|no-optional-locks|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs)|--(?:namespace|super-prefix)=.+)$/.test(arg)) {
      return null;
    }
  }
  return { cwd, configArgs, action: words[i], args: words.slice(i + 1) };
}

// Git accepts short option bundles and consumes message/push-option values
// even when those values themselves start with a dash.
function parseArgs(args, valueOptions) {
  const options = new Map();
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = equals === -1 ? arg : arg.slice(0, equals);
      const value = equals >= 0 ? arg.slice(equals + 1) : valueOptions.has(name) ? args[++i] : true;
      options.set(name, value);
    } else if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const name = arg[j];
        if (valueOptions.has(name)) {
          // -S takes an optional attached signing key, never the next word.
          options.set(name, arg.slice(j + 1) || (name === 'S' ? true : args[++i]));
          break;
        }
        options.set(name, true);
      }
    } else positional.push(arg);
  }
  return { options, positional };
}

function configValues(output) {
  const config = new Map();
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const split = entry.indexOf('\n');
    const key = split === -1 ? entry : entry.slice(0, split).replace(/\r$/, '');
    if (!config.has(key)) config.set(key, []);
    // A valueless mirror setting is true, while an explicitly empty value is false.
    config.get(key).push(split === -1 ? (/^remote\..+\.mirror$/.test(key) ? 'true' : '') : entry.slice(split + 1));
  }
  return config;
}

function wildcardMatch(pattern, ref) {
  const [start, end] = pattern.split('*');
  if (ref.length < start.length + end.length || !ref.startsWith(start) || !ref.endsWith(end)) return null;
  return ref.slice(start.length, ref.length - end.length);
}

function matchingLocalRef(ref, refs) {
  const names = new Set([ref, 'refs/' + ref, 'refs/tags/' + ref, 'refs/heads/' + ref,
    'refs/remotes/' + ref, 'refs/remotes/' + ref + '/HEAD']);
  const matches = refs.filter((name) => names.has(name));
  const strong = matches.filter((name) => name === ref || name.slice(5) === ref || /^refs\/(?:heads|tags)\//.test(name));
  const candidates = strong.length ? strong : matches;
  return candidates.length === 1 ? candidates[0] : null;
}

function targetsBase(options, positional, base, query) {
  const baseRef = 'refs/heads/' + base;
  const isBase = (ref) => ref === base || ref === baseRef;
  const isBaseDestination = (ref) => isBase(ref) || ref === 'heads/' + base;
  const hasBase = () => Boolean(query('rev-parse', '--verify', '--quiet', baseRef));
  if (options.has('--mirror')) return true;

  let head;
  const current = () => {
    if (head === undefined) head = query('symbolic-ref', '--quiet', 'HEAD');
    return head;
  };
  const branchName = () => current()?.replace(/^refs\/heads\//, '');
  const destination = (refspec) => {
    const spec = refspec.replace(/^\+/, '');
    const colon = spec.indexOf(':');
    if (spec === ':') return hasBase();
    if (colon !== -1) {
      const target = spec.slice(colon + 1);
      if (!target.includes('*')) return isBaseDestination(target);
      const src = spec.slice(0, colon);
      return [baseRef, base, 'heads/' + base].some((ref) => {
        const capture = wildcardMatch(target, ref);
        return capture !== null && Boolean(query('rev-parse', '--verify', '--quiet', '--end-of-options', src.replace('*', () => capture)));
      });
    }
    return spec === 'HEAD' ? current() === baseRef : isBase(spec);
  };

  const output = query('config', '-l', '-z');
  if (output === null) return false;
  const config = configValues(output);
  const values = (key) => config.get(key) ?? [];
  const setting = (key) => values(key).at(-1);
  const tracking = (name) => values('branch.' + name + '.merge');
  const pushDefault = setting('push.default')?.toLowerCase();
  const upstream = pushDefault === 'upstream' || pushDefault === 'tracking';
  let remote = positional[0] ?? options.get('--repo');
  if (!remote) {
    const remotes = new Set([...config.keys()].flatMap((key) => /^remote\.(.+)\.[^.]+$/.exec(key)?.[1] ?? []));
    const branch = branchName();
    remote = (branch && setting('branch.' + branch + '.pushremote')) || setting('remote.pushdefault') ||
      (branch && setting('branch.' + branch + '.remote')) || (remotes.size === 1 ? [...remotes][0] : 'origin');
  }
  const mirror = setting('remote.' + remote + '.mirror');
  const numericMirror = /^[+-]?(0x[\da-f]+|0[0-7]*|[1-9]\d*)[kmg]?$/i.exec(mirror);
  if (/^(?:true|yes|on)$/i.test(mirror) || (numericMirror && Number(numericMirror[1]))) return true;
  if (options.has('--all') || options.has('--branches')) return hasBase();

  const refspecs = positional.slice(1);
  const deleting = options.has('--delete') || options.has('d');
  const unmapped = [];
  for (let i = 0; i < refspecs.length; i++) {
    const refspec = refspecs[i];
    if (refspec === 'tag') i++; // "tag <name>" always targets refs/tags.
    else if (deleting) {
      if (isBaseDestination(refspec)) return true;
    } else if (refspec.includes(':') || refspec.startsWith('+')) {
      if (destination(refspec)) return true;
    } else unmapped.push(refspec);
  }
  if (!unmapped.length && (refspecs.length || options.has('--tags') || deleting)) return false;

  const configured = values('remote.' + remote + '.push');
  if (unmapped.length) {
    if (!configured.length && !upstream) return unmapped.some(destination);

    // Git maps plain sources that uniquely identify a local ref. Use the first
    // matching destination, with branch.*.merge as the upstream-mode fallback.
    const refs = query('for-each-ref', '--format=%(refname)')?.split(/\r?\n/);
    if (!refs) return false;
    const complex = configured.some((spec) => spec.startsWith('^'));
    return unmapped.some((ref) => {
      const source = matchingLocalRef(ref, refs);
      if (!source) return destination(ref);
      for (const spec of configured) {
        const [from, to] = spec.replace(/^\+/, '').split(':');
        if (!to || from.startsWith('^')) continue;
        const capture = from.includes('*') ? wildcardMatch(from, source) : null;
        if (from === source || capture !== null) {
          const mapsToBase = isBaseDestination(capture === null ? to : to.replace('*', () => capture));
          if (!complex || mapsToBase) return mapsToBase;
        }
      }
      if (upstream && source.startsWith('refs/heads/')) {
        const merges = tracking(source.slice('refs/heads/'.length));
        if (merges.length === 1) return isBase(merges[0]);
      }
      return destination(source);
    });
  }

  if (configured.length) return configured.some(destination);
  switch (pushDefault) {
    case 'nothing': return false;
    case 'matching': return hasBase();
    case 'upstream':
    case 'tracking': {
      const branch = branchName();
      if (!branch) return false;
      const merges = tracking(branch);
      if (!merges.length && /^(?:true|yes|on|1)?$/i.test(setting('push.autosetupremote') ?? 'false')) return current() === baseRef;
      return merges.length === 1 && isBase(merges[0]);
    }
    default: return current() === baseRef;
  }
}

function gitOut(cwd, args) {
  const result = git(cwd, args, { timeout: 2000 });
  // Quiet ref probes report an absent ref or a detached HEAD as a status-1 miss.
  if (result.status === 1 && !result.error && !result.stderr && args.includes('--quiet')) return '';
  return result.status === 0 ? result.stdout.trimEnd() : null;
}

function repository(cwd, runGit, windows) {
  const dirs = runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
  if (!dirs) return null;
  const [root, gitDir, commonDir] = dirs.split(/\r?\n/);
  if (!root || !gitDir || !commonDir) return null;
  const normalize = (dir) => windows ? path.win32.normalize(dir).toLowerCase() : path.normalize(dir);
  const main = normalize(gitDir) === normalize(commonDir);
  return { root, main, mainRoot: main ? root : path.dirname(commonDir) };
}

function readConfig(repo) {
  for (const dir of new Set([repo.mainRoot, repo.root])) {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      if (error.code !== 'ENOENT') return null;
    }
  }
  return null;
}

function denial(action, args, repo, config, query) {
  const rules = config.guard?.rules;
  const enabled = (id) => rules?.[id] !== false;
  if (action === 'pr merge' && enabled('manualPrMerge')) {
    return 'Merge the PR through the delivery checks. ' + DELIVER;
  }
  if (action === 'commit' || action === 'push') {
    const { options, positional } = parseArgs(args, action === 'commit' ? COMMIT_OPTIONS_WITH_VALUE : PUSH_OPTIONS_WITH_VALUE);
    if (enabled('noVerify') && (options.has('--no-verify') || options.has('n'))) {
      const retry = action === 'commit' && !repo.main
        ? 'Run git commit without the bypass flag in the task worktree. ' + DELIVER
        : action === 'commit' ? WORKTREE + ' Run git commit there with hooks enabled.' : DELIVER;
      return 'Keep Git verification enabled. ' + retry;
    }
    if (action === 'push' && enabled('basePush') && targetsBase(options, positional, config.baseBranch || DEFAULTS.baseBranch, query)) {
      return 'Push to the base branch through the delivery checks. ' + DELIVER;
    }
  }
  if (repo.main && enabled('mainCheckout')) {
    const separator = args.indexOf('--');
    const mutation = MUTATIONS.has(action) ||
      (action === 'reset' && args.slice(0, separator === -1 ? args.length : separator).includes('--hard')) ||
      (action === 'checkout' && separator !== -1 && args.slice(separator + 1).includes('.')) ||
      (action === 'clean' && hasForce(args));
    if (mutation) return 'Keep the main checkout free of task changes. ' + WORKTREE;
  }
  return null;
}

// Package manager subcommands that write into the project's dependency folder.
const DEPENDENCY_WRITES = {
  npm: new Set(['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add',
    'ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'install-test', 'it', 'install-ci-test', 'cit',
    'uninstall', 'unlink', 'un', 'remove', 'rm', 'r', 'update', 'up', 'upgrade', 'udpate', 'dedupe', 'ddp',
    'prune', 'link', 'ln', 'rebuild', 'rb']),
  pnpm: new Set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'prune',
    'link', 'ln', 'unlink', 'rebuild', 'rb', 'dedupe', 'import']),
  yarn: new Set(['', 'install', 'add', 'remove', 'upgrade', 'up', 'dedupe', 'link', 'unlink']),
  bun: new Set(['install', 'i', 'add', 'a', 'remove', 'rm', 'update', 'link', 'unlink']),
};

// Options whose value may be the next word, so the value is not read as the subcommand.
const DEPENDENCY_VALUE_OPTIONS = new Set(['--loglevel', '--userconfig',
  '--globalconfig', '--cache', '--registry', '--workspace', '--filter', '-F', '--reporter', '--tag', '--omit',
  '--include', '--location']);
// Per manager: options that take a value only there, and the options that point the install at another
// folder. Another manager's folder option is not one (npm ignores --dir), so it takes no value.
const DEPENDENCY_MANAGER_OPTIONS = {
  npm: { values: ['-w', '--prefix'], dirs: ['--prefix'] },
  pnpm: { values: ['--dir', '-C'], dirs: ['--dir', '-C'] },
  yarn: { values: ['--cwd'], dirs: ['--cwd'] },
  bun: { values: ['--cwd'], dirs: ['--cwd'] },
};

// PURE. When a package manager call writes a local dependency folder, returns { dir }: the folder
// option it was given (relative to the shell directory) or null. Returns null for anything else.
function dependencyWrite(name, words) {
  const subcommands = DEPENDENCY_WRITES[name];
  if (!subcommands) return null;
  const own = DEPENDENCY_MANAGER_OPTIONS[name];
  let globalFlag = false;
  let location = null;
  let dir = null;
  let sub = null;
  const args = words.slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const option = arg.startsWith('-') && eq > 0 ? arg.slice(0, eq) : arg;
    let value = option !== arg ? arg.slice(eq + 1) : undefined;
    if (value === undefined && (DEPENDENCY_VALUE_OPTIONS.has(arg) || own.values.includes(arg))) value = args[++i];
    if (option === '-g' || option === '--global') {
      // npm reads a following true/false as the flag's value
      if (value === undefined && /^(?:true|false)$/.test(args[i + 1] ?? '')) value = args[++i];
      globalFlag = value === undefined || value === 'true';
    } else if (option === '--no-global') globalFlag = false;
    else if (option === '--location') location = value ?? null;
    else if (own.dirs.includes(option)) dir = value ?? dir;
    else if (!arg.startsWith('-') && sub === null) sub = arg;
  }
  // npm: --global wins over --location; either one makes the install global
  if (globalFlag || location === 'global') return null;
  if (sub === null && name === 'yarn' && args.some((arg) => /^(?:-v|--version|-h|--help)$/.test(arg))) return null;
  return subcommands.has(sub ?? '') ? { dir } : null;
}

// PURE. True when a package manager call would write the local dependency folder.
function writesDependencies(name, words) {
  return dependencyWrite(name, words) !== null;
}

function sharedDependencyDenial(repo, config, isLink) {
  if (typeof isLink !== 'function' || repo.main || config.guard?.rules?.sharedDependencies === false) return null;
  const linked = (config.linkDependencies ?? DEFAULTS.linkDependencies)
    .filter((dep) => isLink(path.join(repo.root, dep)));
  if (!linked.length) return null;
  return linked.join(', ') + ' in this worktree is a link to the folder every chat shares, so installing here ' +
    'changes it for all of them. Give this worktree its own folder first: run node <skill>/scripts/worktree.cjs ' +
    'own-deps in the worktree, then install.';
}

function hasForce(args) {
  const { options } = parseArgs(args, CLEAN_OPTIONS_WITH_VALUE);
  return options.has('f') || options.has('--force');
}

function decide(input, { windows, gitOut: runGit, readConfig: getConfig, isDirectory, isLink }) {
  const tool = typeof input?.tool_name === 'string' ? input.tool_name.toLowerCase() : '';
  const gemini = input?.hook_event_name === 'BeforeTool' && tool === 'run_shell_command';
  const preTool = input?.hook_event_name === 'PreToolUse' && (tool === 'bash' || tool === 'shell');
  const args = input?.tool_input;
  if ((!gemini && !preTool) || typeof args?.command !== 'string' || typeof input.cwd !== 'string') return null;
  const workdir = [args.workdir, args.dir_path, args.directory].find((dir) => typeof dir === 'string');
  let cwd = path.resolve(input.cwd, workdir || '.');
  let previousOperator = '';
  let locations = [];
  const directories = [];
  const repos = new Map();
  const powershell = windows && tool !== 'bash';
  const deny = (reason) => gemini ? { decision: 'deny', reason } : { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
  } };
  for (const { words, operator, boundary } of commands(args.command, powershell)) {
    if (boundary === '(') {
      directories.push({ cwd, previousOperator, locations });
      locations = locations.slice();
      previousOperator = '';
      continue;
    }
    if (boundary === ')') {
      ({ cwd, previousOperator, locations } = directories.pop());
      continue;
    }
    const piped = previousOperator === '|' || operator === '|';
    previousOperator = operator;
    const name = executable(words[0], windows);
    const pushLocation = name === 'pushd' || (windows && name === 'push-location');
    if (name === 'popd' || (windows && name === 'pop-location')) {
      if (!piped && operator !== '&' && locations.length) cwd = locations.pop();
      continue;
    }
    if (pushLocation || name === 'cd' || (windows && /^(?:set-location|sl)$/.test(name))) {
      const flag = words[1] ?? '';
      const dir = words[flag === '--' || (windows && /^-(?:literalpath|path)$/i.test(flag)) ? 2 : 1];
      if (!piped && operator !== '&') {
        if (dir) {
          const target = path.resolve(cwd, dir);
          if (isDirectory(target)) {
            if (pushLocation) locations.push(cwd);
            cwd = target;
          }
        } else if (powershell && pushLocation && !flag) locations.push(cwd);
        else if (name === 'pushd' && !flag && locations.length) {
          const target = locations.pop();
          locations.push(cwd);
          cwd = target;
        }
      }
      continue;
    }
    const install = dependencyWrite(name, words);
    if (install) {
      const target = install.dir ? path.resolve(cwd, install.dir) : cwd;
      const key = JSON.stringify([target]);
      if (!repos.has(key)) repos.set(key, repository(target, runGit, windows));
      const repo = repos.get(key);
      const config = repo && getConfig(repo);
      const reason = config && sharedDependencyDenial(repo, config, isLink);
      if (reason) return deny(reason);
      continue;
    }
    const manualMerge = (name === 'gh' && words[1] === 'pr' && words[2] === 'merge') ||
      (name === 'glab' && ((words[1] === 'mr' && ['merge', 'accept'].includes(words[2])) ||
        (words[1] === 'api' && words.slice(2).some((word) => /(?:^|\/)merge_requests\/\d+\/merge\/?(?:\?|$)/.test(word)))));
    const cmd = name === 'git' ? gitCommand(words, cwd)
      : manualMerge ? { cwd, action: 'pr merge', args: [] } : null;
    if (!cmd || !INSPECTED.has(cmd.action)) continue;
    const configArgs = cmd.configArgs ?? [];
    const query = (dir, args) => runGit(dir, [...configArgs, ...args]);
    const key = JSON.stringify([cmd.cwd, ...configArgs]);
    if (!repos.has(key)) repos.set(key, repository(cmd.cwd, query, windows));
    const repo = repos.get(key);
    const config = repo && getConfig(repo);
    if (!config) continue;
    let queryFailed = false;
    const reason = denial(cmd.action, cmd.args, repo, config, (...args) => {
      if (queryFailed) return null;
      const output = query(cmd.cwd, args);
      queryFailed = output === null;
      return output;
    });
    // A failed git query lets this command through, but the next commands are still checked.
    if (queryFailed || !reason) continue;
    return deny(reason);
  }
  return null;
}

const systemDeps = {
  gitOut,
  readConfig,
  windows: process.platform === 'win32',
  isDirectory: (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory(),
  // Windows junctions also report as symbolic links.
  // An unreadable path counts as no link, like the other checks the guard cannot complete.
  isLink: (file) => { try { return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true; } catch (_) { return false; } },
};

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('error', () => {});
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const output = decide(input, systemDeps);
      if (output) process.stdout.write(JSON.stringify(output));
    } catch (_) {
      // Unexpected input or an unavailable dependency must not break the tool.
    }
  });
}

if (require.main === module) main();

module.exports = { decide, systemDeps, writesDependencies };
