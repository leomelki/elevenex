import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatMedia, readChatMedia } from './desktop-chat-media.js';
import { chatItem } from './desktop-chat-projection.js';
import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const source = `data:image/png;base64,${png}`;
const item = (content: string): AgentTranscriptItem => ({
  id: 'image-result',
  kind: 'tool_result',
  content,
  timestamp: '2026-11-01T12:00:00Z',
});

describe('chat media boundaries', () => {
  let root: string;
  let workspace: string;
  const home = process.env.CODEX_HOME;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'elevenex-chat-media-'));
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    process.env.CODEX_HOME = join(root, 'codex');
    await mkdir(join(root, 'codex', 'generated_images'), { recursive: true });
  });
  afterEach(async () => {
    if (home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = home;
    await rm(root, { recursive: true, force: true });
  });

  it('keeps generatedImage/MCP/native images out of text and sends references only', () => {
    for (const block of [
      { type: 'image', data: png, mimeType: 'image/png' },
      { type: 'inputImage', imageUrl: source },
      { image_url: source, output_hint: 'generated' },
    ]) {
      const raw = item(JSON.stringify({ content: [block] }));
      const projection = chatItem(raw);
      expect(projection.media).toHaveLength(1);
      expect(JSON.stringify(projection)).not.toContain(png);
      expect(projection.truncated).toBe(false);
      expect(chatMedia(raw).media[0].source).toBe(source);
    }
  });
  it('preserves text alongside images when history has already extracted the prose', () => {
    const raw = {
      ...item('Here is your robot'),
      providerToolResult: [{ type: 'output_image', image_url: source }],
    };
    expect(chatMedia(raw).text).toBe('Here is your robot');
    expect(chatMedia(raw).media).toHaveLength(1);
  });
  it('projects a bracketed local image path without moving its Markdown embed', () => {
    const content = 'Before\n![Capture](<results/Capture (1).png>)\nAfter';
    const projection = chatMedia({ ...item(content), kind: 'assistant' });
    expect(projection.text).toBe(content);
    expect(projection.media).toMatchObject([{ path: 'results/Capture (1).png', inline: false }]);
  });
  it('projects explicit workspace video embeds as recordings at their position in the reply', () => {
    const content = 'Before\n![Walkthrough](<clips/Walkthrough (1).webm>)\nAfter\n[Other clip](other.mp4)';
    const projection = chatItem({ ...item(content), kind: 'assistant' });
    expect(projection.text).toBe(content);
    expect(projection.media).toEqual([
      { id: '0', path: 'clips/Walkthrough (1).webm', caption: 'Walkthrough', inline: false, kind: 'video' },
    ]);
  });
  (process.platform === 'win32' ? it : it.skip)('loads images and recordings from slash-prefixed Windows Markdown embeds', async () => {
    const image = join(workspace, 'preview.png');
    const video = join(workspace, 'demo.mp4');
    const mp4 = Buffer.from([0, 0, 0, 8, 102, 116, 121, 112]);
    await writeFile(image, Buffer.from(png, 'base64'));
    await writeFile(video, mp4);
    const markdownPath = (path: string) => '/' + path.replaceAll('\\', '/');
    const imagePath = markdownPath(image);
    const videoPath = markdownPath(video);
    const reply = { ...item(`![Preview](<${imagePath}>)\n![Demo](<${videoPath}>)`), kind: 'assistant' as const };
    const projected = chatItem(reply);
    expect(projected.media).toMatchObject([{ path: imagePath }, { path: videoPath, kind: 'video' }]);
    const media = chatMedia(reply).media;
    await expect(readChatMedia(media[0].source, workspace, 'codex')).resolves.toBe(source);
    await expect(readChatMedia(media[1].source, workspace, 'codex')).resolves.toBe(
      `data:video/mp4;base64,${mp4.toString('base64')}`,
    );

    const outside = join(root, 'outside.png');
    await writeFile(outside, Buffer.from(png, 'base64'));
    await expect(readChatMedia(markdownPath(outside), workspace, 'codex')).rejects.toThrow('outside');
    await expect(readChatMedia('//server/share/preview.png', workspace, 'codex')).rejects.toThrow('Unsupported');
  });
  it('reads valid workspace video signatures and keeps the generated-images directory image-only', async () => {
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0]);
    const recording = join(workspace, 'recording.webm');
    const generated = join(root, 'codex', 'generated_images', 'recording.webm');
    await writeFile(recording, webm);
    await writeFile(generated, webm);
    for (const path of [recording, 'recording.webm'])
      await expect(readChatMedia(path, workspace, 'codex')).resolves.toBe(
        `data:video/webm;base64,${webm.toString('base64')}`,
      );
    await expect(readChatMedia(generated, workspace, 'codex')).rejects.toThrow('Unsupported');
    // Windows directory junctions exercise realpath without symlink privileges.
    await symlink(join(root, 'codex', 'generated_images'), join(workspace, 'linked'), 'junction');
    await expect(readChatMedia('linked/recording.webm', workspace, 'codex')).rejects.toThrow('Unsupported');
  });
  it('loads workspace images and Codex generated images outside the checkout', async () => {
    await writeFile(join(workspace, 'image.png'), Buffer.from(png, 'base64'));
    const generated = join(root, 'codex', 'generated_images', 'robot.png');
    await writeFile(generated, Buffer.from(png, 'base64'));
    await expect(readChatMedia('image.png', workspace, 'claude')).resolves.toBe(
      source,
    );
    await expect(readChatMedia(generated, workspace, 'codex')).resolves.toBe(
      source,
    );
    await expect(readChatMedia(generated, workspace, 'claude')).rejects.toThrow(
      'outside',
    );
  });
  it('rejects traversal, sibling prefix escapes, symlink escapes, remote URLs and non-images', async () => {
    const outside = join(root, 'private');
    await mkdir(outside);
    await writeFile(join(outside, 'image.png'), Buffer.from(png, 'base64'));
    await symlink(outside, join(workspace, 'escape'), 'junction');
    await mkdir(workspace + '-other');
    await writeFile(
      join(workspace + '-other', 'image.png'),
      Buffer.from(png, 'base64'),
    );
    for (const path of [
      '../private/image.png',
      'escape/image.png',
      '../workspace-other/image.png',
      'https://example.com/image.png',
    ])
      await expect(readChatMedia(path, workspace, 'codex')).rejects.toThrow();
    await writeFile(join(workspace, 'fake.png'), '<script>execute()</script>');
    await expect(readChatMedia('fake.png', workspace, 'codex')).rejects.toThrow(
      'Unsupported',
    );
    await expect(
      readChatMedia('data:image/svg+xml;base64,PHN2Zz4=', workspace, 'codex'),
    ).rejects.toThrow();
  });
  it('only identifies explicit Markdown embeds as readable file references', () => {
    const raw = {
      ...item('![Robot](robot.png)\n\n[Secret](../secret.png)'),
      kind: 'assistant' as const,
    };
    expect(chatMedia(raw).media).toEqual([
      {
        id: '0',
        path: 'robot.png',
        source: 'robot.png',
        caption: 'Robot',
        inline: false,
      },
    ]);
  });
});
