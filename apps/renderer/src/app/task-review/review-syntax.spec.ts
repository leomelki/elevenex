import { ReviewSyntax, type ReviewTokenizer } from './review-syntax';

it.each([
  ['script.zsh', 'export NAME="checkout"'], ['src/main.c', 'int main(void) {'], ['src/test.hpp', 'class Checkout {};'],
  ['Checkout.cs', 'public class Checkout {}'], ['Checkout.mm', '@interface Checkout'], ['lib.fs', 'let value = 2'],
  ['Main.vb', 'Public Class Main'], ['Main.java', 'public class Main {}'], ['build.gradle.kts', 'val count = 2'],
  ['main.scala', 'val count = 2'], ['App.swift', 'let value = 42'], ['lib.dart', 'final int count = 2;'],
  ['api.py', 'def retry():'], ['Gemfile', 'gem "rake"'], ['main.php', 'return true;'], ['tool.pl', 'my $count = 3;'],
  ['init.lua', 'local count = 1'], ['plot.R', 'values <- c(1, 2)'], ['job.exs', 'defmodule Job do'],
  ['deploy.ps1', 'function Invoke-Job {'], ['build.cmd', 'echo "start"'],
  ['schema.sql', 'SELECT 1'], ['schema.gql', 'query Orders {'], ['service.proto', 'message Order {'],
  ['tsconfig.jsonc', '  "strict": true,'], ['.github/workflows/test.yml', 'name: test'], ['Cargo.toml', '[package]'],
  ['.env.local', 'DEBUG=true'], ['.editorconfig', 'tab_width = 4'], ['README.md', '# Payments'],
  ['example.patch', '@@ -1,2 +1,5 @@'], ['build\\Dockerfile.dev', 'FROM rust:1.85'], ['CI.Dockerfile', 'RUN make'],
  ['tools/Makefile', 'all: build'], ['CMakeLists.txt', 'project(Checkout LANGUAGES CXX)'],
  ['Jenkinsfile', 'def job = "build"'], ['build.gradle', 'dependencies {'], ['nginx.conf', 'listen 80;'],
  ['sample.wat', '(module'],
])('loads a working grammar for %s and round-trips the line', async (path, text) => {
  const tokenize = await new ReviewSyntax().forFile(path, [{ text }]);
  const spans = tokenize?.(text);
  expect(spans?.some(span => span.token)).toBe(true);
  expect(spans?.map(span => span.text).join('')).toBe(text);
});

it('skips unused grammars, coalesces aliases and scopes reused spans by language', async () => {
  const text = 'return 1';
  const lines = [{ text }];
  const tokenize = vi.fn<ReviewTokenizer>(source => [{ text: source, token: 'keyword' }]);
  const load = vi.fn(async () => tokenize);
  const syntax = new ReviewSyntax(load);
  syntax.forFile('file.go', [{ text: ' '.repeat(5) }, { text: 'a'.repeat(513) }]);
  syntax.forFile('missing.rs', []);
  syntax.forFile('notes.txt', lines);
  syntax.forFile('file.ts', lines);
  expect(load).not.toHaveBeenCalled();
  const first = syntax.forFile('main.go', lines);
  const second = syntax.forFile('lib.GOLANG', lines);
  expect(load).toHaveBeenCalledTimes(1);
  const spans = (await first)?.(text);
  expect((await second)?.(text)).toBe(spans);
  expect((await syntax.forFile('tests.go', lines))?.(text)).toBe(spans);
  expect(tokenize).toHaveBeenCalledTimes(1);
  expect((await syntax.forFile('lib.rs', lines))?.(text)).not.toBe(spans);
  syntax.clear();
  expect((await syntax.forFile('main.go', lines))?.(text)).not.toBe(spans);
  expect(load).toHaveBeenCalledTimes(2);
});

it('bounds cached lines and dense spans, including plain results', async () => {
  const tokenize = vi.fn<ReviewTokenizer>(text => text.startsWith('!')
    ? Array.from(text, text => ({ token: 'number', text })) : undefined);
  const syntax = new ReviewSyntax(async () => tokenize);
  const line = (await syntax.forFile('main.go', [{ text: 'x' }]))!;
  line('x');
  line('x');
  expect(tokenize).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 512; i++) line(String(i));
  line('x');
  expect(tokenize).toHaveBeenCalledTimes(514);
  const dense = '!'.repeat(512);
  const first = line(dense);
  for (let i = 0; i < 8; i++) line('!' + String(i).padStart(511));
  expect(line(dense)).not.toBe(first);
});

it('falls back on import failure, lexer exceptions and incomplete tokens', async () => {
  const text = 'return "<script> &amp;";  ';
  const lines = [{ text }];
  const load = vi.fn<() => Promise<ReviewTokenizer>>()
    .mockRejectedValueOnce(new Error('Unavailable chunk'))
    .mockResolvedValueOnce(() => { throw new Error('Bad fragment'); })
    .mockResolvedValueOnce(() => [{ text: 'return', token: 'keyword' }]);
  const syntax = new ReviewSyntax(load);
  expect(await syntax.forFile('main.go', lines)).toBeUndefined();
  expect((await syntax.forFile('main.go', lines))?.(text)).toBeUndefined();
  expect((await syntax.forFile('main.rs', lines))?.(text)).toBeUndefined();
});
