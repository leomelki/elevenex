// Keep imports literal so the build emits a separate chunk per grammar.
// Only the web lexers already in the renderer run without a grammar load.
export const grammars = {
  bash: () => import('highlight.js/lib/languages/bash'),
  c: () => import('highlight.js/lib/languages/c'),
  cpp: () => import('highlight.js/lib/languages/cpp'),
  csharp: () => import('highlight.js/lib/languages/csharp'),
  objectivec: () => import('highlight.js/lib/languages/objectivec'),
  fsharp: () => import('highlight.js/lib/languages/fsharp'),
  vbnet: () => import('highlight.js/lib/languages/vbnet'),
  java: () => import('highlight.js/lib/languages/java'),
  kotlin: () => import('highlight.js/lib/languages/kotlin'),
  scala: () => import('highlight.js/lib/languages/scala'),
  swift: () => import('highlight.js/lib/languages/swift'),
  dart: () => import('highlight.js/lib/languages/dart'),
  go: () => import('highlight.js/lib/languages/go'),
  rust: () => import('highlight.js/lib/languages/rust'),
  python: () => import('highlight.js/lib/languages/python'),
  ruby: () => import('highlight.js/lib/languages/ruby'),
  php: () => import('highlight.js/lib/languages/php'),
  perl: () => import('highlight.js/lib/languages/perl'),
  lua: () => import('highlight.js/lib/languages/lua'),
  r: () => import('highlight.js/lib/languages/r'),
  elixir: () => import('highlight.js/lib/languages/elixir'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  dos: () => import('highlight.js/lib/languages/dos'),
  sql: () => import('highlight.js/lib/languages/sql'),
  graphql: () => import('highlight.js/lib/languages/graphql'),
  protobuf: () => import('highlight.js/lib/languages/protobuf'),
  json: () => import('highlight.js/lib/languages/json'),
  yaml: () => import('highlight.js/lib/languages/yaml'),
  ini: () => import('highlight.js/lib/languages/ini'),
  markdown: () => import('highlight.js/lib/languages/markdown'),
  diff: () => import('highlight.js/lib/languages/diff'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  makefile: () => import('highlight.js/lib/languages/makefile'),
  cmake: () => import('highlight.js/lib/languages/cmake'),
  groovy: () => import('highlight.js/lib/languages/groovy'),
  gradle: () => import('highlight.js/lib/languages/gradle'),
  nginx: () => import('highlight.js/lib/languages/nginx'),
  wasm: () => import('highlight.js/lib/languages/wasm'),
};

export type Grammar = keyof typeof grammars;
type Language = Grammar | 'html' | 'css' | 'typescript';

const extensions: Readonly<Record<string, Language>> = {
  html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html', astro: 'html',
  xhtml: 'html', rss: 'html', atom: 'html', xjb: 'html', xsd: 'html', xsl: 'html', plist: 'html', wsf: 'html',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  js: 'typescript', jsx: 'typescript', mjs: 'typescript', cjs: 'typescript', mjsx: 'typescript', cjsx: 'typescript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', mtsx: 'typescript', ctsx: 'typescript',
  javascript: 'typescript', typescript: 'typescript',
  rs: 'rust', golang: 'go',
  h: 'c', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', inl: 'cpp', 'c++': 'cpp', 'h++': 'cpp',
  m: 'objectivec', mm: 'objectivec', objc: 'objectivec', cs: 'csharp', csx: 'csharp',
  'obj-c': 'objectivec', 'obj-c++': 'objectivec', 'objective-c++': 'objectivec', 'c#': 'csharp', jsp: 'java',
  fs: 'fsharp', fsx: 'fsharp', vb: 'vbnet', kt: 'kotlin', kts: 'kotlin', sc: 'scala',
  py: 'python', pyi: 'python', pyw: 'python', py3: 'python', rb: 'ruby', rake: 'ruby', gemspec: 'ruby',
  ipython: 'python', gyp: 'python', pycon: 'python', podspec: 'ruby', irb: 'ruby', thor: 'ruby', pluto: 'lua',
  pl: 'perl', pm: 'perl', ex: 'elixir', exs: 'elixir', phtml: 'php',
  sh: 'bash', zsh: 'bash', fish: 'bash', ksh: 'bash', shell: 'bash', console: 'bash', shellsession: 'bash',
  ps1: 'powershell', psd1: 'powershell', psm1: 'powershell', bat: 'dos', cmd: 'dos',
  jsonc: 'json', jsonl: 'json', json5: 'json', ndjson: 'json', ipynb: 'json',
  yml: 'yaml', toml: 'ini', properties: 'ini', cfg: 'ini', env: 'ini',
  md: 'markdown', mdx: 'markdown', mkdown: 'markdown', mkd: 'markdown',
  gql: 'graphql', proto: 'protobuf', patch: 'diff', wat: 'wasm',
  docker: 'dockerfile', containerfile: 'dockerfile', mk: 'makefile', mak: 'makefile', make: 'makefile',
};

const filenames: Readonly<Record<string, Language>> = {
  'cmakelists.txt': 'cmake', gnumakefile: 'makefile', 'nginx.conf': 'nginx', jenkinsfile: 'groovy',
  'go.mod': 'go', 'go.work': 'go',
  gemfile: 'ruby', rakefile: 'ruby', podfile: 'ruby', vagrantfile: 'ruby',
  '.bashrc': 'bash', '.bash_profile': 'bash', '.zshrc': 'bash', '.profile': 'bash',
  '.editorconfig': 'ini', '.gitconfig': 'ini', '.gitmodules': 'ini', '.npmrc': 'ini',
  '.eslintrc': 'json', '.prettierrc': 'json', '.babelrc': 'json', '.stylelintrc': 'json',
  'cargo.lock': 'ini', 'poetry.lock': 'ini', 'pipfile': 'ini', 'pipfile.lock': 'json',
  'composer.lock': 'json', 'yarn.lock': 'yaml',
};

export function reviewLanguage(path: string): Language | undefined {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase();
  if (/^(?:dockerfile|containerfile)(?:\..+)?$/.test(name)) return 'dockerfile';
  if (/^makefile(?:\..+)?$/.test(name)) return 'makefile';
  if (/^\.env(?:\..+)?$/.test(name)) return 'ini';
  if (Object.hasOwn(filenames, name)) return filenames[name];
  const dot = name.lastIndexOf('.');
  if (dot === -1) return undefined;
  const extension = name.slice(dot + 1);
  if (Object.hasOwn(extensions, extension)) return extensions[extension];
  return isGrammar(extension) ? extension : undefined;
}

function isGrammar(name: string): name is Grammar {
  return Object.hasOwn(grammars, name);
}
