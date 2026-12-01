#!/usr/bin/env bun
/**
 * Scaffolds a Horizon theme with the Benchmark frontend layer.
 *
 *   cd ~/Developer/my-theme
 *   bun ~/Developer/benchmark.shopify.dev-base/setup.ts [--yes] [--config setup.config.json]
 *
 * The layer itself lives in template/ as real files. This script only orchestrates:
 * prompts, Horizon acquisition, the substituting copy, the core-file patches and the
 * verification run.
 */

import { $ } from 'bun';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import * as readline from 'node:readline';

const TEMPLATE_DIR = join(import.meta.dir, 'template');
const HORIZON_REPO = 'https://github.com/Shopify/horizon.git';
const THEME_DIRS = ['assets', 'blocks', 'config', 'layout', 'locales', 'sections', 'snippets', 'templates'] as const;
const DOTFILE_ROOTS = new Set(['_claude', '_github', '_gitignore', '_shopifyignore', '_yarnrc.yml']);

const CART_TEMPLATE_PATHS = [
  'sections/__NS__-cart-drawer.liquid',
  'sections/cart-group.json',
  'snippets/__NS__-cart-line.liquid',
  'snippets/__NS__-cart-module.liquid',
  'frontend/modules/core/cart.ts',
  'frontend/modules/elements/cart-discount',
  'frontend/modules/elements/sticky-buy',
  'frontend/modules/sections/cart-drawer',
  'frontend/modules/types/liquid-ajax-cart.d.ts',
  'tools/check-horizon-boundary.mjs',
] as const;

const CART_BARREL_LINES: Record<string, RegExp> = {
  'frontend/modules/core/index.ts': /^import '\.\/cart';\n/m,
  'frontend/modules/elements/index.ts': /^import '\.\/(cart-discount|sticky-buy)';\n/gm,
  'frontend/modules/sections/index.ts': /^import '\.\/cart-drawer';\n/m,
  'frontend/entrypoints/custom_styling.scss': /^@use '\.\.\/modules\/(elements\/cart-discount|elements\/sticky-buy|sections\/cart-drawer)\/[\w-]+';\n/gm,
};

const DELETED_WITH_CART = [
  'snippets/cart-drawer.liquid',
  'sections/cart-drawer-section.liquid',
  'sections/quick-order-list.liquid',
] as const;

const BENCHMARK_TOOLS_REPO = 'benchmarkcommerce/benchmark-tools';
const REQUIRED_PLUGINS = ['benchmark-tools@benchmark-tools', 'mattpocock-skills@claude-plugins-official'] as const;

type HorizonSource = 'latest' | 'ref' | 'store' | 'keep';
type CartOwner = 'liquid-ajax-cart' | 'horizon';
type PluginState = 'enabled' | 'disabled' | 'missing';

type SetupConfig = {
  projectName: string;
  namespace: string;
  horizonSource: HorizonSource;
  horizonRef: string;
  cartOwner: CartOwner;
  githubIntegration: boolean;
  storeUrl: string;
  themeToken: string;
  storefrontPassword: string;
  devThemeId: string;
  pullThemeId: string;
  install: boolean;
  installTooling: boolean;
  commit: boolean;
};

type Horizon = {
  version: string;
  source: string;
};

type ThemeInfo = {
  id: string;
  name: string;
  role: string;
};

type Patch = {
  file: string;
  change: string;
  apply: (source: string, config: SetupConfig) => string | null;
};

const COLORS = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
} as const;

function log(message: string, color: string = COLORS.reset): void {
  console.log(`${color}${message}${COLORS.reset}`);
}

function header(message: string): void {
  console.log(`\n${'═'.repeat(60)}`);
  log(message, COLORS.bright + COLORS.cyan);
  console.log(`${'═'.repeat(60)}\n`);
}

let rl: readline.Interface | null = null;

function prompt(question: string): Promise<string> {
  rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((_resolve) => {
    rl!.question(`${COLORS.yellow}${question}${COLORS.reset} `, (_answer) => _resolve(_answer.trim()));
  });
}

async function select(question: string, options: string[], defaultIndex = 0): Promise<number> {
  log(question, COLORS.bright);
  options.forEach((_option, _i) => log(`  ${_i + 1}. ${_option}${_i === defaultIndex ? ' (default)' : ''}`));
  const _answer = await prompt(`Choose 1-${options.length}:`);
  const _index = Number.parseInt(_answer, 10) - 1;
  return _index >= 0 && _index < options.length ? _index : defaultIndex;
}

async function confirm(question: string, fallback = true): Promise<boolean> {
  const _answer = (await prompt(`${question} (${fallback ? 'Y/n' : 'y/N'}):`)).toLowerCase();
  if (!_answer) return fallback;
  return ['y', 'yes'].includes(_answer);
}

function parseStoreUrl(input: string): string {
  const _trimmed = input.trim();
  if (!_trimmed) return '';

  const _adminMatch = _trimmed.match(/admin\.shopify\.com\/store\/([^/?#]+)/);
  if (_adminMatch) return `${_adminMatch[1]}.myshopify.com`;

  const _host = _trimmed.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return _host.includes('.') ? _host : `${_host}.myshopify.com`;
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function defaultConfig(): SetupConfig {
  const _projectName = basename(process.cwd()).replace(/\.shopify$/, '');
  return {
    projectName: _projectName,
    namespace: _projectName.split(/[-_.\s]/)[0].toLowerCase(),
    horizonSource: 'latest',
    horizonRef: '',
    cartOwner: 'liquid-ajax-cart',
    githubIntegration: true,
    storeUrl: '',
    themeToken: '',
    storefrontPassword: '',
    devThemeId: '',
    pullThemeId: '',
    install: true,
    installTooling: true,
    commit: true,
  };
}

function validateConfig(config: SetupConfig): void {
  if (!/^[a-z][a-z0-9]*$/.test(config.namespace)) {
    throw new Error(`Namespace "${config.namespace}" must be lowercase letters and digits, starting with a letter.`);
  }
  if (config.horizonSource === 'ref' && !config.horizonRef) {
    throw new Error('horizonSource "ref" needs horizonRef (a tag, branch or commit).');
  }
  if (config.horizonSource === 'store' && !(config.storeUrl && config.themeToken && config.pullThemeId)) {
    throw new Error('horizonSource "store" needs storeUrl, themeToken and pullThemeId.');
  }
}

async function loadConfigFile(path: string): Promise<SetupConfig> {
  const _parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<SetupConfig>;
  const _defaults = defaultConfig();
  const _projectName = _parsed.projectName || _defaults.projectName;
  return {
    ..._defaults,
    namespace: _projectName.split(/[-_.\s]/)[0].toLowerCase(),
    ..._parsed,
    projectName: _projectName,
    storeUrl: parseStoreUrl(_parsed.storeUrl ?? ''),
  };
}

async function fetchThemes(storeUrl: string, token: string): Promise<ThemeInfo[]> {
  try {
    const _result = await $`shopify theme list --store ${storeUrl} --password ${token} --json`.quiet().nothrow();
    if (_result.exitCode !== 0) return [];
    const _themes = JSON.parse(_result.stdout.toString()) as { id: number; name: string; role: string }[];
    return _themes.map((_t) => ({ id: String(_t.id), name: _t.name, role: _t.role }));
  } catch {
    return [];
  }
}

async function chooseTheme(themes: ThemeInfo[], question: string, allowLive: boolean): Promise<string> {
  const _candidates = allowLive ? themes : themes.filter((_t) => _t.role !== 'live');
  if (_candidates.length === 0) return '';

  const _options = [..._candidates.map((_t) => `${_t.name} (${_t.role}) - ${_t.id}`), 'Skip - set it later'];
  const _choice = await select(question, _options, _options.length - 1);
  return _candidates[_choice]?.id ?? '';
}

async function askQuestions(): Promise<SetupConfig> {
  const _config = defaultConfig();
  header('Shopify theme setup');

  _config.projectName = (await prompt(`Project name (default: ${_config.projectName}):`)) || _config.projectName;
  const _defaultNamespace = _config.projectName.split(/[-_.\s]/)[0].toLowerCase();
  _config.namespace = ((await prompt(`Namespace prefix (default: ${_defaultNamespace}):`)) || _defaultNamespace).toLowerCase();

  const _source = await select('Base theme source:', [
    'Clone latest Horizon from GitHub',
    'Clone Horizon at a tag, branch or commit',
    'Pull a Horizon theme from the store',
    'Keep the Horizon files already in this directory',
  ]);
  _config.horizonSource = (['latest', 'ref', 'store', 'keep'] as const)[_source];
  if (_config.horizonSource === 'ref') _config.horizonRef = await prompt('Horizon ref (e.g. v3.4.0):');

  const _cart = await select('Cart owner:', [
    'Liquid Ajax Cart (patches six Horizon files, deletes three)',
    'Horizon (no cart layer, no boundary guard)',
  ]);
  _config.cartOwner = _cart === 0 ? 'liquid-ajax-cart' : 'horizon';

  const _deploy = await select('Deploy:', [
    'Shopify GitHub integration owns the live theme (settings_data.json tracked, CI commits assets)',
    'CLI push only (settings_data.json ignored, CI only verifies)',
  ]);
  _config.githubIntegration = _deploy === 0;

  const _needsStore = _config.horizonSource === 'store';
  if (_needsStore || (await confirm('Configure store credentials now?', false))) {
    _config.storeUrl = parseStoreUrl(await prompt('Store URL or admin URL:'));
    _config.themeToken = await prompt('Theme access token (shptka_...):');
    _config.storefrontPassword = await prompt('Storefront password (blank if none):');

    const _themes = await fetchThemes(_config.storeUrl, _config.themeToken);
    if (_themes.length === 0) log('Could not list themes. Set theme ids in shopify.theme.toml later.', COLORS.yellow);
    if (_needsStore) _config.pullThemeId = await chooseTheme(_themes, 'Theme to pull as the baseline:', true);
    _config.devThemeId = await chooseTheme(_themes, 'Unpublished theme for the development environment:', false);
  }

  _config.install = await confirm('Install dependencies and verify (type-check, lint, boundary, build)?');
  _config.installTooling = await confirm('Install Benchmark tooling (Claude Code plugins) if missing?');
  _config.commit = await confirm('Commit each stage (pristine Horizon, then the layer)?');
  return _config;
}

async function isGitRepo(): Promise<boolean> {
  return (await $`git rev-parse --is-inside-work-tree`.quiet().nothrow()).exitCode === 0;
}

async function commitStage(config: SetupConfig, paths: string[], message: string): Promise<void> {
  if (!config.commit) return;

  await $`git add -A -- ${paths.filter((_path) => existsSync(_path))}`.quiet();
  if ((await $`git diff --cached --quiet`.nothrow()).exitCode === 0) {
    log(`Nothing to commit for: ${message}`, COLORS.dim);
    return;
  }
  await $`git commit -q -m ${message}`;
  log(`Committed: ${message}`, COLORS.green);
}

async function readHorizonVersion(): Promise<string> {
  try {
    const _schema = JSON.parse(await readFile('config/settings_schema.json', 'utf8')) as Record<string, unknown>[];
    const _info = _schema.find((_entry) => _entry.name === 'theme_info');
    return String(_info?.theme_version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

async function cloneHorizon(ref: string): Promise<string> {
  const _dir = await mkdtemp(join(tmpdir(), 'horizon-'));
  // fetch by ref, not `clone --branch`: --branch rejects a bare commit sha.
  await $`git -C ${_dir} init -q`;
  await $`git -C ${_dir} remote add origin ${HORIZON_REPO}`;
  const _fetch = await $`git -C ${_dir} fetch -q --depth 1 origin ${ref || 'HEAD'}`.quiet().nothrow();
  if (_fetch.exitCode !== 0) {
    throw new Error(`Could not fetch Shopify/horizon@${ref || 'HEAD'}. Horizon publishes no tags: use a branch or a full commit sha.`);
  }
  await $`git -C ${_dir} checkout -q FETCH_HEAD`;

  for (const _themeDir of THEME_DIRS) {
    await rm(_themeDir, { recursive: true, force: true });
    if (existsSync(join(_dir, _themeDir))) await cp(join(_dir, _themeDir), _themeDir, { recursive: true });
  }

  const _sha = (await $`git -C ${_dir} rev-parse --short HEAD`.text()).trim();
  await rm(_dir, { recursive: true, force: true });
  return _sha;
}

async function acquireHorizon(config: SetupConfig): Promise<Horizon> {
  header('Base theme');

  if (config.horizonSource === 'keep') {
    if (!existsSync('config/settings_schema.json')) throw new Error('No theme found here to keep (config/settings_schema.json is missing).');
    log('Keeping the theme files already in this directory.', COLORS.green);
    return { version: await readHorizonVersion(), source: 'the theme files already in the repository' };
  }

  if (config.horizonSource === 'store') {
    await $`shopify theme pull --store ${config.storeUrl} --password ${config.themeToken} --theme ${config.pullThemeId} --path .`;
    log(`Pulled theme ${config.pullThemeId}`, COLORS.green);
    return { version: await readHorizonVersion(), source: `theme \`${config.pullThemeId}\` on \`${config.storeUrl}\`` };
  }

  const _ref = config.horizonSource === 'ref' ? config.horizonRef : '';
  log(`Cloning Shopify/horizon${_ref ? `@${_ref}` : ''}...`, COLORS.cyan);
  const _sha = await cloneHorizon(_ref);
  log(`Horizon ${_sha}`, COLORS.green);
  return {
    version: await readHorizonVersion(),
    source: `[\`Shopify/horizon@${_sha}\`](https://github.com/Shopify/horizon/commit/${_sha})${_ref ? ` (${_ref})` : ''}`,
  };
}

async function measureThemeCheck(): Promise<string> {
  header('Theme check baseline');

  if (!Bun.which('shopify')) return 'not measured (Shopify CLI missing). Run `shopify theme check` and record the count here.';

  const _result = await $`shopify theme check --output json --fail-level crash`.quiet().nothrow();
  try {
    // CLI 4+ reports { errorCount, warningCount, infoCount }; CLI 3 an array of files with offenses.
    const _report = JSON.parse(_result.stdout.toString()) as
      | { errorCount: number; warningCount: number; infoCount: number }
      | { offenses: { severity: number }[] }[];
    const _offenses = Array.isArray(_report) ? _report.flatMap((_file) => _file.offenses) : [];
    const _errors = Array.isArray(_report) ? _offenses.filter((_o) => _o.severity === 0).length : _report.errorCount;
    const _warnings = Array.isArray(_report) ? _offenses.filter((_o) => _o.severity === 1).length : _report.warningCount;
    const _info = Array.isArray(_report) ? _offenses.filter((_o) => _o.severity === 2).length : _report.infoCount;
    const _summary = `**${_errors + _warnings + _info} offenses** (${_errors} errors, ${_warnings} warnings, ${_info} info) on the pristine base theme.`;
    log(_summary.replaceAll('**', ''), COLORS.green);
    return _summary;
  } catch {
    log('Could not parse theme check output.', COLORS.yellow);
    return 'not measured. Run `shopify theme check` on the baseline commit and record the count here.';
  }
}

async function listTemplateFiles(dir: string): Promise<string[]> {
  const _entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return _entries
    .filter((_entry) => _entry.isFile() && _entry.name !== '.DS_Store')
    .map((_entry) => relative(TEMPLATE_DIR, join(_entry.parentPath, _entry.name)));
}

function isCartPath(path: string): boolean {
  return CART_TEMPLATE_PATHS.some((_cartPath) => path === _cartPath || path.startsWith(`${_cartPath}/`));
}

function targetPath(path: string, config: SetupConfig): string {
  const [_root, ..._rest] = path.split('/');
  const _mappedRoot = DOTFILE_ROOTS.has(_root) ? `.${_root.slice(1)}` : _root;
  return [_mappedRoot, ..._rest].join('/').replaceAll('__NS__', config.namespace);
}

function substitute(content: string, config: SetupConfig, horizon: Horizon, baseline: string): string {
  return content
    .replaceAll('__NS_TITLE__', titleCase(config.namespace))
    .replaceAll('__NS__', config.namespace)
    .replaceAll('__PACKAGE__', `${config.projectName}-theme`)
    .replaceAll('__HORIZON_VERSION__', horizon.version)
    .replaceAll('__HORIZON_SOURCE__', horizon.source)
    .replaceAll('__THEME_CHECK_BASELINE__', baseline);
}

async function copyTemplate(config: SetupConfig, horizon: Horizon, baseline: string): Promise<void> {
  header('Frontend layer');

  const _files = await listTemplateFiles(TEMPLATE_DIR);
  let _copied = 0;

  for (const _file of _files) {
    if (config.cartOwner === 'horizon' && isCartPath(_file)) continue;

    const _target = targetPath(_file, config);
    const _content = await readFile(join(TEMPLATE_DIR, _file), 'utf8');
    await mkdir(dirname(_target), { recursive: true });
    await writeFile(_target, substitute(_content, config, horizon, baseline));
    _copied += 1;
  }

  log(`Copied ${_copied} files from template/`, COLORS.green);
}

async function editFile(path: string, edit: (source: string) => string): Promise<void> {
  if (!existsSync(path)) return;
  await writeFile(path, edit(await readFile(path, 'utf8')));
}

async function dropCartLayer(): Promise<void> {
  for (const [_file, _pattern] of Object.entries(CART_BARREL_LINES)) {
    await editFile(_file, (_source) => _source.replace(_pattern, ''));
  }

  await editFile('package.json', (_source) => {
    const _pkg = JSON.parse(_source) as { scripts: Record<string, string>; dependencies: Record<string, string> };
    delete _pkg.scripts['check:boundary'];
    delete _pkg.dependencies['liquid-ajax-cart'];
    return `${JSON.stringify(_pkg, null, 2)}\n`;
  });

  await editFile('.github/workflows/build.yml', (_source) =>
    _source.replace(/\n(\s*#[^\n]*\n)*\s*- run: yarn check:boundary\n/, '\n'),
  );

  await editFile('.claude/CLAUDE.md', (_source) =>
    _source.replace(
      /^# .*\n/,
      (_title) =>
        `${_title}\n> **Cart owner: Horizon.** Setup skipped the Liquid Ajax Cart layer, its boundary guard and its\n> CI step. Every rule below about Liquid Ajax Cart, \`check:boundary\` or the cart drawer does not apply.\n`,
    ),
  );

  log('Cart owner is Horizon: cart layer, guard and CI step skipped; docs flagged.', COLORS.yellow);
}

async function applyCliOnlyDeploy(): Promise<void> {
  await editFile('.gitignore', (_source) =>
    _source.replace(
      /# config\/settings_data\.json is deliberately NOT ignored[^\n]*\n(#[^\n]*\n)*/,
      '# No GitHub integration, so theme-editor settings are not synced through Git.\nconfig/settings_data.json\n',
    ),
  );
  // The baseline commit tracks it, and .gitignore alone never untracks a file.
  await $`git rm -q --cached --ignore-unmatch config/settings_data.json`.quiet().nothrow();

  await editFile('.github/workflows/build.yml', (_source) =>
    _source
      .replace('permissions:\n  contents: write', 'permissions:\n  contents: read')
      .replace(/\n\s*- name: Commit built assets[\s\S]*$/, '\n'),
  );

  log('CLI-only deploy: settings_data.json ignored, CI only verifies.', COLORS.yellow);
}

function removeScriptTag(source: string, asset: string): string {
  const _escaped = asset.replace('.', '\\.');
  return source.replace(new RegExp(`\\n[ \\t]*<script\\s+src="\\{\\{ '${_escaped}' \\| asset_url \\}\\}"[^<]*</script>`, 'g'), '');
}

function wrapProductForm(source: string, config: SetupConfig): string | null {
  const _open = /^([ \t]*)(\{%-? form 'product'[^\n]*data-type: 'add-to-cart-form' -?%\})/m;
  const _close = /^([ \t]*)(\{%-? endform -?%\})(\s*\n[ \t]*<\/product-form-component>)/m;
  if (!_open.test(source) || !_close.test(source) || source.includes('<ajax-cart-product-form>')) return null;

  return source
    .replace(_open, '$1<ajax-cart-product-form>\n$1$2')
    .replace(
      _close,
      `$1$2\n$1  <div class="${config.namespace}-cart-add-error" data-ajax-cart-errors="form"></div>\n$1</ajax-cart-product-form>$3`,
    );
}

const HEAD_PATCH: Patch = {
  file: 'layout/theme.liquid',
  change: 'render theme settings and the vite tags in <head>',
  apply: (_source, _config) => {
    const _anchor = /^([ \t]*)\{\{ content_for_header \}\}/m;
    if (!_anchor.test(_source) || _source.includes(`'${_config.namespace}-theme-settings'`)) return null;

    return _source.replace(
      _anchor,
      `$1{%- render '${_config.namespace}-theme-settings' -%}\n$1{%- render 'vite-tag' with 'custom_styling.scss' -%}\n$1{%- render 'vite-tag' with 'storefront.ts' -%}\n\n$1{{ content_for_header }}`,
    );
  },
};

const CART_PATCHES: Patch[] = [
  {
    file: 'layout/theme.liquid',
    change: 'seed data-ajax-cart-initial-state after <body>',
    apply: (_source) => {
      const _anchor = /^([ \t]*)(<body[^>]*>)\n/m;
      if (!_anchor.test(_source) || _source.includes('data-ajax-cart-initial-state')) return null;
      return _source.replace(
        _anchor,
        '$1$2\n$1  <script type="application/json" data-ajax-cart-initial-state>{{ cart | json }}</script>\n\n',
      );
    },
  },
  {
    file: 'layout/theme.liquid',
    change: "swap Horizon's cart-drawer render for the cart-group section group",
    apply: (_source) => {
      const _anchor = /\{% render 'cart-drawer', render_wrapper: true %\}/;
      if (!_anchor.test(_source)) return null;
      return _source.replace(_anchor, "{% sections 'cart-group' %}");
    },
  },
  {
    file: 'snippets/scripts.liquid',
    change: 'drop product-form, sticky-add-to-cart, fly-to-cart and the standard-actions override',
    apply: (_source) => {
      const _importMap = /^[ \t]*"@theme\/(product-form|sticky-add-to-cart|fly-to-cart)": [^\n]*\n/gm;
      const _overrideComment = /\{%- comment -%\}\s*Registers Horizon's cart-drawer behaviour[\s\S]*?\{%- endcomment -%\}\n/;
      if (!_importMap.test(_source) && !_source.includes('standard-actions-override.js')) return null;

      let _patched = _source.replace(_importMap, '').replace(_overrideComment, '');
      for (const _asset of ['standard-actions-override.js', 'product-form.js', 'fly-to-cart.js', 'sticky-add-to-cart.js']) {
        _patched = removeScriptTag(_patched, _asset);
      }
      return _patched;
    },
  },
  {
    file: 'blocks/buy-buttons.liquid',
    change: 'wrap the product form in <ajax-cart-product-form>',
    apply: wrapProductForm,
  },
  {
    file: 'snippets/quick-add.liquid',
    change: 'wrap the product form in <ajax-cart-product-form>',
    apply: wrapProductForm,
  },
  {
    file: 'sections/product-information.liquid',
    change: 'wrap the sticky bar in the sticky-buy element and make its button a real submit',
    apply: (_source, _config) => {
      const _tag = `${_config.namespace}-sticky-buy`;
      const _open = /^([ \t]*)(<sticky-add-to-cart\n)/m;
      const _close = /^([ \t]*)(<\/sticky-add-to-cart>)/m;
      const _bar = /^([ \t]*)ref="stickyBar"/m;
      const _button = /type="button"(\s+class="sticky-add-to-cart__button[^"]*")\s+ref="addToCartButton"\s+on:click="\/handleAddToCartClick"/;
      if (![_open, _close, _bar, _button].every((_re) => _re.test(_source)) || _source.includes(`<${_tag}>`)) return null;

      return _source
        .replace(_open, `$1<${_tag}>\n$1$2`)
        .replace(_close, `$1$2\n$1</${_tag}>`)
        .replace(_bar, '$1data-ref="sticky-bar"\n$1ref="stickyBar"')
        .replace(_button, 'type="submit"\n        name="add"\n        form="BuyButtons-ProductForm-{{ section.id }}"$1');
    },
  },
];

async function applyPatches(config: SetupConfig): Promise<string[]> {
  header('Core file patches');

  const _patches = config.cartOwner === 'liquid-ajax-cart' ? [HEAD_PATCH, ...CART_PATCHES] : [HEAD_PATCH];
  const _failed: string[] = [];

  for (const _patch of _patches) {
    const _source = existsSync(_patch.file) ? await readFile(_patch.file, 'utf8') : null;
    const _patched = _source === null ? null : _patch.apply(_source, config);

    if (_patched === null) {
      _failed.push(`${_patch.file}: ${_patch.change}`);
      log(`NOT APPLIED  ${_patch.file}: ${_patch.change}`, COLORS.red);
      continue;
    }

    await writeFile(_patch.file, _patched);
    log(`applied      ${_patch.file}: ${_patch.change}`, COLORS.green);
  }

  if (config.cartOwner === 'liquid-ajax-cart') {
    for (const _file of DELETED_WITH_CART) {
      if (!existsSync(_file)) {
        log(`not found    ${_file} (nothing to delete)`, COLORS.yellow);
        continue;
      }
      await rm(_file);
      log(`deleted      ${_file}`, COLORS.green);
    }
  }

  return _failed;
}

async function appendSettingsGroup(config: SetupConfig): Promise<string | null> {
  const _file = 'config/settings_schema.json';
  if (!existsSync(_file)) return `${_file}: append the ${titleCase(config.namespace)} settings group`;

  const _schema = JSON.parse(await readFile(_file, 'utf8')) as { name: string }[];
  const _name = titleCase(config.namespace);
  if (_schema.some((_group) => _group.name === _name)) return null;

  _schema.push({
    name: _name,
    settings: [
      { type: 'header', content: 'Developer' },
      {
        type: 'checkbox',
        id: `${config.namespace}_dev_mode`,
        label: 'Enable debug logging',
        info: 'Logs from custom theme code are printed to the browser console. Leave off in production.',
        default: false,
      },
      {
        type: 'checkbox',
        id: `${config.namespace}_styleguide_enabled`,
        label: 'Show the styleguide page',
        info: `Renders the live token reference on any page using the ${_name} styleguide section. Turn off before launch.`,
        default: false,
      },
    ],
  } as { name: string });

  await writeFile(_file, `${JSON.stringify(_schema, null, 2)}\n`);
  log(`applied      ${_file}: append the ${_name} settings group`, COLORS.green);
  return null;
}

async function writeThemeToml(config: SetupConfig): Promise<void> {
  if (!config.storeUrl) return;

  const _toml = (await readFile('example.shopify.theme.toml', 'utf8'))
    .replaceAll('your-store.myshopify.com', config.storeUrl)
    .replace('DEV_THEME_ID', config.devThemeId || 'DEV_THEME_ID')
    .replace('password = "shptka_..."', `password = "${config.themeToken || 'shptka_...'}"`)
    .replace('store_password = ""', `store_password = "${config.storefrontPassword}"`);

  await writeFile('shopify.theme.toml', _toml);
  log('Created: shopify.theme.toml (gitignored)', COLORS.green);
}

async function createProjectProfile(config: SetupConfig): Promise<void> {
  const _preview = config.devThemeId
    ? `https://${config.storeUrl}/?preview_theme_id=${config.devThemeId} (environment "development")`
    : '<set by /kickoff setup>';
  const _branches = config.githubIntegration
    ? "- **Production:** main\n- **PR target:** <set by /kickoff setup>\n- **Test branch:** <set by /kickoff setup> (Shopify's GitHub integration syncs main, staging and qa to themes)"
    : '- **Production:** main\n- **PR target:** main\n- **Test branch:** none (CLI deploys only)';
  const _gates = config.cartOwner === 'liquid-ajax-cart' ? '- `yarn check:boundary`\n' : '';

  const _profile = `# Project profile: ${config.projectName}

Status: draft. Run \`/kickoff setup\` in Claude Code to fill in the values marked "set by /kickoff setup".

## Project

- **Client:** ${config.projectName}
- **Owner:** benchmark
- **Type:** shopify-theme
- **GitHub:** <set by /kickoff setup>

## Tracker

- **Tracker:** clickup
- **Location:** <set by /kickoff setup>
- **Server:** ClickUp connector
- **Task ID prefix:** <set by /kickoff setup>
- **Statuses:** <set by /kickoff setup>
- **Status changes:** agents move tasks to In progress on claim and to In review when the PR opens.
  Done comes from the merge (tracker automation) or a human. Agents never log time.

## Branches

${_branches}
- **Branch name:** <type>/<id>-<slug>  e.g. feat/bc-179-tracking-taxonomy
- **No ticket:** <type>/<slug>
- **Rule:** lowercase, at most 50 characters, \`-2\` suffix when the name is taken.

## Quality gates

- \`yarn type-check\`
- \`yarn lint\`
${_gates}- \`shopify theme check\` (only new offenses count)

Never run a build command as a gate.

## Preview

${_preview}

## Review

- **Reviewer:** from ~/.claude/benchmark-tools.json
- **PR reviewers:** <set by /kickoff setup>

## Comments

- **Audience:** client
- **Language:** plain outcomes a client can check in ten seconds. Every posted comment goes
  through stop-slop first and contains only the comment and its links.
`;

  await mkdir('docs/agents', { recursive: true });
  await writeFile('docs/agents/project.md', _profile);
  log('Created: docs/agents/project.md (draft)', COLORS.green);
}

function yarnCommand(): string[] {
  // `corepack yarn` honours packageManager without `corepack enable`, which needs
  // write access to the global bin dir. Homebrew's node ships without corepack.
  return Bun.which('corepack') ? ['corepack', 'yarn'] : ['npx', '-y', 'corepack', 'yarn'];
}

async function installAndVerify(config: SetupConfig): Promise<Map<string, boolean>> {
  header('Install and verify');

  const _results = new Map<string, boolean>();
  const _yarn = yarnCommand();
  const _steps = [
    ['install'],
    ['type-check'],
    ['lint'],
    ...(config.cartOwner === 'liquid-ajax-cart' ? [['check:boundary']] : []),
    ['build'],
  ];

  for (const _step of _steps) {
    log(`yarn ${_step.join(' ')}`, COLORS.cyan);
    const _result = await $`${_yarn} ${_step}`.env({ ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' }).nothrow();
    _results.set(_step[0], _result.exitCode === 0);
    if (_result.exitCode !== 0) log(`yarn ${_step[0]} failed`, COLORS.red);
    if (_step[0] === 'install' && _result.exitCode !== 0) break;
  }

  return _results;
}

async function getPluginStates(): Promise<Map<string, PluginState>> {
  const _states = new Map<string, PluginState>(REQUIRED_PLUGINS.map((_id) => [_id, 'missing']));
  const _result = await $`claude plugin list --json`.quiet().nothrow();
  if (_result.exitCode !== 0) return _states;

  try {
    const _plugins = JSON.parse(_result.stdout.toString()) as { id: string; enabled: boolean }[];
    for (const _plugin of _plugins) {
      if (_states.has(_plugin.id)) _states.set(_plugin.id, _plugin.enabled ? 'enabled' : 'disabled');
    }
  } catch {
    return _states;
  }
  return _states;
}

function logToolingCommands(): void {
  log(`   claude plugin marketplace add ${BENCHMARK_TOOLS_REPO}`, COLORS.yellow);
  REQUIRED_PLUGINS.forEach((_id) => log(`   claude plugin install ${_id}`, COLORS.yellow));
}

async function ensureBenchmarkTools(config: SetupConfig): Promise<boolean> {
  header('Benchmark tooling');

  if (!Bun.which('claude')) {
    log('Claude Code is not installed. Install it, then run:', COLORS.yellow);
    logToolingCommands();
    return false;
  }

  const _states = await getPluginStates();
  const _pending = REQUIRED_PLUGINS.filter((_id) => _states.get(_id) !== 'enabled');
  if (_pending.length === 0) {
    log('benchmark-tools and mattpocock-skills are installed.', COLORS.green);
    return true;
  }

  if (!config.installTooling) {
    log('Skipped. Install them later with:', COLORS.yellow);
    logToolingCommands();
    return false;
  }

  if (_states.get('benchmark-tools@benchmark-tools') === 'missing') {
    await $`claude plugin marketplace add ${BENCHMARK_TOOLS_REPO}`.quiet().nothrow();
  }

  for (const _id of _pending) {
    const _action = _states.get(_id) === 'disabled' ? 'enable' : 'install';
    const _result = await $`claude plugin ${_action} ${_id}`.quiet().nothrow();
    if (_result.exitCode !== 0) {
      log(`Could not ${_action} ${_id}: ${_result.stderr.toString().trim()}`, COLORS.red);
      logToolingCommands();
      return false;
    }
    log(`${_action === 'enable' ? 'Enabled' : 'Installed'}: ${_id}`, COLORS.green);
  }
  return true;
}

function displaySummary(failedPatches: string[], verify: Map<string, boolean>, toolingReady: boolean): void {
  header('Summary');

  if (failedPatches.length > 0) {
    log(`${failedPatches.length} patch(es) did not apply. Horizon moved the markup; apply these by hand:`, COLORS.red);
    failedPatches.forEach((_patch) => log(`  - ${_patch}`, COLORS.red));
  } else {
    log('Every core-file patch applied.', COLORS.green);
  }

  for (const [_step, _ok] of verify) log(`yarn ${_step}: ${_ok ? 'passed' : 'FAILED'}`, _ok ? COLORS.green : COLORS.red);

  log('\nNext:', COLORS.bright);
  log('  yarn dev                 Shopify CLI on 9292 + Vite on 5173', COLORS.yellow);
  if (!toolingReady) logToolingCommands();
  log('  claude → /kickoff setup  finish docs/agents/project.md', COLORS.yellow);
  log('  claude → /kickoff new    brief, decisions, kickoff tickets', COLORS.yellow);
}

async function main(): Promise<void> {
  const _configFlag = process.argv.indexOf('--config');
  const _configPath = _configFlag !== -1 ? process.argv[_configFlag + 1] : '';
  const _config = _configPath
    ? await loadConfigFile(_configPath)
    : process.argv.includes('--yes')
      ? defaultConfig()
      : await askQuestions();
  rl?.close();
  validateConfig(_config);

  if (existsSync('setup.ts') && existsSync('template')) {
    throw new Error('This directory holds the generator itself. Run setup.ts from the target theme directory.');
  }

  if (!(await isGitRepo())) await $`git init -q`;
  if (_config.commit && (await $`git status --porcelain`.text()).trim()) {
    log('Working tree has uncommitted changes; they will not be included in the stage commits.', COLORS.yellow);
  }

  const _horizon = await acquireHorizon(_config);
  const _baseline = await measureThemeCheck();
  await commitStage(_config, [...THEME_DIRS], `chore(theme): seed Horizon ${_horizon.version} as the baseline`);

  await copyTemplate(_config, _horizon, _baseline);
  if (_config.cartOwner === 'horizon') await dropCartLayer();
  if (!_config.githubIntegration) await applyCliOnlyDeploy();

  const _failed = await applyPatches(_config);
  const _settingsFailure = await appendSettingsGroup(_config);
  if (_settingsFailure) _failed.push(_settingsFailure);

  await writeThemeToml(_config);
  await createProjectProfile(_config);

  const _verify = _config.install ? await installAndVerify(_config) : new Map<string, boolean>();
  await commitStage(_config, ['.'], `feat(theme): add the ${_config.namespace} frontend layer`);

  const _toolingReady = await ensureBenchmarkTools(_config);
  displaySummary(_failed, _verify, _toolingReady);
}

main().catch((_error: unknown) => {
  rl?.close();
  log(`\nSetup failed: ${_error instanceof Error ? _error.message : String(_error)}`, COLORS.red);
  process.exit(1);
});
